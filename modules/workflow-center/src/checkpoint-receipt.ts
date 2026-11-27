import { useSyncExternalStore } from "react";
import { composerStorage } from "./composer-storage";

export type CheckpointReceipt = { status: "idle" | "pending" | "unconfirmed" | "rejected" } | { status: "created"; id: string };
type Snapshot = { value?: CheckpointReceipt; note?: string };
type Entry = { snapshot: Snapshot; listeners: Set<() => void> };
const scoped = new Map<string, Entry>();
const unscoped = new WeakMap<object, Map<string, Entry>>();

/** Preserve only an unresolved marker in this tab, never a prompt or session token. */
export function useCheckpointReceipt(client: object, key: string) {
  const storage = composerStorage(client, "checkpoint-branch", key);
  let records: Map<string, Entry>, recordKey: string;
  if (storage.scope) { records = scoped; recordKey = JSON.stringify([storage.scope, key]); }
  else {
    records = unscoped.get(client) || new Map();
    unscoped.set(client, records); recordKey = key;
  }
  let entry = records.get(recordKey);
  if (!entry) {
    const saved = storage.read<{ status?: string }>();
    const invalid = !!saved.error || (!!saved.value && saved.value.status !== "unconfirmed");
    entry = { snapshot: saved.value || invalid ? { value: { status: "unconfirmed" },
      ...(invalid ? { note: "分支状态无法恢复，请先核验，不会自动重发。" } : {}) } : {}, listeners: new Set() };
    records.set(recordKey, entry);
  }
  const current = entry;
  const snapshot = useSyncExternalStore(listener => {
    current.listeners.add(listener); return () => { current.listeners.delete(listener); };
  }, () => current.snapshot);
  function publish(next: Snapshot) {
    current.snapshot = next;
    current.listeners.forEach(listener => listener());
  }
  return {
    ...snapshot,
    scope: storage.scope,
    get: () => current.snapshot.value,
    set(value: CheckpointReceipt) {
      const unresolved = value.status === "pending" || value.status === "unconfirmed";
      const error = storage.save(unresolved ? { status: "unconfirmed" } : undefined);
      if (error && value.status === "pending") {
        publish({ ...current.snapshot, note: "无法保存分支核验状态，本次未建立；请检查浏览器存储。" });
        return false;
      }
      publish({ value, ...(error ? { note: "分支状态未能更新到本标签页，刷新后请重新核验。" }
        : !storage.enabled && unresolved ? { note: "当前连接未提供任务库身份，刷新后请重新核验。" } : {}) });
      return true;
    },
  };
}
