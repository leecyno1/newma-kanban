import { expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { captureTerminalReading, restoreTerminalReading } from "./terminal-reading";

const logs = Array.from({ length: 30 }, (_, index) => `step ${index}: 中😀e\u0301 execution details for this specific item`);
async function terminal(lines: string[], cols = 24) {
  const value = new Terminal({ cols, rows: 5, scrollback: 3000, allowProposedApi: true });
  await new Promise<void>(resolve => value.write(lines.join("\r\n"), resolve));
  return value;
}

it("restores the same logical output after reopening, new background output and narrower reflow", async () => {
  const original = await terminal(logs), reopened = await terminal([...logs, "new background result"], 16);
  try {
    original.scrollToLine(10);
    const saved = captureTerminalReading(original)!;
    expect(saved).toBeTruthy();
    expect(restoreTerminalReading(reopened, saved)).toBe("restored");
    const current = captureTerminalReading(reopened)!;
    expect(current.text).toBe(saved.text);
    expect(current.offset).toBeLessThanOrEqual(saved.offset);
    expect(saved.offset - current.offset).toBeLessThan(reopened.cols + 2);
    expect(reopened.buffer.active.viewportY).toBeLessThan(reopened.buffer.active.baseY);
  } finally { original.dispose(); reopened.dispose(); }
});

it("does not guess a location when retained output was truncated or repeated content is ambiguous", async () => {
  const original = await terminal(logs), truncated = await terminal(logs.slice(-4));
  const repeated = await terminal(Array.from({ length: 8 }, () => ["before", "same", "after"]).flat(), 40);
  try {
    original.scrollToLine(4);
    const saved = captureTerminalReading(original)!;
    const scroll = vi.spyOn(truncated, "scrollToLine");
    expect(restoreTerminalReading(truncated, saved)).toBe("missing"); expect(scroll).not.toHaveBeenCalled();
    repeated.scrollToLine(4);
    const duplicate = captureTerminalReading(repeated)!;
    repeated.scrollToBottom();
    expect(restoreTerminalReading(repeated, duplicate)).toBe("missing");
    expect(repeated.buffer.active.viewportY).toBe(repeated.buffer.active.baseY);
  } finally { original.dispose(); truncated.dispose(); repeated.dispose(); }
});

it("never restores scrollback into the alternate TUI screen and treats latest as following", async () => {
  const value = await terminal(logs);
  try {
    expect(captureTerminalReading(value)).toBeUndefined();
    value.scrollToLine(5); const saved = captureTerminalReading(value)!;
    await new Promise<void>(resolve => value.write("\x1b[?1049hFULL SCREEN", resolve));
    expect(captureTerminalReading(value)).toBeUndefined();
    expect(restoreTerminalReading(value, saved)).toBe("alternate");
    await new Promise<void>(resolve => value.write("\x1b[?1049l", resolve));
    expect(restoreTerminalReading(value, saved)).toBe("restored");
    value.scrollToBottom(); expect(captureTerminalReading(value)).toBeUndefined();
  } finally { value.dispose(); }
});

it("keeps a retained anchor visible when a taller window can display the whole transcript", async () => {
  const original = await terminal(logs.slice(0, 10), 100);
  const taller = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => taller.write(logs.slice(0, 10).join("\r\n"), resolve));
    original.scrollToLine(4); const saved = captureTerminalReading(original)!;
    expect(restoreTerminalReading(taller, saved)).toBe("restored");
    expect(taller.buffer.active.viewportY).toBe(0);
    expect(taller.buffer.active.getLine(4)?.translateToString(true)).toBe(saved.text);
  } finally { original.dispose(); taller.dispose(); }
});
