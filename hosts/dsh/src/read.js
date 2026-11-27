/**
 * 读取共享工具：安全的 JSONL 遍历、zstd 多帧解码、大小上限。
 *
 * 两个来源的坑都在这里统一处理：
 *   - 正在写的文件末尾可能是半行，读到没有换行结尾的那行就停
 *   - zstd 文件是多帧拼接，必须逐帧解，不能一把梭
 */
import { createReadStream } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'

/** 单个会话的读取上限，超过就拒（防把内存吃穿）。 */
export const MAX_BYTES = 128 * 1024 * 1024

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 逐行产出 JSONL 对象。坏行跳过，半行即止。
 * @param {string} path
 * @yields {object}
 */
export async function* readJsonl(path) {
  const stream = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      try {
        yield JSON.parse(line)
      } catch {
        // 坏行/半行：跳过继续
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

/**
 * 逐帧流式解一个 zstd 多帧文件，返回行迭代器。
 * 不整份读盘，也不拼接全文——大会话也只占一帧的内存。
 * @param {string} path
 * @yields {object}
 */
export async function* readZstdJsonl(path) {
  const stream = createReadStream(path)
  let pending = Buffer.alloc(0)
  let carry = ''
  for await (const chunk of stream) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk
    let start = 0
    for (;;) {
      const at = pending.indexOf(MAGIC, start + 4)
      if (at === -1) break
      const frame = pending.subarray(start, at)
      start = at
      try {
        carry += (await decompressFrame(frame)).toString('utf8')
      } catch {
        // 撕裂帧：后续帧也接不上，直接停
        return yieldLines(carry, () => true)
      }
      const cut = carry.lastIndexOf('\n')
      if (cut !== -1) {
        const done = carry.slice(0, cut)
        carry = carry.slice(cut + 1)
        for (const line of done.split('\n')) {
          const o = parse(line)
          if (o) yield o
        }
      }
    }
    pending = pending.subarray(start)
  }
  // 流结束后把最后一帧收尾（单帧文件永远等不到下一个 magic）
  if (pending.length) {
    try {
      carry += (await decompressFrame(pending)).toString('utf8')
    } catch {
      /* 残帧忽略 */
    }
  }
  for (const line of carry.split('\n')) {
    const o = parse(line)
    if (o) yield o
  }
}

/** 把一段文本按行产出（供撕裂分支使用）。 */
function* yieldLines(text) {
  for (const line of text.split('\n')) {
    const o = parse(line)
    if (o) yield o
  }
}

/** 解析一行，坏行返回 undefined。 */
function parse(line) {
  const t = line.trim()
  if (!t) return undefined
  try {
    return JSON.parse(t)
  } catch {
    return undefined
  }
}

function decompressFrame(frame) {
  return new Promise((resolve, reject) => {
    const dec = createZstdDecompress()
    const out = []
    dec.on('data', c => out.push(c))
    dec.on('end', () => resolve(Buffer.concat(out)))
    dec.on('error', reject)
    dec.end(frame)
  })
}

/**
 * 读取可能是 zstd、也可能是纯文本的会话文件，产出 JSONL 对象。
 * @param {string} path
 * @yields {object}
 */
export async function* readMaybeZstdJsonl(path) {
  if (path.endsWith('.zstd') || path.endsWith('.zst')) {
    yield* readZstdJsonl(path)
    return
  }
  yield* readJsonl(path)
}

/** 只读文件头几行，用来判断格式与取元数据。 */
export async function peekHead(path, bytes = 512) {
  const fh = await open(path, 'r')
  try {
    const buf = Buffer.alloc(bytes)
    const { bytesRead } = await fh.read(buf, 0, bytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } finally {
    await fh.close()
  }
}

/**
 * 只读文件尾部若干字节，用来取最后发言角色等收尾状态。
 * 首行可能被截断，调用方从末尾向前解析、跳过坏行即可。
 * @param {string} path 文件路径
 * @param {number} bytes 尾部字节数
 * @returns {Promise<string>} 尾部文本
 */
export async function peekTail(path, bytes = 8192) {
  const fh = await open(path, 'r')
  try {
    const { size } = await fh.stat()
    const len = Math.min(bytes, size)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    return buf.toString('utf8')
  } finally {
    await fh.close()
  }
}

/**
 * 从文件尾部取最后一条对话消息的角色（user/assistant），用于推导会话进度。
 * 压缩文件尾部不可直接解析，返回 undefined（调用方退回活跃度推导）。
 * @param {string} path 会话文件路径
 * @param {(rec: object) => (string|undefined)} roleOf 从记录提取对话角色
 * @returns {Promise<string|undefined>} 最后发言角色
 */
export async function tailLastRole(path, roleOf) {
  if (path.endsWith('.zst') || path.endsWith('.zstd')) return undefined
  try {
    const lines = (await peekTail(path, 8192)).split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      let rec
      try { rec = JSON.parse(line) } catch { continue }
      const role = roleOf(rec)
      if (role) return role
    }
  } catch {
    // 尾部不可读：退回活跃度推导
  }
  return undefined
}

/**
 * 只解出压缩文件的第一帧并返回首行，读够就停。
 * 列表元数据只用得到首行，不必把整个文件流完。
 * @param {string} path
 */
export async function firstLineOfZstd(path) {
  return new Promise(resolve => {
    const stream = createReadStream(path, { highWaterMark: 262144 })
    const dec = createZstdDecompress()
    let text = ''
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      stream.destroy()
      dec.destroy()
      resolve(value)
    }
    dec.on('data', c => {
      text += c.toString('utf8')
      // 拿到首行就收工，不等整帧；首行过长也截断（元数据都在开头）
      const nl = text.indexOf('\n')
      if (nl !== -1) finish(text.slice(0, nl))
      else if (text.length > 262144) finish(text)
    })
    dec.on('end', () => finish(text.split('\n')[0] ?? ''))
    dec.on('error', () => finish(text.split('\n')[0] ?? ''))
    stream.on('error', () => finish(''))
    stream.on('data', chunk => {
      // 非 zstd 内容：直接按文本取首行
      if (text === '' && chunk[0] === 0x7b) {
        finish(chunk.toString('utf8').split('\n')[0] ?? '')
        return
      }
      dec.write(chunk)
    })
    stream.on('end', () => dec.end())
  })
}

/**
 * 读文件首行（首行可能很长，逐块读到换行为止）。
 * @param {string} path
 * @param {number} cap 上限字节，防首行异常失控
 */
export async function readFirstLine(path, cap = 4 * 1024 * 1024) {
  const fh = await open(path, 'r')
  try {
    const blocks = []
    let total = 0
    for (;;) {
      const buf = Buffer.alloc(65536)
      const { bytesRead } = await fh.read(buf, 0, buf.length, total)
      if (bytesRead === 0) break
      const nl = buf.subarray(0, bytesRead).indexOf(10)
      if (nl !== -1) {
        blocks.push(buf.subarray(0, nl))
        break
      }
      blocks.push(buf.subarray(0, bytesRead))
      total += bytesRead
      if (total >= cap) break
    }
    return Buffer.concat(blocks).toString('utf8')
  } finally {
    await fh.close()
  }
}

/** 截断长文本用于列表摘要。 */
export function clip(text, max = 80) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}