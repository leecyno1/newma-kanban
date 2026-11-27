import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(await readFile(resolve(root, 'workspace.json'), 'utf8'))
const { createJsonlWriter } = await import(pathToFileURL(resolve(root, config.dsh, 'src/adapters/jsonl-write.js')).href)
test('return writer creates a new session without exporting permission overrides', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-return-writer-'))
  t.after(() => rm(dir, { recursive: true }))
  const writer = createJsonlWriter({ root: dir, model: 'synthetic', version: 'synthetic' })
  const result = await writer.write({ externalId: 'original', projectDir: dir, turns: [
    { role: 'user', at: 1, blocks: [{ t: 'text', text: '合成需求' }] },
    { role: 'assistant', at: 2, blocks: [{ t: 'text', text: '合成结果' }] },
  ] })
  assert.notEqual(result.sessionId, 'original')
  assert.ok(result.path.startsWith(dir + '/'))
  const rows = (await readFile(result.path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.ok(rows.some(row => row.type === 'user' && row.message.content[0].text === '合成需求'))
  assert.ok(rows.some(row => row.type === 'assistant' && row.message.content[0].text === '合成结果'))
  assert.ok(rows.every(row => !Object.hasOwn(row, 'permissionMode')))
})
