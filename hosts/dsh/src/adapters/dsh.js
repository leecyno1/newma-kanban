/**
 * DeepSeek Harness 适配器。
 *
 * 自家格式：`~/.dsh/sessions/<cwd 编码>/<session-id>/session.vN.jsonl.zstd`
 * 只取事件流里的对话类事件，其余（turn/step 骨架、job、title 等）不映射成 IR 块。
 */
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { readdir, stat } from 'node:fs/promises'
import { BLOCK, dedupe } from '../ir.js'
import { readMaybeZstdJsonl } from '../read.js'
import { cachedMeta, cachedWalk, yieldLoop } from '../catalog.js'

const ROOT = () => join(homedir(), '.dsh', 'sessions')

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
    else if (/^session\.v\d+\.jsonl(\.zstd|\.zst)?$/.test(e.name)) out.push(full)
  }
}

const textOf = content => (content ?? []).filter(p => p?.type === 'text').map(p => p.text ?? '').join('')


/** 简单加引号，路径含空格也安全。 */
function shellQuote(p) {
  return /^[\w./@-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

export const adapter = {
  id: 'dsh',
  label: 'DeepSeek Harness',

  resumeCommand: (id) => `dsh resume ${id}`,


  roots() {
    return [ROOT()]
  },

  async list(opts = {}) {
    const files = await cachedWalk(ROOT(), out => walk(ROOT(), out))
    const rows = []
    for (let fi = 0; fi < files.length; fi++) {
      const path = files[fi]
      let info
      try {
        info = await stat(path)
      } catch {
        continue
      }
      // 有界读头部取 cwd 与标题（session/title 多在前期），缓存避免重复解压
      const meta = await cachedMeta(path, info, async () => {
        let projectDir
        let title
        try {
          let n = 0
          for await (const rec of readMaybeZstdJsonl(path)) {
            if (rec.type === 'session') { projectDir = rec.cwd; continue }
            if (rec.type === 'session/title') { title = rec.data?.title ?? title; continue }
            if (++n > 300) break
          }
        } catch {
          // 头部不可读：保留 id 兜底
        }
        return { source: this.id, externalId: basename(join(path, '..')), path, title, projectDir }
      })
      if (meta) rows.push(meta)
      if (fi % 10 === 0) await yieldLoop()
    }
    // 先按修改时间倒序：文件名顺序是随机的，直接切片只会拿到最老的一批
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    return opts.limit ? rows.slice(0, opts.limit) : rows
  },

  async read(path) {
    return readDshConversation({ id: basename(join(path, '..')) }, readMaybeZstdJsonl(path))
  },
}

/** Convert either the host's validated events or a discovered legacy log. */
export async function readDshConversation(session, events) {
  let { cwd: projectDir, createdAt } = session
  let title
  const turns = []
  for await (const rec of events) {
    if (rec.type === 'session') {
      projectDir = rec.cwd
      createdAt = rec.createdAt
      continue
    }
    if (rec.type === 'session/title') {
      title = rec.data?.title ?? title
      continue
    }
    const d = rec.data ?? {}
    const at = rec.time ?? (turns.length ? turns[turns.length - 1].at + 1 : Date.now())
    if (rec.type === 'user/message') {
      const text = textOf(d.content)
      if (!text) continue
      turns.push({ at, role: 'user', injected: d.source?.kind !== 'user', blocks: [{ t: BLOCK.text, text }] })
      continue
    }
    if (rec.type === 'assistant/message') {
      const blocks = []
      for (const part of d.message?.content ?? []) {
        if (part?.type === 'text') blocks.push({ t: BLOCK.text, text: part.text ?? '' })
        else if (part?.type === 'reasoning') blocks.push({ t: BLOCK.thinking, text: part.text ?? '' })
        else if (part?.type === 'tool-call') {
          blocks.push({ t: BLOCK.toolCall, id: part.id ?? '', name: part.name ?? 'unknown', args: part.arguments ?? '{}' })
        }
      }
      if (blocks.length) turns.push({ at, role: 'assistant', injected: false, blocks })
      continue
    }
    if (rec.type === 'tool/result') {
      const m = d.message ?? {}
      turns.push({
        at,
        role: 'tool',
        injected: false,
        blocks: [{ t: BLOCK.toolResult, callId: m.toolCallId ?? '', text: textOf(m.content), isError: m.isError === true }],
      })
    }
  }
  return { source: 'dsh', externalId: session.id, projectDir, createdAt, title, turns: dedupe(turns) }
}

export default adapter
