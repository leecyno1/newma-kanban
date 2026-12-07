import { dshMarkKeys } from '../modules/workflow-center/src/dsh-mark-keys.mjs'

function reviewCard(task) {
  return {
    id: task.id, revision: task.revision, sessionId: task.sessionId,
    lane: task.lane, disposition: task.disposition, manualLane: !!task.manualLane,
    mounted: task.session?.id === task.sessionId, adopted: !!task.nativeSource,
  }
}

/** Preview only explicit DSH decisions. Never infer completion or execution from age. */
export function planBoardMerge(board, tasks) {
  // Use the identity persisted by the catalog, also present when the source is offline.
  const sessions = new Map()
  const oldCards = []
  for (const task of tasks) {
    const key = task.sessionId
    const keys = dshMarkKeys(task.tool, key)
    if (!keys.length) continue
    if (task.tool === 'opencode' && keys.length === 1) oldCards.push(task)
    for (const lookup of keys) {
      const matches = sessions.get(lookup) || []
      matches.push(task)
      sessions.set(lookup, matches)
    }
  }
  const changes = [], conflicts = [], unmatched = [], names = []
  const keys = new Set([...Object.keys(board.lanes || {}), ...Object.keys(board.disposition || {}), ...Object.keys(board.names || {})])
  for (const key of keys) {
    const matches = sessions.get(key) || []
    if (!matches.length) { unmatched.push(key); continue }
    const lane = board.lanes?.[key], disposition = board.disposition?.[key], name = board.names?.[key]
    const task = matches[0]
    const unknownScope = key !== task.sessionId || (task.tool === 'opencode' && !key.startsWith('opencode:store-'))
    if (matches.length !== 1 || unknownScope) {
      conflicts.push({
        key, reason: matches.length > 1 ? 'multiple-profiles' : 'source-scope-unverified',
        incoming: { ...(lane && { lane }), ...(disposition && { disposition }), ...(name && { name }) },
        candidates: matches.map(reviewCard),
      })
      continue
    }
    if (task.nativeSource) { unmatched.push(key); continue }
    const before = { id: task.id, revision: task.revision }
    if (name && name !== task.title) names.push({ ...before, key, name, reason: 'needs-title-merge' })
    if (task.running || ['submitting', 'queued', 'running', 'unconfirmed'].includes(task.currentRun?.status)) {
      conflicts.push({ key, reason: 'execution-not-settled' }); continue
    }
    if (lane && lane !== task.lane) {
      if (task.manualLane) conflicts.push({ key, reason: 'both-have-manual-lane', incoming: lane, current: task.lane })
      else if (['todo', 'incomplete', 'review', 'done'].includes(lane)) changes.push({ ...before, key, action: lane })
      else conflicts.push({ key, reason: 'not-execution-evidence', incoming: lane })
    }
    if (['archive', 'trash'].includes(disposition) && disposition !== task.disposition) {
      if (task.disposition !== 'active') conflicts.push({ key, reason: 'both-have-disposition' })
      else changes.push({ ...before, key, action: disposition })
    }
  }
  const legacyCards = oldCards.map(task => ({
    original: reviewCard(task),
    candidates: sessions.get(task.sessionId).filter(row => row.sessionId !== task.sessionId).map(reviewCard),
  }))
  return { mode: 'preview-only', changes, conflicts, unmatched, names, legacyCards }
}
