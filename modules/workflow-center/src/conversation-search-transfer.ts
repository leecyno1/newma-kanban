import type { BoardTask } from "./local-session-client";

export type ConversationSearchTarget =
  | { kind: "message"; key: string }
  | { kind: "run"; runId: string; anchor: string };

/** One-time in-memory handoff, bound to the original client, account and task. */
export type ConversationSearchTransfer = {
  owner: object; accountScope?: string; taskId: string; identity: string;
  query: string; scope: "runs" | "source"; target?: ConversationSearchTarget;
};

type ScopedClient = { draftScope?: () => string | undefined };
function identity(task: BoardTask) {
  const source = task.nativeSource;
  return JSON.stringify([task.id, task.sessionId ?? null, source
    ? [source.sessionId, source.threadId, source.targetId, source.historyBoundary] : null]);
}

export function searchTransfer(client: object & ScopedClient, task: BoardTask, query: string,
  scope: "runs" | "source", target?: ConversationSearchTarget): ConversationSearchTransfer {
  return { owner: client, accountScope: client.draftScope?.(), taskId: task.id, identity: identity(task), query, scope, target };
}

export function matchesSearchTransfer(client: object & ScopedClient, task: BoardTask | undefined, transfer?: ConversationSearchTransfer) {
  return !!task && !!transfer && transfer.owner === client && transfer.accountScope === client.draftScope?.()
    && transfer.taskId === task.id && transfer.identity === identity(task);
}
