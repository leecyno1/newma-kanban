/**
 * Codex 适配器（只读）。
 *
 * 布局：`~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl[.zst]`
 * 记录：`{timestamp, type, payload}`，type ∈ session_meta / response_item / event_msg / turn_context / compacted
 * 真正的对话在 `response_item.payload` 里，执行动作是 `custom_tool_call`（自由文本）。
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { BLOCK, dedupe } from '../ir.js'
import { clip, peekHead, readFirstLine, readMaybeZstdJsonl, tailLastRole } from '../read.js'
import { isInjectedText, firstRealPrompt, fallbackTitle } from '../title.js'
import { cachedMeta, cachedWalk, yieldLoop } from '../catalog.js'

const ROOT = () => join(homedir(), '.codex', 'sessions')

/** 从 rollout 文件名取出 uuid（最后一个连字符段）。 */
function idOf(path) {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(basename(path))
  return m ? m[1] : basename(path).replace(/\.(jsonl|zst|zstd)$/, '')
}

/** 逐日收集 rollout 文件（只认 rollout- 前缀，跳过备份）。 */
async function walk(dir, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) {
      await walk(full, out)
    } else if (/^rollout-.*\.(jsonl|jsonl\.zst|jsonl\.zstd)$/.test(e.name)) {
      out.push(full)
    }
  }
}

/** 老格式把 cwd 写在 instructions 里，抽出来。 */
function extractCwd(text) {
  const m = /<cwd>([^<]+)<\/cwd>/.exec(text ?? '')
  return m ? m[1].trim() : undefined
}

const contentText = parts =>
  (parts ?? [])
    .filter(p => p?.type === 'input_text' || p?.type === 'output_text' || p?.type === 'text')
    .map(p => p.text ?? '')
    .join('')


/** 解出压缩会话的第一行。 */
async function firstLineOfZstd(path) {
  const { readZstdJsonl } = await import('../read.js')
  for await (const rec of readZstdJsonl(path)) return JSON.stringify(rec)
  return ''
}

/** 简单加引号，路径含空格也安全。 */
function shellQuote(p) {
  return /^[\w./@-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

export const adapter = {
  id: 'codex',
  label: 'Codex',

  /** 在原项目目录执行即可接续。 */
  resumeCommand: (id, cwd) => `cd ${shellQuote(cwd)} && codex resume ${id}`,


  roots() {
    return [ROOT()]
  },

  /**
   * 列举会话。13G 语料全量解压太慢，所以：
   * 先按 mtime 排序只给基本信息，元数据（标题/目录）只为需要的窗口解析。
   * @param {{ limit?: number }} [opts]
   */
  async list(opts = {}) {
    const files = await cachedWalk(ROOT(), out => walk(ROOT(), out))
    // 目录名里就带时间戳（rollout-YYYY-MM-DDTHH-MM-SS-），先按名排序就能只 stat 需要的
    const byName = files.sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
    // 同一 session id 的多个 rollout（resume/检查点）只保留最新一份，避免一个会话刷出几十条
    const seenId = new Set()
    const uniq = []
    for (const f of byName) {
      const id = idOf(f)
      if (seenId.has(id)) continue
      seenId.add(id)
      uniq.push(f)
    }
    const stats = []
    const STEP = 200
    const cap = opts.limit ? Math.min(uniq.length, opts.limit) : uniq.length
    for (let i = 0; i < cap; i += STEP) {
      const part = await Promise.all(uniq.slice(i, Math.min(i + STEP, cap)).map(async path => {
        try {
          return { path, mtimeMs: (await stat(path)).mtimeMs }
        } catch {
          return null
        }
      }))
      for (const v of part) if (v) stats.push(v)
    }
    const take = opts.limit ? stats.slice(0, opts.limit) : stats
    const LIMIT = 24
    const out = []
    for (let i = 0; i < take.length; i += LIMIT) {
      const batch = await Promise.all(take.slice(i, i + LIMIT).map(x => this.one(x.path)))
      for (const v of batch) if (v) out.push(v)
      await yieldLoop()
    }
    return out
  },

  /** 读单个会话的列表元数据。 */
  async one(path) {
      let info
      try {
        info = await stat(path)
      } catch {
        return null
      }
      return cachedMeta(path, info, async () => {
        let title
        let projectDir
        let exec = false
        try {
          // 压缩文件要先解出第一帧，未压缩的直接读首行（首行可能极长，不能定长切）
          const first = path.endsWith('.zst') || path.endsWith('.zstd')
            ? await firstLineOfZstd(path)
            : await readFirstLine(path)
          const meta = JSON.parse(first)
          const metaBody = meta?.payload ?? meta
          if (meta?.type === 'session_meta' || (meta?.id && meta?.instructions && !meta?.type)) {
            projectDir = metaBody?.cwd
            exec = metaBody?.source === 'exec' || metaBody?.originator === 'codex_exec'
            const inl = /<cwd>([^<]+)<\/cwd>/.exec(metaBody?.instructions ?? '')
            if (!projectDir && inl) projectDir = inl[1].trim()
          }
        } catch {}
        if (!projectDir || !title) {
          // 只读文件头一小段找首条真实 user 提问，跳过 AGENTS.md/环境注入
          const head8 = await peekHead(path, 262144)
          const candidates = []
          for (const line of head8.split('\n')) {
            if (!line.trim()) continue
            let rec
            try {
              rec = JSON.parse(line)
            } catch {
              continue
            }
            const p = rec?.payload ?? rec
            if (p?.type !== 'message' || p.role !== 'user') continue
            const t = contentText(p.content)
            projectDir ??= extractCwd(t)
            candidates.push(t)
            if (!isInjectedText(t)) break
          }
          title = firstRealPrompt(candidates)
        }
        title ??= fallbackTitle(projectDir, idOf(path))
        const lastRole = await tailLastRole(path, rec => {
          const p = rec?.payload ?? rec
          return p?.type === 'message' && (p.role === 'user' || p.role === 'assistant') ? p.role : undefined
        })
        return { source: this.id, externalId: idOf(path), path, title, projectDir, lastRole, exec }
      })
  },

  async read(path) {
    let nativeId
    let projectDir
    let createdAt
    try { createdAt = (await stat(path)).birthtimeMs || undefined } catch {}
    const turns = []
    let title
    for await (const rec of readMaybeZstdJsonl(path)) {
      // 老格式（2025-09 及以前）没有 payload 包裹，事件直接摆在顶层
      const p = rec?.payload ?? rec
      if (!p) continue
      if (rec.type === 'session_meta' || (rec.id && rec.instructions && !rec.type)) {
        nativeId = rec.payload?.id ?? rec.id
        projectDir = rec.payload?.cwd ?? rec.cwd
        const ts = rec.payload?.timestamp ?? rec.timestamp
        createdAt = ts ? Date.parse(ts) : undefined
        if (rec.instructions) projectDir ??= extractCwd(rec.instructions)
        continue
      }
      if (rec.type !== 'response_item' && typeof p.type !== 'string') continue
      const rawAt = rec.timestamp ? Date.parse(rec.timestamp) : NaN
      const at = Number.isFinite(rawAt) ? rawAt : (turns.length === 0 ? createdAt ?? Date.now() : turns[turns.length - 1].at + 1)
      switch (p.type) {
        case 'message': {
          const text = contentText(p.content)
          if (!text) break
          const role = p.role === 'assistant' ? 'assistant' : 'user'
          if (!projectDir) projectDir = extractCwd(text)
          if (role === 'user' && !title && !isInjectedText(text)) title = clip(text)
          turns.push({
            at,
            role,
            injected: role === 'user' && p.role !== 'user',
            blocks: [{ t: BLOCK.text, text }],
          })
          break
        }
        case 'reasoning': {
          const text = (p.summary ?? []).map(s => s?.text ?? '').join('\n')
          if (text) turns.push({ at, role: 'assistant', injected: false, blocks: [{ t: BLOCK.thinking, text }] })
          break
        }
        case 'function_call':
        case 'custom_tool_call': {
          // Codex 把文本与调用分成两条 record，读取时并回上一条 assistant
          const prev = turns[turns.length - 1]
          const merge = prev?.role === 'assistant' && prev.blocks.length && at - prev.at < 1000
          const block = { t: BLOCK.toolCall, id: p.call_id ?? p.id ?? '', name: p.name ?? 'unknown', args: p.arguments ?? p.input ?? '' }
          if (merge) {
            prev.blocks.push(block)
            break
          }
          turns.push({
            at,
            role: 'assistant',
            injected: false,
            blocks: [block],
          })
          break
        }
        case 'function_call_output':
        case 'custom_tool_call_output': {
          const text = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '')
          turns.push({
            at,
            role: 'tool',
            injected: false,
            blocks: [{ t: BLOCK.toolResult, callId: p.call_id ?? '', text, isError: false }],
          })
          break
        }
        default:
          break
      }
    }
    return { source: this.id, externalId: idOf(path), nativeId, projectDir, createdAt, title, turns: dedupe(turns) }
  },
}

export default adapter