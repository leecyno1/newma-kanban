import type { LocalMessage, LocalMessages } from "./local-session-client";

export type SourceBoundary = { sourceId: string; order: [number, number] };
export type PendingSourceMessage = { requestId: string; text: string; boundary?: SourceBoundary; startedAt?: string; nativeMessageId?: string; nativeSourceId?: string };

function validOrder(order: unknown): order is [number, number] {
  return Array.isArray(order) && order.length === 2 && order.every(value => Number.isSafeInteger(value) && value >= 0);
}

/** Capture only an observed source and its newest visible record, never an unverified cursor. */
export function captureSourceBoundary(history?: LocalMessages): SourceBoundary | undefined {
  if (!history?.sourceId || history.sourceId === "unavailable") return;
  const last = history.messages.at(-1);
  if (!last) return history.nextCursor ? undefined : { sourceId: history.sourceId, order: [-1, -1] };
  return validOrder(last.order) ? { sourceId: history.sourceId, order: [...last.order] } : undefined;
}

function readBackPosition(sourceId?: string, boundary?: SourceBoundary, startedAt?: string) {
  const start = startedAt ? Date.parse(startedAt) : NaN;
  if (boundary && boundary.sourceId !== sourceId || !boundary && !Number.isFinite(start)) return undefined;
  return (message: LocalMessage) => {
    if (boundary) return validOrder(message.order) && (message.order[0] > boundary.order[0]
      || message.order[0] === boundary.order[0] && message.order[1] > boundary.order[1]);
    const timestamp = message.timestamp ? Date.parse(message.timestamp) : NaN;
    return Number.isFinite(start) && Number.isFinite(timestamp) && timestamp > start;
  };
}

/** Without a source boundary or a reliable timestamp, identical old text is not evidence. */
export function sourceContainsReadBack(messages: LocalMessage[], text: string, sourceId?: string,
  boundary?: SourceBoundary, startedAt?: string): boolean {
  const position = text && readBackPosition(sourceId, boundary, startedAt);
  return !!position && messages.some(message => message.role === "user" && message.text === text && position(message));
}

/** Match each source record at most once, including on later snapshots and refresh. */
export function reconcileSourceReadBack(pending: PendingSourceMessage[], messages: LocalMessage[], sourceId?: string, consumed: string[] = []) {
  if (!pending.length) return { remaining: pending, consumed, matched: false };
  const used = new Set(consumed), remaining: PendingSourceMessage[] = [];
  let matched = false;
  for (const item of pending) {
    const native = !!item.nativeMessageId && !!item.nativeSourceId;
    const position = !native && item.text ? readBackPosition(sourceId, item.boundary, item.startedAt) : undefined;
    if (!native && !position) { remaining.push(item); continue; }
    const candidate = messages.find(message => {
      // Most long histories are unrelated to this pending prompt; avoid
      // building identity keys for those records on every live refresh.
      if (message.role !== "user" || message.text !== item.text) return false;
      const keys: string[] = [];
      if (sourceId && message.id) keys.push(JSON.stringify([sourceId, "id", message.id]));
      if (sourceId && validOrder(message.order)) keys.push(JSON.stringify([sourceId, "order", ...message.order]));
      else if (message.timestamp) keys.push(JSON.stringify([sourceId || "", "time", message.timestamp]));
      if (!keys.length || keys.some(key => used.has(key))) return false;
      if (native) {
        if (sourceId !== item.nativeSourceId || message.id !== item.nativeMessageId) return false;
      } else if (!position!(message)) {
        return false;
      }
      keys.forEach(key => used.add(key)); return true;
    });
    if (candidate) matched = true;
    else remaining.push(item);
  }
  return { remaining: matched ? remaining : pending, consumed: [...used], matched };
}
