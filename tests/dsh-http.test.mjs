import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(await readFile(resolve(root, 'workspace.json'), 'utf8'))
const load = path => import(pathToFileURL(resolve(root, config.dsh, path)).href)
const { routeHandler } = await load('src/index.js')
const { HandoffSettings } = await load('src/settings.js')
const { HandoffBoard } = await load('src/board.js')
const { HandoffTransfers } = await load('src/transfers.js')

test('DSH real HTTP route persists the shared board address without starting an Agent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kanban-http-'))
  const settings = new HandoffSettings(join(dir, 'settings.json'))
  const board = new HandoffBoard(join(dir, 'board.json'))
  const transfers = new HandoffTransfers(join(dir, 'transfers.json'))
  let executions = 0
  const ctx = { agents: { create() { executions++; throw Error('unexpected execution') } } }
  let handle
  const server = createServer((req, res) => handle(req, res))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(dir, { recursive: true })
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const port = server.address().port, origin = `http://127.0.0.1:${port}`
  handle = routeHandler(ctx, port, settings, board, transfers)
  const call = async (method, args = {}, requestOrigin = origin) => {
    const res = await fetch(`${origin}/handoff/api/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-handoff-request': '1', origin: requestOrigin },
      body: JSON.stringify(args), signal: AbortSignal.timeout(5000),
    })
    return { status: res.status, body: await res.json() }
  }
  assert.equal((await call('getKanban', { parentOrigin: origin })).body.result.url, '')
  const address = 'http://127.0.0.1:18989/mod-runtime/workflow-center/'
  assert.equal((await call('setSettings', { kanbanUrl: address })).status, 200)
  assert.equal(new HandoffSettings(settings.file).get().kanbanUrl, address)
  const connected = await call('getKanban', { parentOrigin: origin })
  assert.equal(connected.status, 200)
  const url = new URL(connected.body.result.url)
  assert.equal(url.origin, 'http://127.0.0.1:18989')
  assert.equal(url.searchParams.get('parentOrigin'), origin)
  assert.equal(url.searchParams.get('host'), 'dsh')
  assert.equal(url.searchParams.get('workspace'), 'sessions')
  const desktop = await call('getKanban', { parentOrigin: 'dsh-app://app' })
  assert.equal(new URL(desktop.body.result.url).searchParams.get('parentOrigin'), 'dsh-app://app')
  assert.equal((await call('getKanban', { parentOrigin: 'null' })).status, 400)
  assert.deepEqual((await call('getTransfers')).body.result, [])
  assert.equal((await call('receiveTransfer', { source: 'unknown', id: 'fake' })).status, 400)
  assert.equal((await call('receiveTransfer', { source: 'codex', id: '' })).status, 400)
  assert.equal((await call('returnTransfer', { id: 'not-present', target: 'codex' })).status, 400)
  assert.equal((await call('setSettings', { kanbanUrl: 'https://remote.example' })).status, 400)
  assert.equal(new HandoffSettings(settings.file).get().kanbanUrl, address)
  assert.equal((await call('getKanban', { parentOrigin: origin }, 'http://localhost:1')).status, 403)
  const emptyBoard = { lanes: {}, names: {}, disposition: {} }
  assert.deepEqual((await call('getBoard')).body.result, emptyBoard)
  assert.deepEqual(board.get(), emptyBoard)
  assert.equal(executions, 0)
  assert.equal(settings.get().autoHandoff, false)
  assert.equal(settings.get().scheduledHandoff, false)
})
