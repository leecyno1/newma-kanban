import { expect, it } from "vitest";
import { parseDiff } from "./diff-model";
import { findDiffMatches } from "./diff-search";

it("finds literal Unicode text with original offsets, without counting split-view duplicates", () => {
  const lines = parseDiff("@@ -1 +1 @@\n-İ😀 a+b [x]\n+İ😀 A+B [x] a+b [x]\n").lines;
  const result = findDiffMatches(lines, "a+b [x]");
  expect(result.matches.map(match => match.line.text.slice(match.start, match.end))).toEqual(["a+b [x]", "A+B [x]", "a+b [x]"]);
  expect(result.matches[0]?.line).toBe(lines[1]); expect(result.hasMore).toBe(false);
  expect(findDiffMatches(lines, "   ").matches).toEqual([]);
});

it("bounds broad query results explicitly without limiting the scanned line position", () => {
  const lines = parseDiff("+" + "x".repeat(1001) + "\n+far_unique\n").lines;
  expect(findDiffMatches(lines, "x").matches).toHaveLength(1000);
  expect(findDiffMatches(lines, "x").hasMore).toBe(true);
  expect(findDiffMatches(lines, "far_unique").matches[0]?.line).toBe(lines[1]);
});
