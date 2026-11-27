import type { RunEvent } from "./local-session-client";

/** Rebuild only one tool's recorded text; the native tool may not have emitted every byte. */
export function createToolOutputReplay(itemId: string, limit = 200_000) {
  let sequence = 0, taskId = "", text = "", truncated = false;
  function bounded(value: string) {
    if (value.length <= limit) return value;
    truncated = true;
    let start = value.length - limit;
    if (start > 0 && /[\uDC00-\uDFFF]/.test(value[start]!) && /[\uD800-\uDBFF]/.test(value[start - 1]!)) start++;
    return value.slice(start);
  }
  return {
    add(event: RunEvent) {
      if (!event.taskId || (taskId && taskId !== event.taskId) || event.sequence !== sequence + 1)
        throw new Error("执行记录不连续，请重试读取");
      taskId = event.taskId; sequence = event.sequence;
      const data = event.data;
      if (data.itemId !== itemId) return;
      if (data.kind === "tool-output" && typeof data.delta === "string") {
        truncated ||= data.outputTruncated === true;
        text = bounded(text + data.delta);
      } else if (data.kind === "tool" && typeof data.output === "string" && data.output) {
        if (data.outputTruncated === true) {
          if (!text.endsWith(data.output)) { text = bounded(data.output); truncated = true; }
        } else {
          truncated = false; text = bounded(data.output);
        }
      }
    },
    result() { return { text, truncated }; },
  };
}
