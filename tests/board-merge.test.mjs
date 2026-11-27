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
