/**
 * Claude Code 系 jsonl 会话写入器工厂（Qoder / Claude Code 同构）。
 * IR → 目标 Agent 会话文件：workspace-directories 打头、parentUuid 串链、
 * 末尾 runtime-config + active-leaf。目录编码与目标 Agent 按 cwd 定位一致。
 */
import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { BLOCK } from '../ir.js'
import { prepareSessionFile } from './session-write.js'

/** cwd → 目录编码：逐字符把非 ASCII 字母数字换成 -（不折叠、不剥尾）。 */
export function encodeDir(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-')
}

const iso = ms => new Date(ms).toISOString()

/**
 * 造一个 jsonl 写入器。
 * @param {{root:string,model:string,version:string}} cfg
 * @returns {{write:Function, prepare:Function, encodeDir:(cwd:string)=>string}}
 */
export function createJsonlWriter(cfg) {
  async function write(conv) {
    return (await prepare(conv)).write()
  }

  async function prepare(conv) {
    const cwd = conv.projectDir ?? process.cwd()
    const sessionId = randomUUID()
    const real = await realpath(cwd).catch(() => cwd)
    const dir = join(cfg.root, encodeDir(real))

    const base = { sessionId, cwd, userType: 'external', entrypoint: 'cli', version: cfg.version, gitBranch: 'HEAD', isSidechain: false }
    const rows = [{ type: 'workspace-directories', sessionId, directories: [cwd] }]
    let parent = null

    for (const turn of conv.turns) {
      const at = iso(turn.at)
      if (turn.role === 'user') {
        const text = turn.blocks.filter(b => b.t === BLOCK.text).map(b => b.text).join('\n')
        if (!text) continue
        const uuid = randomUUID()
        rows.push({ ...base, type: 'user', uuid, parentUuid: parent, timestamp: at, origin: { kind: 'human' }, promptId: randomUUID(), humanInput: { text }, message: { role: 'user', content: [{ type: 'text', text }] } })
        parent = uuid
        continue
      }
      if (turn.role === 'assistant') {
        const content = []
        for (const block of turn.blocks) {
          if (block.t === BLOCK.text) content.push({ type: 'text', text: block.text })
          else if (block.t === BLOCK.thinking) content.push({ type: 'thinking', thinking: block.text })
          else if (block.t === BLOCK.toolCall) {
            let input = {}
            try { input = JSON.parse(block.args ?? '{}') } catch { input = { raw: block.args } }
            content.push({ type: 'tool_use', id: block.id || randomUUID(), name: block.name, input })
          }
        }
        if (!content.length) continue
        const uuid = randomUUID()
        rows.push({ ...base, type: 'assistant', uuid, parentUuid: parent, timestamp: at, message: { id: `chatcmpl-${randomUUID()}`, type: 'message', role: 'assistant', model: cfg.model, stop_reason: null, stop_sequence: null, content } })
        parent = uuid
        continue
      }
      if (turn.role === 'tool') {
        const content = turn.blocks.filter(b => b.t === BLOCK.toolResult).map(b => ({ type: 'tool_result', tool_use_id: b.callId, content: b.text, ...(b.isError ? { is_error: true } : {}) }))
        if (!content.length) continue
        const uuid = randomUUID()
        rows.push({ ...base, type: 'user', uuid, parentUuid: parent, timestamp: at, message: { role: 'user', content } })
        parent = uuid
      }
    }

    rows.push({ type: 'runtime-config', sessionId, model: cfg.model, reasoningEffort: null, contextWindow: null, generation: null, timestamp: Date.now() })
    rows.push({ type: 'active-leaf', sessionId, leafUuid: parent ?? randomUUID(), explicit: false, timestamp: Date.now() })

    const path = join(dir, `${sessionId}.jsonl`)
    return prepareSessionFile(path, sessionId, real, rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  }

  return { write, prepare, encodeDir }
}
