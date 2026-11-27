/**
 * 接棒看板状态：每个会话（key = `source:id`）的手动进度 lane 与处置 disposition。
 * 手动状态与来源会话状态分离——lane 是用户对项目进度的判断，持久化到
 * ~/.dsh/handoff-board.json；未手动指定的会话由客户端按活跃度归入默认 lane。
 */
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'

/** 进度列（与参考看板一致）：待办 / 未完成 / 进行中 / 待确认 / 已完成。 */
export const LANES = ['todo', 'incomplete', 'running', 'review', 'done']

/** 处置：活跃 / 归档 / 回收站。 */
export const DISPOSITIONS = ['active', 'archive', 'trash']

/** 默认看板文件路径。 */
export const defaultFile = () => join(homedir(), '.dsh', 'handoff-board.json')

/** 一份看板状态；构造时加载，写入时落盘。 */
export class HandoffBoard {
  /** @param {string} file 看板文件路径（测试可注入临时路径） */
  constructor(file = defaultFile()) {
    this.file = file
    this.value = { lanes: {}, disposition: {}, names: {} }
    this.load()
  }

  /** 从盘上加载；首次无文件或损坏时保持空看板。 */
  load() {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      this.value = {
        lanes: raw && typeof raw.lanes === 'object' && raw.lanes ? raw.lanes : {},
        disposition: raw && typeof raw.disposition === 'object' && raw.disposition ? raw.disposition : {},
        names: raw && typeof raw.names === 'object' && raw.names ? raw.names : {},
      }
    } catch {
      // 首次运行无文件，或文件损坏：用空看板
    }
  }

  /** @returns {{lanes: object, disposition: object, names: object}} 当前看板副本。 */
  get() {
    return { lanes: { ...this.value.lanes }, disposition: { ...this.value.disposition }, names: { ...this.value.names } }
  }

  /**
   * 设置会话自定义名称；空名清除（退回来源标题）。
   * @param {string} key 会话键 source:id
   * @param {string} name 自定义名称
   * @returns {object} 看板副本
   */
  setName(key, name) {
    const n = String(name ?? '').trim()
    if (n) this.value.names[key] = n
    else delete this.value.names[key]
    this.save()
    return this.get()
  }

  /**
   * 设置手动进度 lane；非法值清除手动覆盖（退回默认推导）。
   * @param {string} key 会话键 source:id
   * @param {string} lane 进度列
   * @returns {object} 看板副本
   */
  setLane(key, lane) {
    if (LANES.includes(lane)) this.value.lanes[key] = lane
    else delete this.value.lanes[key]
    this.save()
    return this.get()
  }

  /**
   * 设置处置；非法值清除覆盖（退回 active）。
   * @param {string} key 会话键
   * @param {string} disp active|archive|trash
   * @returns {object} 看板副本
   */
  setDisposition(key, disp) {
    if (DISPOSITIONS.includes(disp) && disp !== 'active') this.value.disposition[key] = disp
    else delete this.value.disposition[key]
    this.save()
    return this.get()
  }

  /** 落盘；失败不抛。 */
  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.value, null, 2))
    } catch {
      // 盘不可写：内存值仍可用
    }
  }
}