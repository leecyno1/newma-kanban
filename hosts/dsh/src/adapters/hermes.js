/**
 * Hermes 适配器（只读）。会话存于 SQLite `~/.hermes/state.db`：
 * sessions 表带真实 title/cwd/last_activity_at，messages 表存 role/content/tool_calls。
 * 时间戳为 epoch 秒。用 node:sqlite 只读打开；库缺失或损坏时优雅返回空。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BLOCK, dedupe } from '../ir.js'
import { clip } from '../read.js'
import { fallbackTitle } from '../title.js'

const DB = () => join(homedir(), '.hermes', 'state.db')

/** epoch 秒/毫秒或 ISO 字符串统一成毫秒。 */
function parseTime(v) {
  if (typeof v === 'number') return v < 1e12 ? Math.round(v * 1000) : Math.round(v)
  const p = Date.parse(v ?? '')
  return Number.isFinite(p) ? p : Date.now()
}

function openDb(path) {
  try {
    return new DatabaseSync(path, { readOnly: true })
  } catch {
    return null
  }
}

/** Reads catalog metadata only; the final role is not execution/completion evidence. */
export function listHermesSessions(path, limit = 200) {
  const db = openDb(path)
  if (!db) return []
  try {
    const rows = db.prepare(`SELECT s.id, s.title, s.display_name, s.cwd,
      COALESCE(s.last_activity_at, s.started_at) AS updated,
      (SELECT m.role FROM messages m WHERE m.session_id=s.id
       ORDER BY m.timestamp DESC, m.rowid DESC LIMIT 1) AS last_role
      FROM sessions s WHERE s.archived=0 AND s.hidden=0 ORDER BY updated DESC LIMIT ?`).all(limit)
    return rows.map(r => {
      const id = String(r.id)
      const title = clip(r.title || r.display_name || '') || fallbackTitle(r.cwd, id)
      return { source: 'hermes', externalId: id, path: path + '#' + id, title,
        projectDir: r.cwd || undefined, updatedAt: parseTime(r.updated), lastRole: r.last_role || undefined }
    })
  } finally {
    db.close()
  }
}

export const adapter = {
  id: 'hermes',
  label: 'Hermes',
  resumeCommand: (id, cwd) => `cd ${cwd || '.'} && hermes --resume ${id}`,
  roots() {
    return [DB()]
  },
  async list(opts = {}) {
    try {
      return listHermesSessions(DB(), opts.limit ?? 200)
    } catch {
      return []
    }
  },
  async read(path) {
    const [dbPath, sid] = path.split('#')
    const db = openDb(dbPath)
    if (!db) return { source: 'hermes', externalId: sid, projectDir: undefined, createdAt: undefined, title: undefined, turns: [] }
    try {
      const sess = db.prepare('SELECT title, display_name, cwd, started_at FROM sessions WHERE id=?').get(sid) || {}
      const msgs = db.prepare('SELECT role, content, tool_calls, tool_call_id, timestamp FROM messages WHERE session_id=? ORDER BY timestamp').all(sid)
      const turns = []
      for (const m of msgs) {
        const at = parseTime(m.timestamp)
        const text = m.content || ''
        if (m.role === 'user') {
          if (text) turns.push({ at, role: 'user', injected: false, blocks: [{ t: BLOCK.text, text }] })
        } else if (m.role === 'assistant') {
          const blocks = []
          if (text) blocks.push({ t: BLOCK.text, text })
          if (m.tool_calls) {
            let calls = []
            try { calls = JSON.parse(m.tool_calls) } catch { calls = [] }
            for (const tc of Array.isArray(calls) ? calls : []) blocks.push({ t: BLOCK.toolCall, id: tc.id ?? '', name: tc.name ?? tc.function?.name ?? 'unknown', args: JSON.stringify(tc.arguments ?? tc.function?.arguments ?? tc.input ?? {}) })
          }
          if (blocks.length) turns.push({ at, role: 'assistant', injected: false, blocks })
        } else if (m.role === 'tool') {
          turns.push({ at, role: 'tool', injected: false, blocks: [{ t: BLOCK.toolResult, callId: m.tool_call_id ?? '', text, isError: false }] })
        }
      }
      return { source: 'hermes', externalId: sid, projectDir: sess.cwd || undefined, createdAt: parseTime(sess.started_at), title: clip(sess.title || sess.display_name || '') || undefined, turns: dedupe(turns) }
    } catch {
      return { source: 'hermes', externalId: sid, projectDir: undefined, createdAt: undefined, title: undefined, turns: [] }
    } finally {
      db.close()
    }
  },
}

export default adapter
