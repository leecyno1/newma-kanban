/**
 * Codex 写入器：IR → Codex rollout 文件。
 *
 * Codex 的硬要求（实测）：
 *   - 文件名必须以 `rollout-` 开头、`.jsonl` 结尾，放在 sessions/YYYY/MM/DD/ 下
 *   - 首行必须是 session_meta，且带 session_id / id / payload.timestamp /
 *     cwd / originator / cli_version / source
 *   - 省略 model_provider，让 Codex 续聊新会话时使用当前配置的供应商
 *   - 索引可以不写，Codex 首次 resume 时会自建
 */
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BLOCK } from '../ir.js'
import { prepareSessionFile } from './session-write.js'

const ROOT = () => join(homedir(), '.codex', 'sessions')

const iso = ms => new Date(ms).toISOString()

/** 取 Codex 生成 rollout 的目录与文件名部分。 */
function layout(now) {
  const d = new Date(now)
  const p = n => String(n).padStart(2, '0')
  const day = `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}`
  const stamp = iso(now).replace(/[:.]/g, '-').replace('Z', '')
  return { dir: day, stem: `rollout-${stamp}` }
}

/**
 * 把会话写成一条新的 Codex rollout。
 * @param {import('../ir.js').Conversation} conv
 * @returns {Promise<{ path: string, sessionId: string }>}
 */
export async function write(conv) {
  return (await prepare(conv)).write()
}

export async function prepare(conv) {
  const cwd = await realpath(conv.projectDir ?? process.cwd()).catch(() => conv.projectDir ?? process.cwd())
  const sessionId = randomUUID()
  const now = Date.now()
  const { dir, stem } = layout(now)
  const full = join(ROOT(), dir)

  const push = []
  push.push(
    JSON.stringify({
      timestamp: iso(now),
      type: 'session_meta',
      payload: {
        session_id: sessionId,
        id: sessionId,
        timestamp: iso(now),
        cwd,
        originator: 'codex_cli_rs',
        cli_version: '0.147.0',
        source: 'cli',
        base_instructions: { text: 'You are Codex.' },
      },
    }),
  )

  for (const turn of conv.turns) {
    const at = iso(turn.at)
    for (const block of turn.blocks) {
      if (turn.role === 'user' && block.t === BLOCK.text) {
        push.push(JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: block.text }] } }))
      } else if (turn.role === 'assistant' && block.t === BLOCK.text) {
        push.push(JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: block.text }] } }))
      } else if (turn.role === 'assistant' && block.t === BLOCK.thinking) {
        push.push(JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: block.text }] } }))
      } else if (turn.role === 'assistant' && block.t === BLOCK.toolCall) {
        push.push(JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call', call_id: block.id, name: block.name, arguments: block.args ?? '{}' } }))
      } else if (turn.role === 'tool' && block.t === BLOCK.toolResult) {
        push.push(JSON.stringify({ timestamp: at, type: 'response_item', payload: { type: 'function_call_output', call_id: block.callId, output: block.text } }))
      }
    }
  }

  const path = join(full, `${stem}-${sessionId}.jsonl`)
  return prepareSessionFile(path, sessionId, cwd, push.join('\n') + '\n')
}