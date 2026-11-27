import type { Text } from "@codemirror/state";

/** LSP positions use UTF-16 offsets, as does the editor document. */
export function codeOffset(doc: Text, position: { line: number; character: number }) {
  if (position.line < 0 || position.line >= doc.lines) throw new Error("代码位置已变化，请重新查询");
  const line = doc.line(position.line + 1);
  if (position.character < 0 || position.character > line.length) throw new Error("代码位置已变化，请重新查询");
  return line.from + position.character;
}
