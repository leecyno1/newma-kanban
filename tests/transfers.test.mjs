import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(await readFile(resolve(root, 'workspace.json'), 'utf8'))
const { HandoffTransfers } = await import(pathToFileURL(resolve(root, config.dsh, 'src/transfers.js')).href)
const { invoke } = await import(pathToFileURL(resolve(root, config.dsh, 'src/index.js')).href)
async function store(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-transfers-'))
  t.after(() => rm(dir, { recursive: true }))
  return new HandoffTransfers(join(dir, 'transfers.json'))
}

test('import links survive reload; reopening reuses the host session without another import', async t => {
  const transfers = await store(t)
  let imports = 0
  const importer = async (source, id) => {
    imports++; assert.equal(source, 'codex'); assert.equal(id, 'original')
    return { sessionId: 'host-1', turns: 4 }
  }
  const row = await transfers.receive('codex', 'original', '任务标题', importer)
  assert.equal(row.hostSessionId, 'host-1')
  const restored = new HandoffTransfers(transfers.file)
  assert.equal((await restored.receive('codex', 'original', '任务标题', importer)).reused, true)
  assert.equal(imports, 1)
  assert.equal(restored.list()[0].title, '任务标题')
})

test('return records a new native session and never writes again on a repeated request', async t => {
  const transfers = await store(t)
  const row = await transfers.receive('qoder', 'original', '合成任务', async () => ({ sessionId: 'host-1', turns: 2 }))
  let writes = 0
  const writer = async (id, target) => {
    writes++; assert.equal(id, 'host-1'); assert.equal(target, 'qoder')
    return { sessionId: 'new-branch', path: '/synthetic/new-branch', turns: 6 }
  }
  const result = await transfers.giveBack(row.id, 'qoder', writer)
  assert.equal(result.sessionId, 'new-branch')
  assert.notEqual(result.sessionId, row.sourceId)
  const restored = new HandoffTransfers(transfers.file)
  assert.equal((await restored.giveBack(row.id, 'qoder', writer)).reused, true)
  await assert.rejects(restored.giveBack(row.id, 'claude', writer), /其他目标/)
  assert.equal(writes, 1)
  assert.equal(restored.list()[0].status, 'returned')
})

test('concurrent import and unknown outcomes do not auto-repeat a write', async t => {
  const transfers = await store(t)
  let release
  const pending = transfers.receive('claude', 'original', '合成任务', () => new Promise(resolve => { release = resolve }))
  await assert.rejects(transfers.receive('claude', 'original', '', async () => { throw Error('must not run') }), /正在接棒/)
  release({ sessionId: 'host-1', turns: 1 }); const row = await pending
  let writes = 0
  await assert.rejects(transfers.giveBack(row.id, 'claude', async () => { writes++; throw Error('unknown outcome') }), /unknown outcome/)
  const restored = new HandoffTransfers(transfers.file)
  await assert.rejects(restored.giveBack(row.id, 'claude', async () => { writes++ }), /待核验/)
  assert.equal(writes, 1)
  await assert.rejects(restored.giveBack(row.id, 'hermes', async () => {}), /不支持回填/)
})

test('unknown import outcome survives reload and cannot create a second host session', async t => {
  const transfers = await store(t)
  await assert.rejects(transfers.receive('codex', 'original', '合成任务', async () => { throw Error('unknown outcome') }), /unknown outcome/)
  const restored = new HandoffTransfers(transfers.file)
  await assert.rejects(restored.receive('codex', 'original', '', async () => { throw Error('must not run') }), /待核验/)
  assert.equal(restored.list()[0].status, 'unconfirmed')
})

test('source preparation failures survive reload and allow an explicit retry before any host write', async t => {
  const transfers = await store(t)
  let imports = 0
  const importer = async (source, id, prepared) => {
    imports++
    assert.equal(source, 'codex')
    assert.equal(id, 'original')
    assert.deepEqual(prepared, { events: ['synthetic'] })
    const saved = JSON.parse(await readFile(transfers.file, 'utf8'))
    assert.equal(saved.transfers[0].status, 'receiving')
    return { sessionId: 'host-1', turns: 1 }
  }
  await assert.rejects(transfers.receive('codex', 'original', '合成任务', importer,
    async () => { throw Error('source unavailable') }), { code: 'handoff-source-read-failed' })
  assert.equal(imports, 0)
  const failed = transfers.list()[0]
  assert.equal(failed.status, 'source-failed')
  const restored = new HandoffTransfers(transfers.file)
  const row = await restored.receive('codex', 'original', '合成任务', importer, async () => ({ events: ['synthetic'] }))
  assert.equal(row.id, failed.id)
  assert.equal(row.status, 'received')
  assert.equal(restored.list().length, 1)
  assert.equal(imports, 1)
  const again = await restored.receive('codex', 'original', '', importer, async () => { throw Error('must not reread') })
  assert.equal(again.reused, true)
  assert.equal(imports, 1)
})

test('source preparation excludes concurrent retries and host write uncertainty still blocks preparation', async t => {
  const transfers = await store(t)
  let release
  let imports = 0
  const pending = transfers.receive('codex', 'original', '合成任务', async () => {
    imports++
    throw Error('unknown host outcome')
  }, () => new Promise(resolve => { release = resolve }))
  assert.equal(transfers.list()[0].status, 'preparing')
  await assert.rejects(transfers.receive('codex', 'original', '', async () => {}, async () => {
    throw Error('must not reread')
  }), /正在接棒/)
  release({ events: [] })
  await assert.rejects(pending, /unknown host outcome/)
  const restored = new HandoffTransfers(transfers.file)
  await assert.rejects(restored.receive('codex', 'original', '', async () => { imports++ }, async () => {
    throw Error('must not reread')
  }), /待核验/)
  assert.equal(restored.list()[0].status, 'unconfirmed')
  assert.equal(imports, 1)
})

test('interrupted source reads remain retryable while interrupted import and return writes need verification', async t => {
  const transfers = await store(t)
  const rows = [
    { id: 'read', source: 'codex', sourceId: 'read', status: 'preparing' },
    { id: 'import', source: 'codex', sourceId: 'import', status: 'receiving' },
    { id: 'return', source: 'codex', sourceId: 'return', hostSessionId: 'host-1', status: 'returning' },
  ]
  const original = JSON.stringify({ version: 1, transfers: rows })
  await writeFile(transfers.file, original)
  const restored = new HandoffTransfers(transfers.file)
  assert.deepEqual(restored.list().map(row => row.status), ['source-failed', 'unconfirmed', 'unconfirmed'])
  assert.equal(await readFile(transfers.file, 'utf8'), original)
  await assert.rejects(restored.receive('codex', 'import', '', async () => { throw Error('must not write') }), /待核验/)
  await assert.rejects(restored.giveBack('return', 'codex', async () => { throw Error('must not write') }), /待核验/)
  assert.deepEqual(await restored.verify('return', () => { throw Error('missing evidence must not be inspected') }), { outcome: 'legacy' })
  const result = await restored.receive('codex', 'read', '', async () => ({ sessionId: 'new-host', turns: 1 }), async () => ({}))
  assert.equal(result.id, 'read')
  assert.equal(result.status, 'received')
})

test('a failed write-boundary save never calls the host and leaves only a retryable source phase on disk', async t => {
  const transfers = await store(t)
  const save = transfers.save.bind(transfers)
  let saves = 0
  transfers.save = () => {
    saves++
    if (saves === 2) throw Error('simulated write-boundary persistence failure')
    save()
  }
  let creates = 0
  const importer = async () => { creates++; return { sessionId: 'host-1', turns: 1 } }
  await assert.rejects(transfers.receive('codex', 'original', '合成任务', importer, async () => ({})), /persistence failure/)
  assert.equal(creates, 0)
  const restored = new HandoffTransfers(transfers.file)
  assert.equal(restored.list()[0].status, 'source-failed')
  await restored.receive('codex', 'original', '合成任务', importer, async () => ({}))
  assert.equal(creates, 1)
})

test('a running host task cannot be returned through the plugin API', async () => {
  let writes = 0
  const transfers = { list: () => [{ id: 'transfer-1', hostSessionId: 'host-1' }], giveBack() { writes++ } }
  const ctx = { agents: { get(id) { assert.equal(id, 'host-1'); return { status: 'running' } } } }
  await assert.rejects(invoke(ctx, 'returnTransfer', { id: 'transfer-1', target: 'codex' }, null, null, transfers), /仍在执行/)
  assert.equal(writes, 0)
})

test('the HTTP import route retries repaired sources and reuses receipts while uncertain writes remain blocked', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-source-recovery-'))
  t.after(() => rm(dir, { recursive: true }))
  const entry = pathToFileURL(resolve(root, config.dsh, 'src/index.js')).href
  const records = pathToFileURL(resolve(root, config.dsh, 'src/transfers.js')).href
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { createServer } from 'node:http'
    import { mkdir, writeFile, readFile, rm } from 'node:fs/promises'
    import { join } from 'node:path'
    import { routeHandler } from ${JSON.stringify(entry)}
    import { HandoffTransfers } from ${JSON.stringify(records)}
    const file = join(process.cwd(), 'transfers.json')
    let transfers = new HandoffTransfers(file)
    let creates = 0
    const host = new Map()
    const ctx = { sessionQuery: { async readSession(id) { return host.get(id) } }, agents: { async create({ sessionId, seed, agentOptions }) {
      creates++
      assert.ok(seed.some(event => event.type === 'user/message'))
      assert.deepEqual(agentOptions, {})
      const saved = JSON.parse(await readFile(file, 'utf8')).transfers.at(-1)
      assert.equal(saved.pending.sessionId, sessionId)
      host.set(sessionId, { session: { id: sessionId, cwd: process.cwd() }, events: seed })
      if (creates === 2) throw Error('simulated response loss after host write')
      return sessionId
    } } }
    let port
    const server = createServer((req, res) => routeHandler(ctx, port, null, null, transfers)(req, res))
    await new Promise(done => server.listen(0, '127.0.0.1', done))
    port = server.address().port
    const origin = 'http://127.0.0.1:' + port
    const sourceDir = join(process.cwd(), '.codex', 'sessions', '2026', '11', '26')
    const repairedId = '12345678-0000-0000-0000-123456789091'
    const unknownId = '12345678-0000-0000-0000-123456789092'
    const sourceFile = id => join(sourceDir, 'rollout-' + id + '.jsonl')
    const writeSource = async id => {
      await mkdir(sourceDir, { recursive: true })
      await writeFile(sourceFile(id), [
        { type: 'session_meta', payload: { id, cwd: process.cwd() } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '合成恢复验收' }] } },
      ].map(row => JSON.stringify(row) + '\\n').join(''))
    }
    const call = async (method, args = {}) => {
      const response = await fetch(origin + '/handoff/api/' + method, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-handoff-request': '1', origin },
        body: JSON.stringify(args), signal: AbortSignal.timeout(5000),
      })
      return { status: response.status, body: await response.json() }
    }
    const receive = id => call('receiveTransfer', { source: 'codex', id, title: '合成任务' })
    try {
      const missing = await receive(repairedId)
      assert.equal(missing.status, 400)
      assert.equal(missing.body.code, 'handoff-source-read-failed')
      assert.equal(creates, 0)
      const failed = (await call('getTransfers')).body.result[0]
      assert.equal(failed.status, 'source-failed')
      transfers = new HandoffTransfers(file)
      await writeSource(repairedId)
      const originalSource = await readFile(sourceFile(repairedId), 'utf8')
      const repaired = await receive(repairedId)
      assert.equal(repaired.status, 200)
      assert.equal(repaired.body.result.id, failed.id)
      assert.equal(repaired.body.result.status, 'received')
      assert.equal(creates, 1)
      assert.equal(await readFile(sourceFile(repairedId), 'utf8'), originalSource)
      await rm(sourceFile(repairedId))
      transfers = new HandoffTransfers(file)
      const reused = await receive(repairedId)
      assert.equal(reused.status, 200)
      assert.equal(reused.body.result.hostSessionId, repaired.body.result.hostSessionId)
      assert.equal(reused.body.result.reused, true)
      await writeSource(unknownId)
      const unknown = await receive(unknownId)
      assert.equal(unknown.status, 400)
      assert.equal(unknown.body.code, undefined)
      assert.equal(creates, 2)
      transfers = new HandoffTransfers(file)
      const blocked = await receive(unknownId)
      assert.equal(blocked.status, 400)
      assert.match(blocked.body.error, /待核验/)
      assert.equal(creates, 2)
      const rows = (await call('getTransfers')).body.result
      assert.deepEqual(rows.map(row => row.status), ['received', 'unconfirmed'])
      const [knownHostId, uncertainHostId] = [...host.keys()]
      const full = host.get(uncertainHostId)
      const checks = rows[1].id
      assert.equal(rows[1].pendingKind, 'receive')
      assert.equal(rows[1].pending, undefined)
      host.set(uncertainHostId, { ...full, events: full.events.slice(0, -1) })
      assert.deepEqual((await call('verifyTransfer', { id: checks })).body.result, { outcome: 'pending' })
      host.set(uncertainHostId, host.get(knownHostId))
      assert.deepEqual((await call('verifyTransfer', { id: checks })).body.result, { outcome: 'pending' })
      host.set(uncertainHostId, full)
      assert.deepEqual((await call('verifyTransfer', { id: checks })).body.result, { outcome: 'verified', status: 'received' })
      transfers = new HandoffTransfers(file)
      assert.equal((await receive(unknownId)).body.result.hostSessionId, uncertainHostId)
      assert.equal(creates, 2)
      const command = (await call('resumeTransfer', { id: checks, side: 'source' })).body.result.command
      assert.ok(command.includes(' && CODEX_HOME='))
      assert.ok(command.endsWith(' codex resume ' + unknownId))
    } finally {
      server.closeAllConnections()
      await new Promise(done => server.close(done))
    }
  `], { cwd: dir, env: { HOME: dir, USERPROFILE: dir }, timeout: 20000 })
})

test('return recovery checks the exact native artifact and resumes without a second write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-return-recovery-'))
  t.after(() => rm(dir, { recursive: true }))
  const entry = pathToFileURL(resolve(root, config.dsh, 'src/index.js')).href
  const records = pathToFileURL(resolve(root, config.dsh, 'src/transfers.js')).href
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { appendFile, mkdir, readFile, rename, writeFile, readdir } from 'node:fs/promises'
    import { dirname, join } from 'node:path'
    import { invoke } from ${JSON.stringify(entry)}
    import { HandoffTransfers } from ${JSON.stringify(records)}
    const cwd = join(process.cwd(), "project's folder")
    await mkdir(cwd)
    let sourceUnavailable = false
    let reads = 0
    const ctx = {
      agents: { get() {} },
      sessionQuery: { async readSession(id) {
        reads++
        if (sourceUnavailable) throw Error('source unavailable')
        return { session: { id, cwd, createdAt: 1 }, events: [
          { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '合成回填' }] } },
        ] }
      } },
    }
    const cmds = { codex: 'codex resume', qoder: 'qoder -r', claude: 'claude --resume' }
    for (const [target, cli] of Object.entries(cmds)) {
      const file = join(process.cwd(), target + '.json')
      let transfers = new HandoffTransfers(file)
      const call = (method, args) => invoke(ctx, method, args, null, null, transfers)
      const row = await transfers.receive('codex', 'synthetic-source', '', async () => ({ sessionId: 'host-1', turns: 1 }))
      const args = { id: row.id, target }
      sourceUnavailable = true
      await assert.rejects(call('returnTransfer', args), /source unavailable/)
      assert.equal(transfers.list()[0].status, 'received')
      sourceUnavailable = false
      const save = transfers.save.bind(transfers)
      transfers.save = () => {
        if (transfers.list()[0].status === 'returned') throw Error('simulated receipt loss')
        save()
      }
      await assert.rejects(call('returnTransfer', args), /receipt loss/)
      const [{ pending }] = JSON.parse(await readFile(file, 'utf8')).transfers
      const original = await readFile(pending.path)
      assert.equal(pending.kind, 'return')
      transfers = new HandoffTransfers(file)
      await assert.rejects(call('returnTransfer', args), /待核验/)
      await assert.rejects(call('resumeTransfer', { id: row.id, side: 'returned' }), /没有可续聊/)
      const backup = pending.path + '.original'
      await rename(pending.path, backup)
      await writeFile(pending.path, Buffer.alloc(original.length, 'x'))
      assert.deepEqual(await call('verifyTransfer', { id: row.id }), { outcome: 'pending' })
      await rename(backup, pending.path)
      await appendFile(pending.path, '{}\\n')
      const readsBeforeCheck = reads
      assert.deepEqual(await call('verifyTransfer', { id: row.id }), { outcome: 'verified', status: 'returned' })
      transfers = new HandoffTransfers(file)
      const returned = await call('returnTransfer', args)
      assert.equal(returned.reused, true)
      assert.equal(reads, readsBeforeCheck)
      assert.equal(returned.sessionId, pending.sessionId)
      const { command } = await call('resumeTransfer', { id: row.id, side: 'returned' })
      assert.ok(command.startsWith("cd '"))
      assert.ok(command.endsWith((target === 'codex' ? ' ' : ' && ') + cli + ' ' + pending.sessionId))
      if (target === 'codex') assert.ok(command.includes(' && CODEX_HOME='))
      assert.deepEqual(await readdir(dirname(pending.path)), [pending.path.split('/').at(-1)])
      assert.equal((await readFile(pending.path)).subarray(0, original.length).compare(original), 0)
    }
  `], { cwd: dir, env: { HOME: dir, USERPROFILE: dir }, timeout: 20000 })
})

test('Codex return uses the host snapshot and leaves the provider to the receiving CLI', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-native-snapshot-'))
  t.after(() => rm(dir, { recursive: true }))
  const module = pathToFileURL(resolve(root, config.dsh, 'src/index.js')).href
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { pushTo } from ${JSON.stringify(module)}
    const ctx = { sessionQuery: { async readSession(id) {
      return { session: { id, cwd: process.cwd(), createdAt: 1 }, events: [
        { type: 'user/message', time: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '合成接续' }] } },
      ] }
    } } }
    console.log(JSON.stringify(await pushTo(ctx, 'host-1', 'codex')))
  `], { cwd: dir, env: { HOME: dir, USERPROFILE: dir } })
  const result = JSON.parse(stdout)
  assert.equal(result.turns, 1)
  assert.equal(result.readEvents, 1)
  assert.notEqual(result.sessionId, 'host-1')
  const [meta, message] = (await readFile(result.path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(meta.payload.id, result.sessionId)
  assert.equal(Object.hasOwn(meta.payload, 'model_provider'), false)
  assert.equal(message.payload.content[0].text, '合成接续')
})

test('DSH discovers a new Codex session after warming the compatibility directory cache', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-refresh-source-'))
  t.after(() => rm(dir, { recursive: true }))
  const module = pathToFileURL(resolve(root, config.dsh, 'src/index.js')).href
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { mkdir, writeFile } from 'node:fs/promises'
    import { join } from 'node:path'
    import { invoke } from ${JSON.stringify(module)}
    const base = join(process.cwd(), '.codex', 'sessions', '2026', '11', '25')
    await mkdir(base, { recursive: true })
    const add = (id, body) => writeFile(join(base, 'rollout-' + id + '.jsonl'), [
      { type: 'session_meta', payload: { id, cwd: process.cwd() } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: body }] } },
    ].map(row => JSON.stringify(row) + '\\n').join(''))
    const first = '12345678-0000-0000-0000-123456789000'
    const later = '12345678-0000-0000-0000-123456789001'
    const newest = '12345678-0000-0000-0000-123456789002'
    await add(first, '合成任务一')
    const list = () => invoke(null, 'list', { source: 'codex' })
    assert.deepEqual((await list()).rows.map(row => row.id), [first])
    await add(later, '合成任务二')
    const read = await invoke(null, 'read', { source: 'codex', id: later })
    assert.equal(read.digests[0].text, '合成任务二')
    await add(newest, '合成任务三')
    await invoke(null, 'refresh')
    assert.ok((await list()).rows.some(row => row.id === newest))
  `], { cwd: dir, env: { HOME: dir, USERPROFILE: dir } })
})
