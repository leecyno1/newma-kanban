/**
 * OpenClaw 适配器（只读）。会话索引 ~/.openclaw/agents/<agent>/sessions/sessions.json
 * （dict，值含 sessionId/sessionFile/displayName/cwd/updatedAt），正文为同目录 jsonl。
 * 索引缺失时优雅返回空。
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readdir, readFile, stat } from 'node:fs/promises'
import { BLOCK, dedupe } from '../ir.js'
import { clip, readJsonl } from '../read.js'
import { isInjectedText, fallbackTitle } from '../title.js'

const AGENTS = () => join(homedir(), '.openclaw', 'agents')

function parseTime(v) {
  if (typeof v === 'number') return v < 1e12 ? Math.round(v * 1000) : Math.round(v)
  const p = Date.parse(v ?? '')
  return Number.isFinite(p) ? p : Date.now()
}

const textOf = content => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === 'text' || b?.type === 'input_text').map(b => b.text ?? '').join('')
}

async function indexes() {
  const out = []
  let agents
  try {
    agents = await readdir(AGENTS(), { withFileTypes: true })
  } catch {
    return out
  }
  for (const a of agents) {
    if (!a.isDirectory()) continue
    const idx = join(AGENTS(), a.name, 'sessions', 'sessions.json')
    try {
      await stat(idx)
      out.push(idx)
    } catch {
      // 该 agent 无会话索引
    }
  }
  return out
}

export const adapter = {
  id: 'openclaw',
  label: 'OpenClaw',
  resumeCommand: (id, cwd) => `cd ${cwd || '.'} && openclaw resume ${id}`,
  roots() {
    return [AGENTS()]
  },
  async list(opts = {}) {
    const rows = []
    for (const idx of await indexes()) {
      let values
      try {
        values = JSON.parse(await readFile(idx, 'utf8'))
      } catch {
        continue
      }
      if (!values || typeof values !== 'object') continue
      const base = join(idx, '..')
      for (const session of Object.values(values)) {
        if (!session || typeof session !== 'object' || !session.sessionId) continue
        const sid = String(session.sessionId)
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(sid)) continue
        let path = null
        for (const name of [session.sessionFile, `${sid}.jsonl`]) {
          if (typeof name !== 'string' || !name.trim()) continue
          const p = join(base, name.trim())
          try {
            const st = await stat(p)
            if (st.isFile() && p.endsWith('.jsonl')) { path = p; break }
          } catch {
            // 候选文件不存在
          }
        }
        if (!path) continue
        rows.push({ source: 'openclaw', externalId: sid, path, title: clip(session.displayName || session.label || '') || fallbackTitle(session.cwd, sid), projectDir: session.cwd || undefined, updatedAt: parseTime(session.updatedAt), lastRole: undefined })
      }
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    return opts.limit ? rows.slice(0, opts.limit) : rows
  },
  async read(path) {
    let projectDir
    let promptTitle
    const turns = []
    for await (const rec of readJsonl(path)) {
      if (rec.cwd) projectDir = rec.cwd
      const at = rec.timestamp ? Date.parse(rec.timestamp) : NaN
      const when = Number.isFinite(at) ? at : (turns.length ? turns[turns.length - 1].at + 1 : Date.now())
      if (rec.type === 'user') {
        const blocks = []
        for (const part of rec.message?.content ?? []) {
          if (part?.type === 'text') blocks.push({ t: BLOCK.text, text: part.text ?? '' })
          else if (part?.type === 'tool_result') blocks.push({ t: BLOCK.toolResult, callId: part.tool_use_id ?? '', text: textOf(part.content), isError: part.is_error === true })
        }
        if (blocks.length) {
          const onlyText = blocks.every(b => b.t === BLOCK.text)
          turns.push({ at: when, role: 'user', injected: !onlyText, blocks })
          if (onlyText && !promptTitle && !isInjectedText(blocks[0].text)) promptTitle = clip(blocks[0].text)
        }
      } else if (rec.type === 'assistant') {
        const blocks = []
        for (const part of rec.message?.content ?? []) {
          if (part?.type === 'text') blocks.push({ t: BLOCK.text, text: part.text ?? '' })
          else if (part?.type === 'thinking') blocks.push({ t: BLOCK.thinking, text: part.thinking ?? '' })
          else if (part?.type === 'tool_use') blocks.push({ t: BLOCK.toolCall, id: part.id ?? '', name: part.name ?? 'unknown', args: JSON.stringify(part.input ?? {}) })
        }
        if (blocks.length) turns.push({ at: when, role: 'assistant', injected: false, blocks })
      }
    }
    return { source: 'openclaw', externalId: basename(path, '.jsonl'), projectDir, createdAt: undefined, title: promptTitle, turns: dedupe(turns) }
  },
}

export default adapter