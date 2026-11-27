import { expect, it } from "vitest";
import { diffRows, parseDiff } from "./diff-model";

const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -2,3 +2,4 @@ function\n same\n-old\n+new\n+++ code\n end\n@@ -10 +11 @@\n-before\n+after\n\\ No newline at end of file\n";
it("numbers hunk content, not file headers, including added code that starts with ++", () => {
  const result = parseDiff(patch);
  expect([result.additions, result.deletions]).toEqual([3, 2]);
  expect(result.lines.find(line => line.text === "++ code")).toEqual({ kind: "add", text: "++ code", newLine: 4 });
  expect(result.lines.find(line => line.text === "end")).toEqual({ kind: "context", text: "end", oldLine: 4, newLine: 5 });
  expect(result.lines.find(line => line.text === "before")?.oldLine).toBe(10);
  expect(result.lines.find(line => line.text === "after")?.newLine).toBe(11);
  expect(result.lines.find(line => line.text.startsWith("\\ No newline"))?.kind).toBe("meta");
});
it("pairs replacements for split view, retaining unmatched additions and context line numbers", () => {
  const rows = diffRows(parseDiff(patch).lines, true);
  expect(rows.find(row => row.left?.text === "old")?.right?.text).toBe("new");
  expect(rows.find(row => row.right?.text === "++ code")?.left).toBeUndefined();
  expect(rows.find(row => row.right?.text === "end")?.left?.oldLine).toBe(4);
});
it("handles new/deleted files, multi-file line resets and empty patches", () => {
  const result = parseDiff("@@ -0,0 +1,2 @@\n+one\n+two\ndiff --git a/b b/b\n@@ -1,2 +0,0 @@\n-one\n-two\n");
  expect([result.additions, result.deletions]).toEqual([2, 2]);
  expect(result.lines.find(line => line.kind === "delete")?.oldLine).toBe(1);
  expect(parseDiff("").lines).toEqual([]);
});
it("never invents line numbers for native fragments or combined conflict patches", () => {
  const fragment = parseDiff("+FRAGMENT\n-OLD\n");
  expect(fragment.numbered).toBe(false); expect(fragment.lines[0]?.newLine).toBeUndefined();
  expect([fragment.additions, fragment.deletions]).toEqual([1, 1]);
  const combined = parseDiff("diff --cc file\n@@@ -1 -1 +1 @@@\n--old\n++new\n");
  expect(combined.unsupported).toBe(true); expect(combined.numbered).toBe(false);
  expect([combined.additions, combined.deletions]).toEqual([0, 0]);
});

it("numbers a page continued inside a verified hunk and still respects the next hunk", () => {
  const result = parseDiff("-old\n+new\n context\n@@ -200 +300 @@\n-before\n+after\n", { oldLine: 91, newLine: 105, oldRemaining: 2, newRemaining: 2 });
  expect(result.lines.find(line => line.text === "old")?.oldLine).toBe(91);
  expect(result.lines.find(line => line.text === "new")?.newLine).toBe(105);
  expect(result.lines.find(line => line.text === "context")).toMatchObject({ oldLine: 92, newLine: 106 });
  expect(result.lines.find(line => line.text === "after")?.newLine).toBe(300);
});
it("ignores malformed or unsafe continuation counters", () => {
  for (const initial of [
    { oldLine: -1, newLine: 3, oldRemaining: 1, newRemaining: 1 },
    { oldLine: Number.MAX_SAFE_INTEGER, newLine: 3, oldRemaining: 1, newRemaining: 1 },
    { oldLine: 0, newLine: 3, oldRemaining: 1, newRemaining: 1 },
  ]) expect(parseDiff("-old\n+new\n", initial).numbered).toBe(false);
});
