import type { RunEvent } from "./local-session-client";

/** Reconstruct only recorded public child reply snapshots; never execute or resume a task. */
export function createChildReplyReplay(itemId: string, maxMessages = 200, maxChars = 200_000) {
  let sequence = 0, taskId = "", size = 0, incomplete = false;
  const messages = new Map<string, { id: string; text: string; truncated: boolean }>();
  return {
    add(event: RunEvent) {
      if (!event.taskId || (taskId && event.taskId !== taskId) || event.sequence !== sequence + 1)
        throw new Error("执行记录不连续，请重试读取");
      taskId = event.taskId; sequence = event.sequence;
      const data = event.data;
      if (data.kind !== "tool" || data.itemId !== itemId || typeof data.childOutput !== "string") return;
      const id = data.childMessageId;
      if (typeof id !== "string" || !id || id.length > 128) { incomplete = true; return; }
      const previous = messages.get(id);
      let text = data.childOutput, truncated = data.childOutputTruncated === true;
      if (text.length > maxChars) {
        let start = text.length - maxChars;
        if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start]!) && /[\uD800-\uDBFF]/.test(text[start - 1]!)) start++;
        text = text.slice(start); truncated = true;
      }
      size += text.length - (previous?.text.length || 0);
      messages.set(id, { id, text, truncated });
      while (messages.size > maxMessages || size > maxChars) {
        const first = messages.keys().next().value as string | undefined;
        if (first === undefined) break;
        size -= messages.get(first)!.text.length; messages.delete(first); incomplete = true;
      }
    },
    result() { return { messages: [...messages.values()], incomplete }; },
  };
}
