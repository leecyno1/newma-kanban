import type { BoardTask, createLocalSessionClient } from "./local-session-client";

/** A newer current run is safe only when the accepted run is terminal and ordered before it. */
export async function confirmedRunInTask(client: ReturnType<typeof createLocalSessionClient>, task: BoardTask, expectedRunId: string) {
  const current = task.currentRun;
  if (!current || current.taskId !== task.id) return false;
  if (current.id === expectedRunId) return true;
  const earlier = await client.taskRun(task.id, expectedRunId);
  const earlierRevision = earlier.request?.revision, currentRevision = current.request?.revision;
  return earlier.id === expectedRunId && earlier.taskId === task.id
    && ["completed", "failed", "cancelled"].includes(earlier.status)
    && Number.isSafeInteger(earlierRevision) && Number.isSafeInteger(currentRevision)
    && currentRevision > earlierRevision;
}
