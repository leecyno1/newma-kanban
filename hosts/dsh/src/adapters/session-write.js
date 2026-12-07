import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, link, mkdir, open, realpath, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'

export const isSessionUuid = id => typeof id === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)

export function prepareSessionFile(path, sessionId, cwd, text) {
  const data = Buffer.from(text)
  const receipt = { path, sessionId, cwd, bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
  return {
    receipt,
    async write() {
      const parent = dirname(path)
      await mkdir(parent, { recursive: true })
      const scratch = await mkdtemp(join(parent, '.handoff-'))
      const staged = join(scratch, 'session')
      try {
        await writeFile(staged, data, { flag: 'wx', mode: 0o600 })
        await link(staged, path)
        return { path, sessionId }
      } finally {
        await unlink(staged).catch(() => {})
        await rmdir(scratch).catch(() => {})
      }
    },
  }
}

export async function matchesSessionFile(receipt, root) {
  const { path, sessionId, bytes, sha256 } = receipt
  if (!isSessionUuid(sessionId) || typeof path !== 'string' || !isAbsolute(path) || !basename(path).endsWith(sessionId + '.jsonl')
    || !Number.isSafeInteger(bytes) || bytes < 1 || typeof sha256 !== 'string' || !/^[\da-f]{64}$/.test(sha256)) return false
  try {
    const file = await realpath(path)
    const withinRoot = relative(await realpath(root), file)
    if (!withinRoot || withinRoot.startsWith('..') || isAbsolute(withinRoot) || basename(file) !== basename(path)) return false
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size < bytes) return false
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({ start: 0, end: bytes - 1, autoClose: false })) hash.update(chunk)
      return hash.digest('hex') === sha256
    } finally { await handle.close() }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
    throw error
  }
}
