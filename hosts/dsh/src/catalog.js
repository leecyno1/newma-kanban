/**
 * 会话目录缓存：磁盘持久的元数据缓存 + 文件清单缓存 + 事件循环让步。
 * 元数据按 path+mtime+size 缓存并落盘，重启后即时可用；文件清单短期缓存避免
 * 每次列表都递归 walk 巨大 store；长扫描分批让出事件循环，不阻塞宿主其他请求。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'

const FILE = join(homedir(), '.dsh', 'handoff-catalog.json')

/** 元数据 schema 版本：字段变更（如新增 lastRole、标题清洗）时递增，使旧缓存失效重算。 */
const VERSION = 9

/** path -> { m: mtimeMs, s: size, v: version, meta } */
const cache = new Map()
let loaded = false
let dirty = false
let saveTimer

function loadDisk() {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(readFileSync(FILE, 'utf8'))
    for (const k of Object.keys(raw)) cache.set(k, raw[k])
  } catch {
    // 首次无缓存文件
  }
}

function scheduleSave() {
  dirty = true
  if (saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    if (!dirty) return
    dirty = false
    try {
      mkdirSync(dirname(FILE), { recursive: true })
      const obj = {}
      for (const [k, v] of cache) obj[k] = v
      writeFileSync(FILE, JSON.stringify(obj))
    } catch {
      // 盘不可写：内存缓存仍可用
    }
  }, 1500)
}

/**
 * 取缓存元数据；命中（mtime+size 未变）直接返回，否则计算并缓存落盘。
 * @param {string} path 会话文件路径
 * @param {{mtimeMs:number,size:number}} st stat 结果
 * @param {() => Promise<object|null>} compute 计算元数据（不含 updatedAt）
 * @returns {Promise<object|null>} 带 updatedAt 的元数据
 */
export async function cachedMeta(path, st, compute) {
  loadDisk()
  const hit = cache.get(path)
  if (hit && hit.m === st.mtimeMs && hit.s === st.size && hit.v === VERSION) return hit.meta
  const meta = await compute()
  if (meta) {
    meta.updatedAt = st.mtimeMs
    cache.set(path, { m: st.mtimeMs, s: st.size, v: VERSION, meta })
    scheduleSave()
  }
  return meta
}

/** root -> 文件清单 Promise。同一目录的并发读取共用一次扫描。 */
const walkCache = new Map()
const refreshRoots = new Set()
let seedWalksFromDisk = true

/**
 * 文件清单：优先用磁盘元数据缓存里的 path 种子化（即时返回，不阻塞首屏），
 * 无种子时才扫描。刷新后的首次读取跳过旧种子，但仍可复用未变化的文件元数据。
 * @param {string} root 扫描根
 * @param {(out: string[]) => Promise<void>} walkFn 收集文件路径
 * @returns {Promise<string[]>} 文件路径列表
 */
export async function cachedWalk(root, walkFn) {
  loadDisk()
  const hit = walkCache.get(root)
  if (hit) return hit
  const fresh = refreshRoots.delete(root) || !seedWalksFromDisk
  const seeded = fresh ? [] : [...cache.keys()].filter(p => p.startsWith(root + '/'))
  const pending = (async () => {
    if (seeded.length) return seeded
    const files = []
    await walkFn(files)
    return files
  })()
  walkCache.set(root, pending)
  try {
    return await pending
  } catch (error) {
    if (walkCache.get(root) === pending) {
      walkCache.delete(root)
      if (fresh) refreshRoots.add(root)
    }
    throw error
  }
}

/** 只清除待扫描的文件清单，保留每个文件的元数据。 */
export function invalidateWalks(roots) {
  if (roots) {
    for (const root of roots) {
      refreshRoots.add(root)
      walkCache.delete(root)
    }
    return
  }
  seedWalksFromDisk = false
  refreshRoots.clear()
  walkCache.clear()
}

/** 让出事件循环一次，使长扫描期间宿主仍能响应其他请求。 */
export const yieldLoop = () => new Promise(resolve => setImmediate(resolve))

/** 当前缓存条目数（诊断用）。 */
export const cacheSize = () => cache.size
