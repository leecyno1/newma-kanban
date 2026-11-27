import { useSyncExternalStore } from "react";
import { connectionRecords } from "./conversation-cache";

type Entry<T> = { value: T | undefined; listeners: Set<() => void> };

/** A late receipt updates any reopened view of the same connection and action. */
export function createReceiptRecords<T>() {
  const connections = connectionRecords<Entry<T>>();
  return function useReceipt(client: object, key: string) {
    const records = connections(client);
    let entry = records.get(key);
    if (!entry) { entry = { value: undefined, listeners: new Set() }; records.set(key, entry); }
    const current = entry;
    const value = useSyncExternalStore(listener => { current.listeners.add(listener); return () => { current.listeners.delete(listener); }; }, () => current.value);
    return {
      value,
      get: () => current.value,
      set(next: T) { current.value = next; current.listeners.forEach(listener => listener()); },
    };
  };
}
