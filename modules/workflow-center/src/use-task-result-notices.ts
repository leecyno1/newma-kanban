import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { BoardTask } from "./local-session-client";
import { createTaskResultNotices } from "./task-result-notices";

/** No content, polling or disk writes. Changing the connection/database starts a new baseline. */
export function useTaskResultNotices(client: object & { draftScope?: () => string | undefined }, tasks: readonly BoardTask[]) {
  const scope = client.draftScope?.();
  const store = useMemo(createTaskResultNotices, [client, scope]);
  const pending = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useLayoutEffect(() => { store.observe(tasks); }, [store, tasks]);
  return { pending, markRead: store.read };
}
