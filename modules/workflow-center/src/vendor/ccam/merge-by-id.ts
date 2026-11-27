/**
 * Adapted from Claude-Code-Agent-Monitor, client/src/lib/merge-by-id.ts.
 * Copyright (c) 2026 - Now, Son Nguyen. MIT; see LICENSE.txt.
 * Upstream: 3cb22ae4a4e2ca31145351e1d73e05d0ff41f2dc.
 * Desk change: accept an explicit timestamp accessor for our existing DTO.
 */
export function mergeFreshestById<T extends { id: string }>(
  timestamp: (record: T) => string | null | undefined,
  ...groups: T[][]
): T[] {
  const freshness = (record: T) => {
    const parsed = Date.parse(timestamp(record) || "");
    return Number.isFinite(parsed) ? parsed : 0;
  };
  const merged = new Map<string, T>();
  for (const group of groups) {
    for (const record of group) {
      const existing = merged.get(record.id);
      if (!existing || freshness(record) > freshness(existing)) merged.set(record.id, record);
    }
  }
  return [...merged.values()];
}
