// Read-only SSE over fetch, so the local connection token stays in a header.
export async function readBoardEvents(response: Response, receive: (event: string, data: string) => void | boolean, signal: AbortSignal, onActivity?: () => void) {
  if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
    throw new Error("状态连接暂不可用");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const newline = /[\r\n]/g;
  let processedLines = 0;
  let buffer = "", scan = 0, event = "message", data: string[] = [];
  async function feed(chunk: string, final = false) {
    buffer += chunk;
    while (!signal.aborted && scan < buffer.length) {
      // Keep the budget across queued network chunks; microtasks alone do not
      // let input, paint or a card-switch cancellation interrupt a replay.
      if (processedLines >= 512) {
        await new Promise<void>(resolve => {
          const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
          const timer = setTimeout(finish, 0);
          signal.addEventListener("abort", finish, { once: true });
        });
        processedLines = 0;
        if (signal.aborted) return false;
      }
      // Searching LF and CR separately rescans the entire remainder when one
      // delimiter is absent (the usual LF-only stream).
      newline.lastIndex = scan;
      const end = newline.exec(buffer)?.index ?? -1;
      if (end < 0) { scan = buffer.length; break; }
      if (buffer[end] === "\r" && end + 1 === buffer.length && !final) { scan = end; break; }
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + (buffer[end] === "\r" && buffer[end + 1] === "\n" ? 2 : 1));
      scan = 0;
      processedLines++;
      if (!line) {
        const currentEvent = event || "message", payload = data.join("\n"), hasData = data.length > 0;
        event = "message"; data = [];
        if (hasData && !signal.aborted && receive(currentEvent, payload) === false) return false;
      } else if (!line.startsWith(":")) {
        const separator = line.indexOf(":"), field = separator < 0 ? line : line.slice(0, separator);
        let value = separator < 0 ? "" : line.slice(separator + 1);
        if (value.startsWith(" ")) value = value.slice(1);
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    }
    return true;
  }
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) { if (!await feed(decoder.decode(), true)) return; break; }
      if (value.length && !signal.aborted) onActivity?.();
      if (!await feed(decoder.decode(value, { stream: true }))) return;
    }
    if (!signal.aborted) throw new Error("状态连接已断开");
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
