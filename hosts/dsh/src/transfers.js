import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

/** Source-to-host links. Export creates a new original-Agent branch, never appends to its active log. */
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
  list() { return this.rows.map(row => ({ ...row })) }
  save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file + '.next', JSON.stringify({ version: 1, transfers: this.rows }, null, 2))
    renameSync(this.file + '.next', this.file)
  }
  async receive(source, sourceId, title, receive, prepare) {
    const key = source + ':' + sourceId
    if (this.busy.has(key)) throw new Error('该会话正在接棒，请勿重复操作')
    const existing = this.rows.find(row => row.source === source && row.sourceId === sourceId)
    if (existing?.hostSessionId) {
      return { ...existing, reused: true }
    }
    if (existing && existing.status !== 'source-failed') throw new Error('上次接棒结果待核验，请先检查宿主会话')
    const row = existing ?? { id: randomUUID(), source, sourceId, title: String(title || sourceId).slice(0, 160), createdAt: new Date().toISOString() }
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
      row.status = 'receiving'
      this.save()
      try {
        const result = await receive(source, sourceId, prepared)
        Object.assign(row, { hostSessionId: result.sessionId, turns: result.turns, status: 'received' })
        this.save()
        return { ...row }
      } catch (error) {
        row.status = 'unconfirmed'; this.save(); throw error
      }
    } finally { this.busy.delete(key) }
  }
  async giveBack(id, target, push) {
    const row = this.rows.find(item => item.id === id)
    if (!row?.hostSessionId) throw new Error('找不到已接棒的宿主会话')
    if (!['codex', 'qoder', 'claude'].includes(target)) throw new Error('该来源暂不支持回填，请选择 Codex、Qoder 或 Claude Code')
    if (this.busy.has(row.id) || row.status === 'returning' || row.status === 'unconfirmed') throw new Error('交棒结果待核验，不能重复导出')
    if (row.returned) {
      if (row.returned.target !== target) throw new Error('该记录已回填到其他目标，请先查看已有新会话')
      return { ...row.returned, reused: true }
    }
    this.busy.add(row.id); row.status = 'returning'
    try {
      this.save()
      const result = await push(row.hostSessionId, target)
      row.returned = { target, sessionId: result.sessionId, path: result.path, turns: result.turns }
      row.status = 'returned'; this.save()
      return { ...row.returned }
    } catch (error) {
      row.status = 'unconfirmed'; this.save(); throw error
    } finally { this.busy.delete(row.id) }
  }
}
