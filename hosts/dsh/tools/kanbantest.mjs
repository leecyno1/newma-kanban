import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { kanbanFrameUrl, normalizeKanbanUrl } from '../src/kanban.js'
import { HandoffSettings } from '../src/settings.js'
import { listHermesSessions } from '../src/adapters/hermes.js'
import { listOpenCodeSessions } from '../src/adapters/opencode.js'

assert.equal(normalizeKanbanUrl(''), '')
for (const value of ['https://example.com/', 'http://user:password@localhost:1234/', 'http://localhost:1234/?token=secret']) {
  assert.throws(() => normalizeKanbanUrl(value))
}
const url = new URL(kanbanFrameUrl('http://127.0.0.1:1234/mod-runtime/workflow-center/', 'dsh', 'http://127.0.0.1:5678'))
assert.equal(url.searchParams.get('host'), 'dsh')
assert.equal(url.searchParams.get('source'), 'local')
assert.equal(url.searchParams.get('parentOrigin'), 'http://127.0.0.1:5678')
assert.throws(() => kanbanFrameUrl('http://localhost:1234/', 'other', 'http://localhost:5678'))
assert.throws(() => kanbanFrameUrl('http://localhost:1234/', 'dsh', 'https://remote.example'))
assert.throws(() => kanbanFrameUrl('http://localhost:1234/', 'dsh', 'http://localhost:1234'))
assert.equal(new URL(kanbanFrameUrl('http://localhost:1234/', 'dsh', 'dsh-app://app')).searchParams.get('parentOrigin'), 'dsh-app://app')
for (const origin of ['null', 'dsh-app://other', 'dsh-app://app/', 'file://app']) {
  assert.throws(() => kanbanFrameUrl('http://localhost:1234/', 'dsh', origin))
}
assert.throws(() => kanbanFrameUrl('http://localhost:1234/', 'hermes-desktop', 'dsh-app://app'))
const dir = await mkdtemp(join(tmpdir(), 'kanban-plugin-'))
try {
  const settings = new HandoffSettings(join(dir, 'settings.json'))
  settings.set({ autoTargets: 'claude', kanbanUrl: 'http://127.0.0.1:1234/' })
  assert.deepEqual(settings.targets(), ['claude'])
  assert.equal(new HandoffSettings(settings.file).get().kanbanUrl, 'http://127.0.0.1:1234/')
  assert.throws(() => settings.set({ kanbanUrl: 'https://example.com/' }))
  assert.equal(settings.get().kanbanUrl, 'http://127.0.0.1:1234/')
  const path = join(dir, 'hermes.db'), db = new DatabaseSync(path)
  db.exec(`CREATE TABLE sessions(id TEXT, title TEXT, display_name TEXT, cwd TEXT, last_activity_at INTEGER, started_at INTEGER, archived INTEGER, hidden INTEGER);
    CREATE TABLE messages(session_id TEXT, role TEXT, timestamp INTEGER);
    INSERT INTO sessions VALUES ('one','合成任务',NULL,'/synthetic',1000,1000,0,0);
    INSERT INTO messages VALUES ('one','user',1000),('one','assistant',1000);`)
  db.close()
  const [row] = listHermesSessions(path)
  assert.equal(row.lastRole, 'assistant')
  assert.equal(row.updatedAt, 1000000)
  assert.equal(row.title, '合成任务')
  const openCodePath = join(dir, 'opencode.db'), openCode = new DatabaseSync(openCodePath)
  openCode.exec(`CREATE TABLE session(id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_archived INTEGER, parent_id TEXT);
    INSERT INTO session VALUES
      ('older','同名','/synthetic/one',1000,NULL,NULL),
      ('parent','同名','/synthetic/two',2000,NULL,NULL),
      ('child','子代理','/synthetic/two',3000,NULL,'parent'),
      ('archived','已归档','/synthetic/two',4000,4000,NULL);`)
  openCode.close()
  assert.deepEqual(listOpenCodeSessions(openCodePath).map(session => [session.externalId, session.projectDir]),
    [['parent', '/synthetic/two'], ['older', '/synthetic/one']])
  assert.deepEqual(listOpenCodeSessions(openCodePath, 1).map(session => session.externalId), ['parent'])
} finally { await rm(dir, { recursive: true }) }
console.log('✓ Kanban 地址/宿主、设置保留、Claude 目标、Hermes 角色和 OpenCode 顶层会话（合成数据）')
