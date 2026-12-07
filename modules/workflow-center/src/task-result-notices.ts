import type { BoardTask } from "./local-session-client";

/** Terminal identities only. Card edits, heartbeats and input delivery are not replies. */
export function taskResultMarker(task: BoardTask): string | undefined {
  const run = task.currentRun;
  if (run) return ["completed", "failed", "cancelled"].includes(run.status)
    ? JSON.stringify(["run", run.id, run.status]) : undefined;
  const session = task.session;
  if (session?.lastTurnId) return ["completed", "failed", "interrupted"].includes(session.lastTurnStatus || "")
    ? JSON.stringify(["turn", session.id, session.lastTurnId, session.lastTurnStatus]) : undefined;
  const reply = session?.lastReply;
  return reply?.status === "completed" ? JSON.stringify(["reply", session!.id, reply.id]) : undefined;
}

/** Local observation, not a server unread count or a task completion decision. */
export function createTaskResultNotices() {
  const observed = new Map<string, string | undefined>();
  const completedReplies = new Map<string, string>();
  let pending: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  function publish(next: Set<string>) {
    pending = next; for (const listener of listeners) listener();
  }
  return {
    snapshot: () => pending,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    observe(tasks: readonly BoardTask[]) {
      let next: Set<string> | undefined;
      for (const task of tasks) {
        const session = task.session;
        const reply = session?.lastReply;
        if (session && reply?.status === "completed") {
          const identity = JSON.stringify([session.id, reply.id]);
          const seen = completedReplies.get(task.id) === identity;
          completedReplies.set(task.id, identity);
          // Losing the native turn ID can uncover a receipt already seen beneath it.
          if (seen && !task.currentRun && !session.lastTurnId) continue;
        }
        const marker = taskResultMarker(task), known = observed.has(task.id), previous = observed.get(task.id);
        // First observation establishes a baseline; don't flag all old sessions.
        if (known && marker && marker !== previous && !pending.has(task.id)) (next ||= new Set(pending)).add(task.id);
        if (!known || marker) observed.set(task.id, marker);
      }
      if (next) publish(next);
    },
    read(id: string) {
      if (!pending.has(id)) return;
      const next = new Set(pending); next.delete(id); publish(next);
    },
  };
}
