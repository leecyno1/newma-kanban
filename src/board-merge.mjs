/** Preview only explicit DSH decisions. Never infer completion or execution from age. */
export function planBoardMerge(board, tasks) {
  const sessions = new Map()
  for (const task of tasks) {
    if (!task.sessionId || task.nativeSource) continue
    const nativeId = task.session?.nativeId || (task.sessionId.startsWith(task.tool + ':profile-') ? '' : task.sessionId.slice(task.tool.length + 1))
    if (!nativeId) continue
    const key = task.tool + ':' + nativeId
    const matches = sessions.get(key) || []
    matches.push(task); sessions.set(key, matches)
  }
  const changes = [], conflicts = [], unmatched = [], names = []
  const keys = new Set([...Object.keys(board.lanes || {}), ...Object.keys(board.disposition || {}), ...Object.keys(board.names || {})])
  for (const key of keys) {
    const matches = sessions.get(key) || []
    if (!matches.length) { unmatched.push(key); continue }
    if (matches.length !== 1) { conflicts.push({ key, reason: 'multiple-profiles' }); continue }
    const task = matches[0], lane = board.lanes?.[key], disposition = board.disposition?.[key]
    const before = { id: task.id, revision: task.revision }
    if (board.names?.[key] && board.names[key] !== task.title) names.push({ ...before, key, name: board.names[key], reason: 'needs-title-merge' })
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
  return { mode: 'preview-only', changes, conflicts, unmatched, names }
}
