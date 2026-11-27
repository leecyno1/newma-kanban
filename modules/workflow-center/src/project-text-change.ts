import { ChangeSet, Text, type ChangeSpec } from "@codemirror/state";
import type { ProjectDocument } from "./local-session-client";

export type TextFileChange = { path: string; disk: ProjectDocument; before: string; after: string; changes: ChangeSet; count: number; diff: string };

/** One text-edit plan is shared by semantic rename and literal project replace. */
export function textFileChange(path: string, disk: ProjectDocument, before: string, edits: { from: number; to: number; insert: string }[]): TextFileChange {
  const doc = Text.of(before.split("\n")), ordered = [...edits].sort((a, b) => a.from - b.from || a.to - b.to);
  for (const [index, edit] of ordered.entries()) {
    if (edit.to < edit.from || index > 0 && ordered[index - 1]!.to > edit.from) throw new Error("文件修改范围重叠，整批未应用");
  }
  const changes = ChangeSet.of(ordered as ChangeSpec, doc.length), after = changes.apply(doc);
  const hunks: { a: number; b: number; c: number; d: number }[] = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    const hunk = { a: doc.lineAt(fromA).number, b: doc.lineAt(toA).number, c: after.lineAt(fromB).number, d: after.lineAt(toB).number };
    const previous = hunks.at(-1);
    if (previous && hunk.a <= previous.b + 1) { previous.b = hunk.b; previous.d = hunk.d; } else hunks.push(hunk);
  });
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    lines.push(`@@ -${hunk.a},${hunk.b - hunk.a + 1} +${hunk.c},${hunk.d - hunk.c + 1} @@`);
    for (let line = hunk.a; line <= hunk.b; line++) lines.push("-" + doc.line(line).text);
    for (let line = hunk.c; line <= hunk.d; line++) lines.push("+" + after.line(line).text);
  }
  return { path, disk, before, after: after.toString(), changes, count: edits.length, diff: lines.join("\n") };
}
