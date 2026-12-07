import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { invoke } from '../hosts/dsh/src/index.js'
import { HandoffTransfers } from '../hosts/dsh/src/transfers.js'

for (const source of ['codex', 'opencode']) test(source + ' binds import, retry and source resume to the confirmed store', async t => {
  const tmp = await realpath(await mkdtemp(join(tmpdir(), 'newma-scope-')))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const file = join(tmp, 'transfers.json')
  let transfers = new HandoffTransfers(file)
  const imported = []
  const ctx = { agents: { create: async ({ seed }) => { imported.push(JSON.stringify(seed)) } } }
  const call = (method, args) => invoke(ctx, method, args, { get: () => ({}) }, null, transfers)
  const roots = [], scopes = []
  const id = source === 'codex' ? '01234567-1234-1234-1234-012345678901' : 'ses_duplicate'
  for (const label of ['BLUE', 'RED']) {
    const root = join(tmp, label + " #'data", source)
    await mkdir(root, { recursive: true })
    roots.push(root)
    const path = source === 'codex' ? root : join(root, 'opencode.db')
    scopes.push(createHash('sha256').update(path).digest('hex'))
    const db = new DatabaseSync(source === 'codex' ? join(root, 'state_5.sqlite') : path)
    try {
      if (source === 'codex') {
        const dir = join(root, 'sessions'), rollout = join(dir, 'rollout-' + id + '.jsonl')
        await mkdir(dir)
        await writeFile(rollout, [
          { type: 'session_meta', payload: { id, cwd: tmp } },
          { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: label }] } },
        ].map(r => JSON.stringify(r)).join('\n'))
        db.exec('CREATE TABLE threads(id,rollout_path,cwd,source,archived)')
        db.prepare('INSERT INTO threads VALUES(?,?,?,?,0)').run(id, rollout, tmp, 'cli')
      } else {
        db.exec('CREATE TABLE session(id,title,directory,time_created,time_updated,time_archived,parent_id); CREATE TABLE message(id,session_id,data,time_created); CREATE TABLE part(message_id,data,time_created)')
        db.prepare('INSERT INTO session VALUES(?,?,?,1,2,NULL,NULL)').run(id, label, tmp)
        db.prepare('INSERT INTO message VALUES(?,?,?,1)').run('m', id, JSON.stringify({ role: 'user' }))
        db.prepare('INSERT INTO part VALUES(?,?,1)').run('m', JSON.stringify({ type: 'text', text: label }))
      }
    } finally { db.close() }
  }
  const key = 'NEWMA_HANDOFF_' + source.toUpperCase() + '_ROOTS'
  const previous = process.env[key]
  process.env[key] = JSON.stringify(roots)
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous })
  const receive = scope => call('receiveScopedTransfer', { source, id, scope })
  const [blue, red] = await Promise.all(scopes.map(receive))
  assert.notEqual(blue.hostSessionId, red.hostSessionId)
  assert.ok(imported.some(seed => seed.includes('BLUE') && !seed.includes('RED')))
  assert.ok(imported.some(seed => seed.includes('RED') && !seed.includes('BLUE')))
  transfers = new HandoffTransfers(file)
  assert.equal((await receive(scopes[0])).hostSessionId, blue.hostSessionId)
  const { command } = await call('resumeTransfer', { id: red.id, side: 'source' })
  assert.match(command, /RED/)
  assert.doesNotMatch(command, /BLUE/)
  await assert.rejects(receive('0'.repeat(64)), /目录/)
  await assert.rejects(call('receiveScopedTransfer', { source, id }), /目录/)
  await rm(roots[1], { recursive: true })
  await assert.rejects(call('resumeTransfer', { id: red.id, side: 'source' }), /目录/)
  assert.equal(imported.length, 2)
})
