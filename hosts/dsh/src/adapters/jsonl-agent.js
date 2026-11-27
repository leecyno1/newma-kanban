/**
 * Claude Code 系 jsonl 会话适配器工厂（Qoder / Claude Code 同构）。
 * 布局 `<root>/<cwd 编码>/<uuid>.jsonl`；记录 type ∈ user / assistant /
 * attachment / summary|last-prompt 等；工具调用 tool_use 块、结果 tool_result 块。
 * 通过 config 区分根目录、续聊命令与标题记录（Qoder last-prompt / Claude summary）。
 */
import { basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { BLOCK, dedupe } from '../ir.js'
import { clip, peekHead, readJsonl, tailLastRole } from '../read.js'
import { isInjectedText, firstRealPrompt, fallbackTitle } from '../title.js'
import { cachedMeta, cachedWalk, yieldLoop } from '../catalog.js'

/** 目录名是编码后的 cwd，反解成真实路径。 */
function decodeDir(name) {
  if (!name.startsWith('-')) return undefined
  return '/' + name.slice(1).split('-').join('/').replace(/\/+/g, '/')
}

async function walk(dir, out) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const e of entries) {
    const full = join(dir, e.name)
    if (e.isDirectory()) await walk(full, out)
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full)
  }
}

const textOf = content => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(b => b?.type === 'text' || b?.type === 'input_text').map(b => b.text ?? '').join('')
}

function shellQuote(p) {
  return /^[\w./@-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * 造一个 jsonl 会话适配器。
 * @param {{id:string,label:string,root:string,resume:(id:string,cwd:string)=>string,prompt:{type:string,field:string,prefer?:boolean}}} cfg
 *   prompt.prefer 为 true 时专用标题记录（如 Claude summary）优先于首条真实提问；
 *   缺省 false（如 Qoder last-prompt 常为「继续」）则首条真实提问优先。
 * @returns {{adapter: object, readMeta: (path:string)=>Promise<object|null>}}
 */
export function createJsonlAdapter(cfg) {
  const ROOT = () => cfg.root

  async function readMeta(path) {
    let st
    try {
      st = await stat(path)
    } catch {
      return null
    }
    return cachedMeta(path, st, async () => {
      const dirName = basename(join(path, '..'))
      const externalId = basename(path, '.jsonl')
      let realCwd
      let promptTitle
      const candidates = []
      try {
        const head = await peekHead(path, 16384)
        const m = /"cwd":"([^"]+)"/.exec(head)
        if (m) realCwd = JSON.parse(`"${m[1]}"`)
        for (const line of head.split('\n')) {
          if (!line.trim()) continue
          let rec
          try {
            rec = JSON.parse(line)
          } catch {
            continue
          }
          if (rec.type === cfg.prompt.type) {
            promptTitle ??= clip(rec[cfg.prompt.field])
            continue
          }
          if (rec.type !== 'user') continue
          const text = textOf(rec.message?.content)
          if (!text) continue
          candidates.push(text)
          if (!isInjectedText(text)) break
        }
      } catch {}
      const projectDir = realCwd ?? decodeDir(dirName)
      const real = firstRealPrompt(candidates)
      const title = (cfg.prompt.prefer ? promptTitle ?? real : real ?? promptTitle) ?? fallbackTitle(projectDir, externalId)
      const lastRole = await tailLastRole(path, rec => (rec.type === 'user' || rec.type === 'assistant') ? rec.type : undefined)
      return { title, projectDir, externalId, lastRole }
    })
  }

  const adapter = {
    id: cfg.id,
    label: cfg.label,
    resumeCommand: cfg.resume,
    roots() {
      return [ROOT()]
    },
    async list(opts = {}) {
      const files = await cachedWalk(ROOT(), out => walk(ROOT(), out))
      const stats = []
      const STEP = 200
      for (let i = 0; i < files.length; i += STEP) {
        const part = await Promise.all(files.slice(i, i + STEP).map(async p => {
          try {
            return { path: p, mtimeMs: (await stat(p)).mtimeMs }
          } catch {
            return null
          }
        }))
        for (const v of part) if (v) stats.push(v)
      }
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs)
      const take = opts.limit ? stats.slice(0, opts.limit) : stats
      const out = []
      for (let i = 0; i < take.length; i++) {
        const { path, mtimeMs: mtime } = take[i]
        const meta = await readMeta(path)
        if (meta) out.push({ source: cfg.id, externalId: meta.externalId, path, projectDir: meta.projectDir, title: meta.title, lastRole: meta.lastRole, updatedAt: mtime })
        if (i % 24 === 0) await yieldLoop()
      }
      return out
    },
    async read(path) {
      let projectDir
      let createdAt
      let title
      let promptTitle
      const turns = []
      for await (const rec of readJsonl(path)) {
        if (rec.cwd) projectDir = rec.cwd
        if (rec.type === 'workspace-directories') {
          projectDir = rec.directories?.[0] ?? projectDir
          continue
        }
        if (rec.type === cfg.prompt.type && !title) title = clip(rec[cfg.prompt.field])
        const at = rec.timestamp ? Date.parse(rec.timestamp) : (rec.timestamp ?? NaN)
        const when = Number.isFinite(at) ? at : (turns.length ? turns[turns.length - 1].at + 1 : Date.now())
        if (rec.type === 'user') {
          const blocks = []
          for (const part of rec.message?.content ?? []) {
            if (part?.type === 'text') blocks.push({ t: BLOCK.text, text: part.text ?? '' })
            else if (part?.type === 'tool_result') {
              const text = textOf(part.content)
              blocks.push({ t: BLOCK.toolResult, callId: part.tool_use_id ?? '', text, isError: part.is_error === true })
            }
          }
          if (blocks.length) {
            const onlyText = blocks.every(b => b.t === BLOCK.text)
            turns.push({ at: when, role: 'user', injected: !onlyText, blocks })
            if (onlyText && !promptTitle && !isInjectedText(blocks[0].text)) promptTitle = clip(blocks[0].text)
          }
          continue
        }
        if (rec.type === 'assistant') {
          const blocks = []
          for (const part of rec.message?.content ?? []) {
            if (part?.type === 'text') blocks.push({ t: BLOCK.text, text: part.text ?? '' })
            else if (part?.type === 'thinking') blocks.push({ t: BLOCK.thinking, text: part.thinking ?? '' })
            else if (part?.type === 'tool_use') blocks.push({ t: BLOCK.toolCall, id: part.id ?? '', name: part.name ?? 'unknown', args: JSON.stringify(part.input ?? {}) })
          }
          if (blocks.length) turns.push({ at: when, role: 'assistant', injected: false, blocks })
        }
      }
      return { source: cfg.id, externalId: basename(path, '.jsonl'), projectDir, createdAt, title: cfg.prompt.prefer ? title ?? promptTitle : promptTitle ?? title, turns: dedupe(turns) }
    },
  }

  return { adapter, readMeta }
}

export { shellQuote }