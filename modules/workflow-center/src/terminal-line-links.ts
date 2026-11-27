import type { IBufferRange, Terminal } from "@xterm/xterm";

type TextLink = { text: string; start: number; end: number };

/** Resolve links in the hovered logical line, never scan the full scrollback.
 * Map UTF-16 offsets back to cells for wide glyphs, emoji and wrapped lines. */
export function terminalLineLinks<T extends TextLink>(terminal: Pick<Terminal, "buffer" | "cols">, lineNumber: number, find: (text: string) => T[]) {
  const buffer = terminal.buffer.active, row = lineNumber - 1;
  if (!buffer.getLine(row)) return [];
  let start = row;
  while (start > 0 && row - start < 15 && buffer.getLine(start)?.isWrapped) start--;
  if (buffer.getLine(start)?.isWrapped) return [];
  let end = start + 1;
  while (end < start + 16 && buffer.getLine(end)?.isWrapped) end++;
  if (buffer.getLine(end)?.isWrapped) return [];
  let text = "";
  const cells: { start: { x: number; y: number }; end: { x: number; y: number } }[] = [];
  for (let y = start; y < end; y++) {
    const line = buffer.getLine(y);
    if (!line || y > start && !line.isWrapped) break;
    const nextWrapped = buffer.getLine(y + 1)?.isWrapped;
    for (let x = 0; x < Math.min(line.length, terminal.cols); x++) {
      const cell = line.getCell(x), width = cell?.getWidth() || 0;
      if (!cell || !width) continue;
      const chars = cell.getChars();
      // xterm may pad the last column before wrapping a wide glyph.
      if (!chars && nextWrapped && x === terminal.cols - 1) continue;
      const value = chars || " "; text += value;
      for (let i = 0; i < value.length; i++) cells.push({ start: { x: x + 1, y: y + 1 }, end: { x: x + width, y: y + 1 } });
    }
  }
  return find(text).flatMap(({ start: offset, end: limit, ...link }) => {
    const first = cells[offset], last = cells[limit - 1];
    if (!first || !last || first.start.y > lineNumber || last.end.y < lineNumber) return [];
    const range: IBufferRange = { start: first.start, end: last.end };
    return [{ ...link, range }];
  });
}
