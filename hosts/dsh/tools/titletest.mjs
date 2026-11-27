/**
 * 会话名兜底自审：注入上下文识别 + codex/qoder 列表标题取首条真实提问，
 * 无真实提问时用「项目名 · 短ID」代替裸 UUID。
 *
 * 用法：node tools/titletest.mjs
 */
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isInjectedText, firstRealPrompt, fallbackTitle, displayTitle } from '../src/title.js'
import { adapter as codex } from '../src/adapters/codex.js'
import { adapter as qoder, readMeta } from '../src/adapters/qoder.js'

let fail = 0
const ok = (label, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ' ' + extra : ''}`)
  if (!cond) fail += 1
}

// 纯 helper
ok('识别 AGENTS.md 注入', isInjectedText('# AGENTS.md instructions\n<INSTRUCTIONS>x') === true)
ok('识别 Newma-Desk 角色注入', isInjectedText('你是 Newma-Desk 为当前 Mod 选择的本机 Agent。仅分析页面') === true)
ok('跳过 Newma-Desk 角色注入', firstRealPrompt(['你是 Newma-Desk 为当前 Mod 选择的本机 Agent。', '修复任务看板']) === '修复任务看板')
ok('识别 environment_context 注入', isInjectedText('<environment_context>cwd</environment_context>') === true)
ok('识别插件清单注入', isInjectedText('Here is a list of plugins that are available') === true)
ok('识别 recommended_plugins 注入', isInjectedText('<recommended_plugins> Here is a list of plugins') === true)
ok('识别任意 XML 标签注入', isInjectedText('<foo>bar</foo>') === true)
ok('真实提问不算注入', isInjectedText('克隆 DeepSeek harness，分析项目') === false)
ok('空文本算注入', isInjectedText('') === true)
ok('displayTitle 提取 TASK 实际规格', displayTitle('You have an internal tool called image_gen for image generation. Use it. TASK: Generate an image with the spec below, then verify: 一只橘猫坐在窗台') === '一只橘猫坐在窗台')
ok('displayTitle 提取 PROMPT 图像描述', displayTitle('TASK: Generate an image then save to disk. PROMPT: 一张照片集拼版 2×2 网格') === '一张照片集拼版 2×2 网格')
ok('displayTitle 普通提问压缩空白', displayTitle('帮我写一个   登录页\n含校验') === '帮我写一个 登录页 含校验')
ok('取首条真实提问', firstRealPrompt(['# AGENTS.md instructions', '帮我写登录页']) === '帮我写登录页')
ok('跳过插件清单取真实提问', firstRealPrompt(['<recommended_plugins> Here is a list of plugins', '帮我写登录页']) === '帮我写登录页')
ok('全注入返回 undefined', firstRealPrompt(['# AGENTS.md instructions', '<user_instructions>x']) === undefined)
ok('兜底标题=项目名·短ID', fallbackTitle('/tmp/proj-x', '01a1e1b7-ff85-7e73-8aa5-7e501a96d34d') === 'proj-x · 01a1e1b7')

const dir = await mkdtemp(join(tmpdir(), 'handoff-title-'))
try {
  // codex：注入 + 真实提问
  const cx = join(dir, 'rollout-2026-11-16T08-18-14-01a1e1b7-ff85-7e73-8aa5-7e501a96d34d.jsonl')
  await writeFile(cx, [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/proj-x', instructions: '<cwd>/tmp/proj-x</cwd>' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions\n<INSTRUCTIONS>foo</INSTRUCTIONS>' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '帮我写一个登录页' }] } }),
  ].join('\n') + '\n')
  const cxMeta = await codex.one(cx)
  ok('codex 标题取真实提问而非 AGENTS.md', cxMeta.title === '帮我写一个登录页', cxMeta.title)

  // codex：仅注入 → 兜底
  const cx2 = join(dir, 'rollout-2026-11-16T08-18-14-01a1e1b7-ff85-7e73-8aa5-7e501a96d34e.jsonl')
  await writeFile(cx2, [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/proj-x', instructions: '' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions' }] } }),
  ].join('\n') + '\n')
  const cx2Meta = await codex.one(cx2)
  ok('codex 仅注入时用兜底标题', cx2Meta.title === 'proj-x · 01a1e1b7', cx2Meta.title)

  // qoder：注入 + 真实提问 + last-prompt（应优先真实提问）
  const qd = join(dir, '01a1e1b7-ff85-7e73-8aa5-7e501a96d34f.jsonl')
  await writeFile(qd, [
    JSON.stringify({ type: 'user', cwd: '/tmp/proj-q', message: { content: [{ type: 'text', text: '# AGENTS.md instructions' }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '克隆 DeepSeek harness 并部署' }] } }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: '继续' }),
  ].join('\n') + '\n')
  const qMeta = await readMeta(qd)
  ok('qoder 标题优先首条真实提问', qMeta.title === '克隆 DeepSeek harness 并部署', qMeta.title)
  ok('qoder 取真实 cwd', qMeta.projectDir === '/tmp/proj-q', qMeta.projectDir)

  // lastRole 尾部提取（用于进度推导）
  const cx3 = join(dir, 'rollout-2026-11-16T08-18-14-01a1e1b7-ff85-7e73-8aa5-7e501a96d350.jsonl')
  await writeFile(cx3, [
    JSON.stringify({ type: 'session_meta', payload: { cwd: '/tmp/proj-x', instructions: '' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '写登录页' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '好的' }] } }),
  ].join('\n') + '\n')
  const cx3Meta = await codex.one(cx3)
  ok('codex lastRole 取尾部 assistant', cx3Meta.lastRole === 'assistant', String(cx3Meta.lastRole))
  const qd2 = join(dir, '01a1e1b7-ff85-7e73-8aa5-7e501a96d351.jsonl')
  await writeFile(qd2, [
    JSON.stringify({ type: 'user', cwd: '/tmp/proj-q', message: { content: [{ type: 'text', text: '问题' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '回答' }] } }),
  ].join('\n') + '\n')
  const qMeta2 = await readMeta(qd2)
  ok('qoder lastRole 取尾部 assistant', qMeta2.lastRole === 'assistant', String(qMeta2.lastRole))
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(`\n失败 ${fail}`)
process.exit(fail ? 1 : 0)
