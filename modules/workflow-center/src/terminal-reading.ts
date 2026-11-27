import type { Terminal } from "@xterm/xterm";

export type TerminalReadingPosition = { text: string; offset: number; gap: number; before?: string; after?: string };

/** Read a bounded logical line. Character offsets survive reflow; physical
 * row numbers do not. Keep this outside React's per-output render path. */
function logicalLine(terminal: Terminal, row: number) {
  const buffer = terminal.buffer.active;
  if (!buffer.getLine(row)) return;
  let first = row;
  while (first > 0 && row - first < 15 && buffer.getLine(first)?.isWrapped) first--;
  if (buffer.getLine(first)?.isWrapped) return;
  let text = "", last = first;
  const offsets: number[] = [];
  for (; last < first + 16; last++) {
    const line = buffer.getLine(last);
    if (!line) return;
    offsets.push(text.length);
    const wrapped = buffer.getLine(last + 1)?.isWrapped === true;
    const edge = line.getCell(terminal.cols - 1);
    const end = wrapped && edge?.getWidth() === 1 && !edge.getChars() ? terminal.cols - 1 : terminal.cols;
    text += line.translateToString(!wrapped, 0, end);
    if (!wrapped) return { text, offsets, first, last };
  }
}

export function captureTerminalReading(terminal: Terminal): TerminalReadingPosition | undefined {
  const buffer = terminal.buffer.active, top = buffer.viewportY;
  if (buffer.type !== "normal" || top >= buffer.baseY) return;
  // Prefer a nearby non-empty line so blank separators are not the bookmark.
  for (let row = top; row < Math.min(top + 8, buffer.baseY + 1); row++) {
    const line = logicalLine(terminal, row);
    if (!line || !line.text.trim()) continue;
    return { text: line.text, offset: line.offsets[Math.max(0, top - line.first)] || 0, gap: Math.max(0, line.first - top),
      before: logicalLine(terminal, line.first - 1)?.text, after: logicalLine(terminal, line.last + 1)?.text };
  }
}

export function restoreTerminalReading(terminal: Terminal, saved: TerminalReadingPosition): "restored" | "missing" | "alternate" {
  const buffer = terminal.buffer.active;
  if (buffer.type !== "normal") return "alternate";
  let target: number | undefined;
  for (let row = 0; row < buffer.length; row++) {
    const line = logicalLine(terminal, row);
    if (!line) continue;
    row = line.last;
    if (line.text !== saved.text
        || saved.before !== undefined && logicalLine(terminal, line.first - 1)?.text !== saved.before
        || saved.after !== undefined && logicalLine(terminal, line.last + 1)?.text !== saved.after) continue;
    // Repeated log blocks must not silently pick a different occurrence.
    if (target !== undefined) return "missing";
    let offset = line.offsets.length - 1;
    while (offset > 0 && line.offsets[offset]! > saved.offset) offset--;
    target = Math.max(0, line.first + offset - saved.gap);
  }
  if (target === undefined) return "missing";
  terminal.scrollToLine(target);
  return "restored";
}
