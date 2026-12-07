import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

/** Source-to-host links. Export creates a new original-Agent branch, never appends to its active log. */
const sourceKey = (source, id, scope) => JSON.stringify([source, id, scope ?? null])

export class HandoffTransfers {
  constructor(file = join(homedir(), '.dsh', 'kanban-transfers.json')) {
    this.file = file
    this.rows = []
    this.busy = new Set()
    try { this.rows = JSON.parse(readFileSync(file, 'utf8')).transfers }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!Array.isArray(this.rows)) throw new Error('接棒关联记录格式错误')
    this.rows = this.rows.map(row => {
      if (row.status === 'preparing') return { ...row, status: 'source-failed' }
      if (row.status === 'receiving' || row.status === 'returning') return { ...row, status: 'unconfirmed' }
      return row
    })
  }
  list() {
    return this.rows.map(({ pending, ...row }) => ({
      ...row,
      ...(row.status === 'unconfirmed' && pending ? { pendingKind: pending.kind, pendingTarget: pending.target } : {}),
    }))
  }
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file + '.next', JSON.stringify({ version: 1, transfers: this.rows }, null, 2))
    renameSync(this.file + '.next', this.file)
  }
  complete(row, patch) {
    const previous = { ...row }
    Object.assign(row, patch)
    delete row.pending
    try { this.save() }
    catch (error) {
      for (const key of Object.keys(patch)) delete row[key]
      Object.assign(row, previous)
      throw error
    }
  }
  async receive(source, sourceId, title, receive, prepare, scope) {
    const key = sourceKey(source, sourceId, scope)
    if (this.busy.has(key)) throw new Error('该会话正在接棒，请勿重复操作')
    const existing = this.rows.find(row => row.source === source && row.sourceId === sourceId && row.scope === scope)
    if (existing?.hostSessionId) {
      const { pending, ...row } = existing
      return { ...row, reused: true }
    }
    if (existing && existing.status !== 'source-failed') throw new Error('上次接棒结果待核验，请先检查宿主会话')
    const row = existing ?? { id: randomUUID(), source, sourceId, ...(scope ? { scope } : {}), title: String(title || sourceId).slice(0, 160), createdAt: new Date().toISOString() }
    this.busy.add(key)
    if (!existing) this.rows.push(row)
    try {
      let prepared
      if (prepare) {
        row.status = 'preparing'
        this.save()
        try { prepared = await prepare(source, sourceId) }
        catch (error) {
          row.status = 'source-failed'
          this.save()
          throw Object.assign(new Error('读取来源失败，尚未开始导入：' + String(error?.message || error)), { code: 'handoff-source-read-failed' })
        }
      }
      // Persist the write boundary before invoking the host, including after a safe read retry.
      if (prepared?.receipt) row.pending = { kind: 'receive', ...prepared.receipt }
      row.status = 'receiving'
      try { this.save() }
      catch (error) { row.status = 'source-failed'; delete row.pending; throw error }
      try {
        const result = await receive(source, sourceId, prepared)
        this.complete(row, { hostSessionId: result.sessionId, turns: result.turns, status: 'received' })
        return { ...row }
      } catch (error) {
        row.status = 'unconfirmed'; this.save(); throw error
      }
    } finally { this.busy.delete(key) }
  }
  async giveBack(id, target, push, prepare) {
    const row = this.rows.find(item => item.id === id)
    if (!row?.hostSessionId) throw new Error('找不到已接棒的宿主会话')
    if (!['codex', 'qoder', 'claude'].includes(target)) throw new Error('该来源暂不支持回填，请选择 Codex、Qoder 或 Claude Code')
    if (this.busy.has(row.id) || row.status === 'returning' || row.status === 'unconfirmed') throw new Error('交棒结果待核验，不能重复导出')
    if (row.returned) {
      if (row.returned.target !== target) throw new Error('该记录已回填到其他目标，请先查看已有新会话')
      return { ...row.returned, reused: true }
    }
    this.busy.add(row.id)
    try {
      const prepared = prepare ? await prepare(row.hostSessionId, target) : null
      if (prepared) row.pending = { kind: 'return', target, ...prepared.receipt }
      row.status = 'returning'
      try { this.save() }
      catch (error) { row.status = 'received'; delete row.pending; throw error }
      try {
        const result = await push(row.hostSessionId, target, prepared)
        this.complete(row, { status: 'returned', returned: { target, sessionId: result.sessionId, path: result.path, turns: result.turns } })
        return { ...row.returned }
      } catch (error) {
        row.status = 'unconfirmed'; this.save(); throw error
      }
    } finally { this.busy.delete(row.id) }
  }

  async verify(id, inspect) {
    const row = this.rows.find(item => item.id === id)
    if (!row) throw new Error('找不到交接记录')
    if (this.busy.has(id) || this.busy.has(sourceKey(row.source, row.sourceId, row.scope))) return { outcome: 'pending' }
    if (row.status !== 'unconfirmed') return { outcome: 'current', status: row.status }
    if (!row.pending) return { outcome: 'legacy' }
    this.busy.add(id)
    try {
      const patch = await inspect(row.pending)
      if (!patch) return { outcome: 'pending' }
      this.complete(row, patch)
      return { outcome: 'verified', status: row.status }
    } finally { this.busy.delete(id) }
  }
}
