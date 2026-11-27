import type { RunEvent } from "./local-session-client";

const childSnapshotFields = new Set(["kind", "itemId", "name", "status", "childMessageId", "childOutput", "childOutputTruncated"]);
function childSnapshot(event: RunEvent) {
  const data = event.data;
  return event.type === "progress" && data.kind === "tool" && data.status === "running"
    && typeof data.itemId === "string" && !!data.itemId && typeof data.name === "string" && !!data.name
    && typeof data.childOutput === "string" && (data.childMessageId === undefined || typeof data.childMessageId === "string" && !!data.childMessageId)
    && (data.childOutputTruncated === undefined || typeof data.childOutputTruncated === "boolean")
    && Object.keys(data).every(key => childSnapshotFields.has(key));
}

/** Merge adjacent deltas or replacement snapshots; controls and item boundaries retain their exact order. */
export function createRunEventBuffer(sequence: number, expectedTaskId?: string) {
  let events: { event: RunEvent; parts?: string[]; length?: number; truncated?: boolean }[] = [], count = 0;
  let taskId = expectedTaskId;
  return {
    get count() { return count; },
    push(event: RunEvent) {
      if (!event.taskId || (taskId && event.taskId !== taskId)) return "gap" as const;
      if (!Number.isSafeInteger(event.sequence) || event.sequence < 1 || event.sequence > sequence + 1) return "gap" as const;
      if (event.sequence <= sequence) return false;
      taskId ||= event.taskId;
      sequence = event.sequence; count++;
      const last = events.at(-1);
      let data = event.data;
      if (event.type === "progress" && data.kind === "tool-output" && typeof data.delta === "string" && data.delta.length > 16000) {
        data = { ...data, delta: data.delta.slice(-16000), outputTruncated: true };
        event = { ...event, data };
      }
      if (last && childSnapshot(event) && childSnapshot(last.event) && last.event.taskId === event.taskId
        && last.event.data.itemId === data.itemId && last.event.data.name === data.name && last.event.data.childMessageId === data.childMessageId) {
        last.event = event;
      } else if (last && event.type === "progress" && last.event.type === event.type && last.event.taskId === event.taskId
        && ["text-delta", "tool-output", "summary-delta"].includes(String(data.kind)) && last.event.data.kind === data.kind
        && (data.kind !== "summary-delta" || last.event.data.summaryIndex === data.summaryIndex)
        && typeof data.itemId === "string" && data.itemId && last.event.data.itemId === data.itemId
        && typeof data.delta === "string" && typeof last.event.data.delta === "string") {
        const parts = last.parts ||= [last.event.data.delta];
        let length = (last.length ?? last.event.data.delta.length) + data.delta.length;
        parts.push(data.delta);
        if (data.kind === "tool-output") {
          last.truncated ||= last.event.data.outputTruncated === true || data.outputTruncated === true || length > 16000;
          while (length > 16000 && parts.length) {
            const excess = length - 16000, first = parts[0]!;
            if (first.length <= excess) { parts.shift(); length -= first.length; }
            else { parts[0] = first.slice(excess); length -= excess; }
          }
        }
        last.length = length;
        last.event = event;
      } else events.push({ event });
      return true;
    },
    take() {
      const pending = events; events = []; count = 0;
      return pending.map(({ event, parts, truncated }) => parts ? { ...event, data: {
        ...event.data, delta: parts.join(""), ...(event.data.kind === "tool-output" ? { outputTruncated: !!truncated } : {}),
      } } : event);
    },
  };
}
