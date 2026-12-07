import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planBoardMerge } from '../src/board-merge.mjs'
const task = (extra = {}) => ({ id: 'kanban-task-1', revision: 7, tool: 'codex', sessionId: 'codex:native-1', lane: 'incomplete', disposition: 'active', ...extra })

test('maps only explicit decisions and preserves task identity/revision', () => {
  const plan = planBoardMerge({ lanes: { 'codex:native-1': 'done' }, disposition: { 'codex:native-1': 'archive' } }, [task()])
  assert.deepEqual(plan.changes.map(x => [x.id, x.revision, x.action]), [['kanban-task-1', 7, 'done'], ['kanban-task-1', 7, 'archive']])
  assert.equal(plan.mode, 'preview-only')
})
test('does not infer progress or overwrite manual core decisions', () => {
  assert.deepEqual(planBoardMerge({}, [task()]).changes, [])
  const plan = planBoardMerge({ lanes: { 'codex:native-1': 'done' } }, [task({ manualLane: true })])
  assert.equal(plan.conflicts[0].reason, 'both-have-manual-lane')
  assert.equal(plan.changes.length, 0)
})
test('refuses active/unknown execution and never imports a running claim', () => {
  for (const extra of [{ running: true }, { currentRun: { status: 'unconfirmed' } }]) {
    assert.equal(planBoardMerge({ disposition: { 'codex:native-1': 'trash' } }, [task(extra)]).changes.length, 0)
  }
  assert.equal(planBoardMerge({ lanes: { 'codex:native-1': 'running' } }, [task()]).conflicts[0].reason, 'not-execution-evidence')
})
test('identifies ambiguous profiles, unmatched sources, and custom titles without overwriting', () => {
  assert.equal(planBoardMerge({ lanes: { 'codex:native-1': 'done' } }, [task(), task({ id: 'other' })]).conflicts[0].reason, 'multiple-profiles')
  const plan = planBoardMerge({ names: { 'codex:native-1': '自定义', 'dsh:other': 'DSH' } }, [task()])
  assert.equal(plan.names[0].name, '自定义')
  assert.deepEqual(plan.unmatched, ['dsh:other'])
  assert.equal(plan.changes.length, 0)
})

const storeA = '1'.repeat(64)
const storeB = '2'.repeat(64)
function openCodeCard(scope, id, mounted = false) {
  const sessionId = scope ? 'opencode:store-' + scope + ':ses_same' : 'opencode:ses_same'
  return task({ id, tool: 'opencode', sessionId, session: mounted ? { id: sessionId, nativeId: 'ses_same' } : null })
}
const oldDecisions = { lanes: { 'opencode:ses_same': 'done' }, disposition: { 'opencode:ses_same': 'archive' },
  names: { 'opencode:ses_same': '旧卡名' } }

test('legacy OpenCode decisions require source review even with just one visible match', () => {
  for (const card of [openCodeCard(storeA, 'current', true), openCodeCard(null, 'legacy')]) {
    const plan = planBoardMerge(oldDecisions, [card])
    assert.deepEqual(plan.changes, [])
    assert.deepEqual(plan.names, [])
    assert.equal(plan.conflicts[0].reason, 'source-scope-unverified')
    assert.deepEqual(plan.conflicts[0].candidates.map(row => row.id), [card.id])
    assert.deepEqual(plan.conflicts[0].incoming, { lane: 'done', disposition: 'archive', name: '旧卡名' })
  }
})
test('lists every matching source including offline and adopted rows without exposing conversation data', () => {
  const red = { ...openCodeCard(storeA, 'red', true), description: 'private', session: { nativeId: 'ses_same', cwd: '/private/path' } }
  const blue = { ...openCodeCard(storeB, 'blue'), nativeSource: { threadId: 'ses_same' } }
  const legacy = openCodeCard(null, 'old')
  const plan = planBoardMerge(oldDecisions, [red, blue, legacy])
  assert.deepEqual(plan.changes, [])
  assert.deepEqual(plan.names, [])
  assert.equal(plan.conflicts[0].reason, 'multiple-profiles')
  assert.deepEqual(plan.conflicts[0].candidates.map(row => row.sessionId).sort(), [blue.sessionId, legacy.sessionId, red.sessionId].sort())
  assert.doesNotMatch(JSON.stringify(plan), /private/)
})
test('matches an explicitly scoped decision to its exact stored identity whether mounted or offline', () => {
  const red = openCodeCard(storeA, 'red', true), blue = openCodeCard(storeB, 'blue')
  const board = { lanes: { [red.sessionId]: 'review', [blue.sessionId]: 'done' } }
  const plan = planBoardMerge(board, [red, blue, openCodeCard(null, 'legacy')])
  assert.deepEqual(plan.changes.map(row => [row.id, row.action]), [['red', 'review'], ['blue', 'done']])
  assert.deepEqual(plan.unmatched, [])
})
test('never assigns an unscoped legacy Codex mark to the only custom profile', () => {
  const sessionId = 'codex:profile-' + 'a'.repeat(24) + ':native-1'
  for (const session of [null, { id: sessionId, nativeId: 'native-1' }]) {
    const card = task({ sessionId, session })
    const plan = planBoardMerge({ lanes: { 'codex:native-1': 'done' } }, [card])
    assert.deepEqual(plan.changes, [])
    assert.equal(plan.conflicts[0].reason, 'source-scope-unverified')
    assert.deepEqual(plan.conflicts[0].candidates.map(row => row.id), [card.id])
  }
})

test('does not treat malformed scope keys as exact source evidence', () => {
  const sessionId = 'opencode:store-invalid:ses_same'
  const plan = planBoardMerge({ lanes: { [sessionId]: 'done' } }, [task({ tool: 'opencode', sessionId })])
  assert.deepEqual(plan.unmatched, [sessionId])
  assert.deepEqual(plan.changes, [])
})

test('previews persisted legacy card decisions even without any DSH marks', () => {
  const old = { ...openCodeCard(null, 'legacy'), manualLane: true, lane: 'done', disposition: 'archive' }
  const red = openCodeCard(storeA, 'red'), blue = openCodeCard(storeB, 'blue', true)
  const plan = planBoardMerge({}, [old, blue, red, task()])
  const [review] = plan.legacyCards
  assert.deepEqual(plan.changes, [])
  assert.deepEqual(review.original, { id: 'legacy', revision: 7, sessionId: old.sessionId, lane: 'done',
    disposition: 'archive', manualLane: true, mounted: false, adopted: false })
  assert.deepEqual(review.candidates.map(row => [row.id, row.mounted]), [['blue', true], ['red', false]])
  assert.deepEqual(planBoardMerge({}, [old]).legacyCards[0].candidates, [])
})
