/**
 * 接棒设置：持久化到 ~/.dsh/handoff-settings.json 的小状态对象。
 * 自动交棒（每个完成回合后推送）与定时交棒（周期推送）共用这份设置；
 * 默认全关，避免未经用户同意就改写其他 Agent 的会话文件。
 */
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { normalizeKanbanUrl } from './kanban.js'

/** 默认设置：自动/定时交棒均关闭，目标默认双方，间隔 30 分钟。 */
export const DEFAULT_SETTINGS = Object.freeze({
  autoHandoff: false,
  autoTargets: 'both',
  scheduledHandoff: false,
  intervalMinutes: 30,
  kanbanUrl: '',
})

const TARGETS = new Set(['codex', 'qoder', 'claude', 'both'])

/** 默认设置文件路径。 */
export const defaultFile = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'handoff-settings.json')

/** 把任意补丁归一成合法设置字段。 */
function sanitize(patch, base) {
  const out = { ...base }
  if (patch && typeof patch === 'object') {
    if ('kanbanUrl' in patch) out.kanbanUrl = normalizeKanbanUrl(patch.kanbanUrl)
    if ('autoHandoff' in patch) out.autoHandoff = Boolean(patch.autoHandoff)
    if ('scheduledHandoff' in patch) out.scheduledHandoff = Boolean(patch.scheduledHandoff)
    if ('autoTargets' in patch) out.autoTargets = TARGETS.has(patch.autoTargets) ? patch.autoTargets : 'both'
    if ('intervalMinutes' in patch) {
      const n = Number(patch.intervalMinutes)
      out.intervalMinutes = Number.isFinite(n) ? Math.max(1, Math.round(n)) : base.intervalMinutes
    }
  }
  return out
}

/** 一份接棒设置；构造时从盘上加载，set 时落盘。 */
export class HandoffSettings {
  /**
   * @param {string} file 设置文件路径（测试可注入临时路径）
   */
  constructor(file = defaultFile()) {
    this.file = file
    this.value = { ...DEFAULT_SETTINGS }
    this.load()
  }

  /** 从盘上加载；首次无文件或损坏时保持默认。 */
  load() {
    try {
      this.value = sanitize(JSON.parse(readFileSync(this.file, 'utf8')), { ...DEFAULT_SETTINGS })
    } catch {
      // 首次运行无文件，或文件损坏：用默认值
    }
  }

  /** @returns {object} 当前设置的副本。 */
  get() {
    return { ...this.value }
  }

  /**
   * 合并补丁并落盘。
   * @param {object} patch 要修改的字段
   * @returns {object} 合并后的设置副本
   */
  set(patch) {
    this.value = sanitize(patch, this.value)
    this.save()
    return this.get()
  }

  /** 落盘；失败不抛（设置丢失退回默认即可）。 */
  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.value, null, 2))
    } catch {
      // 盘不可写：内存值仍可用，下次启动退回默认
    }
  }

  /** @returns {string[]} 交棒目标列表（both 展开为 codex+qoder）。 */
  targets() {
    return this.value.autoTargets === 'both' ? ['codex', 'qoder'] : [this.value.autoTargets]
  }
}
