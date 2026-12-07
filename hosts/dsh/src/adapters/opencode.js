/**
 * OpenCode 适配器（只读）。会话存于 SQLite `~/.local/share/opencode/opencode*.db`：
 * session 表带真实 title/directory/time_updated；message.data 与 part.data 为 JSON
 * （role 与 text/tool/reasoning 块）。时间戳 epoch 毫秒。库缺失时优雅返回空。
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { BLOCK, dedupe } from '../ir.js'
import { clip } from '../read.js'
import { fallbackTitle } from '../title.js'
import { shellQuote } from './jsonl-agent.js'

function dbPath() {
  const root = join(homedir(), '.local', 'share', 'opencode')
  for (const name of ['opencode.db', 'opencode-local.db']) {
    const p = join(root, name)
    if (existsSync(p)) return p
  }
  return join(root, 'opencode.db')
}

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

const json = s => {
  try { return JSON.parse(s) } catch { return {} }
}

export function listOpenCodeSessions(path, limit = 200) {
  const db = openDb(path)
  if (!db) return []
  try {
    const rows = db.prepare(`SELECT id, title, directory, time_updated FROM session
      WHERE time_archived IS NULL AND parent_id IS NULL
      ORDER BY time_updated DESC LIMIT ?`).all(limit)
    return rows.map(r => {
      const id = String(r.id)
      return { source: 'opencode', externalId: id, path: path + '#' + id, title: clip(r.title || '') || fallbackTitle(r.directory, id),
        projectDir: r.directory || undefined, updatedAt: parseTime(r.time_updated), lastRole: undefined }
    })
  } catch {
    return []
  } finally {
    db.close()
  }
}

export const adapter = {
  id: 'opencode',
  label: 'OpenCode',
  resumeCommand: (id, cwd) => `cd ${shellQuote(cwd || '.')} && opencode --session ${id}`,
  roots() {
    return [dbPath()]
  },
  async list(opts = {}) {
    return listOpenCodeSessions(dbPath(), opts.limit ?? 200)
  },
  async read(path) {
    const separator = path.lastIndexOf('#')
    const dbp = path.slice(0, separator), sid = path.slice(separator + 1)
    const db = openDb(dbp)
    if (!db) return { source: 'opencode', externalId: sid, projectDir: undefined, createdAt: undefined, title: undefined, turns: [] }
    try {
      const sess = db.prepare('SELECT title, directory, time_created FROM session WHERE id=?').get(sid) || {}
      const msgs = db.prepare('SELECT id, data, time_created FROM message WHERE session_id=? ORDER BY time_created').all(sid)
      const partStmt = db.prepare('SELECT data FROM part WHERE message_id=? ORDER BY time_created')
      const turns = []
      for (const m of msgs) {
        const role = json(m.data).role === 'user' ? 'user' : 'assistant'
        const at = parseTime(m.time_created)
        const blocks = []
        const toolResults = []
        for (const p of partStmt.all(m.id)) {
          const pd = json(p.data)
          if (pd.type === 'text' && pd.text) blocks.push({ t: BLOCK.text, text: pd.text })
          else if (pd.type === 'reasoning' && pd.text) blocks.push({ t: BLOCK.thinking, text: pd.text })
          else if (pd.type === 'tool') {
            blocks.push({ t: BLOCK.toolCall, id: pd.callID ?? pd.id ?? '', name: pd.tool ?? 'unknown', args: JSON.stringify(pd.state?.input ?? {}) })
            const out = pd.state?.output
            if (out != null) toolResults.push({ t: BLOCK.toolResult, callId: pd.callID ?? pd.id ?? '', text: typeof out === 'string' ? out : JSON.stringify(out), isError: pd.state?.status === 'error' })
          }
        }
        if (blocks.length) turns.push({ at, role, injected: false, blocks })
        if (toolResults.length) turns.push({ at: at + 1, role: 'tool', injected: false, blocks: toolResults })
      }
      return { source: 'opencode', externalId: sid, projectDir: sess.directory || undefined, createdAt: parseTime(sess.time_created), title: clip(sess.title || '') || undefined, turns: dedupe(turns) }
    } catch {
      return { source: 'opencode', externalId: sid, projectDir: undefined, createdAt: undefined, title: undefined, turns: [] }
    } finally {
      db.close()
    }
  },
}

export default adapter
