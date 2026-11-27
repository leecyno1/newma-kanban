export interface NativeBackgroundSnapshot {
  source: "claude";
  tasks: { taskId: string; runId?: string; name: string; taskType?: string; ambient?: boolean }[];
}

export function nativeBackgroundSnapshot(data: Record<string, unknown>): NativeBackgroundSnapshot | undefined {
  if (data.source !== "claude" || !Array.isArray(data.tasks) || data.tasks.length > 1000) return;
  const tasks: NativeBackgroundSnapshot["tasks"] = [], seen = new Set<string>();
  for (const row of data.tasks) {
    if (!row || typeof row.taskId !== "string" || !row.taskId || row.taskId.length > 512 || seen.has(row.taskId)
      || typeof row.name !== "string" || !row.name.trim()
      || row.runId !== undefined && (typeof row.runId !== "string" || !row.runId || row.runId.length > 512)) return;
    seen.add(row.taskId);
    tasks.push({ taskId: row.taskId, name: row.name.slice(0, 240),
      ...(row.runId ? { runId: row.runId } : {}),
      ...(typeof row.taskType === "string" ? { taskType: row.taskType.slice(0, 80) } : {}),
      ...(row.ambient === true ? { ambient: true } : {}) });
  }
  return { source: "claude", tasks };
}
