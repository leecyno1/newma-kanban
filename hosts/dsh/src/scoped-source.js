// Only the host chooses filesystem roots. The iframe names a store by its digest.
import { createHash } from 'node:crypto'
import { readdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import codex from './adapters/codex.js'
import opencode from './adapters/opencode.js'
import { shellQuote } from './adapters/jsonl-agent.js'
import { isSessionUuid } from './adapters/session-write.js'

function configuredRoots(source) {
  const configured = process.env['NEWMA_HANDOFF_' + source.toUpperCase() + '_ROOTS']
  const envRoot = source === 'codex' ? process.env.CODEX_HOME
    : process.env.XDG_DATA_HOME && join(process.env.XDG_DATA_HOME, 'opencode')
  const roots = envRoot ? [envRoot] : []
  if (configured) {
    let extra
    try { extra = JSON.parse(configured) } catch { return roots }
    if (Array.isArray(extra)) roots.push(...extra)
  }
  return roots
}

function stores(source) {
  const result = new Map()
  for (const path of configuredRoots(source)) {
    if (typeof path !== 'string' || !isAbsolute(path) || /[\r\n\0]/.test(path)) continue
    try {
      const root = realpathSync(path)
      if (!statSync(root).isDirectory()) continue
      let store = root
      if (source === 'opencode') {
        const file = ['opencode.db', 'opencode-local.db'].find(name => statSync(join(root, name), { throwIfNoEntry: false })?.isFile())
        if (!file) continue
        store = join(root, file)
        if (realpathSync(store) !== store) continue
      }
      result.set(createHash('sha256').update(store).digest('hex'), store)
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error
    }
  }
  return result
}

export function advertisedScopes() {
  return Object.fromEntries(['codex', 'opencode'].map(source => [source, [...stores(source).keys()]]))
}

export function resolveScopedSession(source, id, scope) {
  const valid = source === 'codex' ? isSessionUuid(id) : source === 'opencode' && typeof id === 'string' && /^ses_[A-Za-z0-9_-]{1,250}$/.test(id)
  if (!valid || typeof scope !== 'string' || !/^[a-f0-9]{64}$/.test(scope)) throw new Error('无效的会话或来源目录')
  const store = stores(source).get(scope)
  if (!store) throw new Error('来源目录尚未配置、已更换或不可访问')
  if (source === 'opencode') {
    const db = new DatabaseSync(store, { readOnly: true })
    try {
      const row = db.prepare('SELECT directory FROM session WHERE id=? AND time_archived IS NULL AND parent_id IS NULL').get(id)
      if (!row) throw new Error('在所选目录中找不到原会话')
      return { adapter: opencode, path: store + '#' + id, projectDir: row.directory, store }
    } finally { db.close() }
  }
  const indexes = readdirSync(store).filter(name => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(b.slice(6, -7)) - Number(a.slice(6, -7)))
  if (!indexes.length) throw new Error('来源目录缺少 Codex 会话索引')
  const index = join(store, indexes[0])
  if (realpathSync(index) !== index) throw new Error('无法确认原会话索引目录')
  const db = new DatabaseSync(index, { readOnly: true })
  try {
    const row = db.prepare("SELECT rollout_path,cwd FROM threads WHERE id=? AND archived=0 AND source NOT LIKE '{%'").get(id)
    if (!row) throw new Error('在所选目录中找不到原会话')
    const path = realpathSync(row.rollout_path)
    if (!path.startsWith(join(store, 'sessions') + '/') || !statSync(path).isFile()) throw new Error('无法确认原会话所在目录')
    return { adapter: codex, path, projectDir: row.cwd, store }
  } finally { db.close() }
}

export function scopedResume(source, id, cwd, store) {
  if (source === 'codex') return `cd ${shellQuote(cwd)} && CODEX_HOME=${shellQuote(store)} codex resume ${id}`
  const root = dirname(store)
  if (basename(root) !== 'opencode') throw new Error('该来源目录无法通过 OpenCode CLI 选择')
  // Validate the installed CLI's actual database choice before resuming.
  return `(cd ${shellQuote(cwd)} && export XDG_DATA_HOME=${shellQuote(dirname(root))} && [ "$(opencode db path)" = ${shellQuote(store)} ] && opencode --session ${id})`
}
