import { connectionRecords } from "./conversation-cache";

const records = connectionRecords<Set<() => void>>();
const keyFor = (taskId: string, targetId: string) => JSON.stringify([taskId, targetId]);

// In-memory invalidation only. Opening a file remains the source of its contents.
export function watchProjectDisk(client: object, taskId: string, targetId: string, changed: () => void) {
  const scoped = records(client), key = keyFor(taskId, targetId);
  let listeners = scoped.get(key);
  if (!listeners) { listeners = new Set(); scoped.set(key, listeners); }
  listeners.add(changed);
  return () => { listeners.delete(changed); if (!listeners.size) scoped.delete(key); };
}

export function projectDiskChanged(client: object, taskId: string, targetId: string) {
  records(client).get(keyFor(taskId, targetId))?.forEach(changed => changed());
}
