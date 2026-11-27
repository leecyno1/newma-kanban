const TASK_ID = /^[a-zA-Z0-9-]{8,100}$/;
export type HistoryLocation = { runId: string; anchor: string };

export function parseHistoryLocation(value: unknown): HistoryLocation | undefined {
  if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "anchor,runId") return;
  const { runId, anchor } = value as HistoryLocation;
  if (typeof runId !== "string" || !TASK_ID.test(runId) || typeof anchor !== "string" || !anchor.length || anchor.length > 2048 || /[\x00-\x1f]/.test(anchor)) return;
  return { runId, anchor };
}

export function conversationHistoryLocation(hash: string): HistoryLocation | undefined {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  return parseHistoryLocation({ runId: params.get("run"), anchor: params.get("anchor") });
}

export function conversationTaskId(hash: string): string {
  const value = new URLSearchParams(hash.replace(/^#/, "")).get("task") || "";
  return TASK_ID.test(value) ? value : "";
}

export function taskConversationUrl(taskId: string, href: string): string {
  if (!TASK_ID.test(taskId)) throw new Error("无效任务标识");
  const url = new URL(href);
  url.search = "?workspace=sessions&source=local&view=conversation";
  url.hash = new URLSearchParams({ task: taskId }).toString();
  return url.href;
}
