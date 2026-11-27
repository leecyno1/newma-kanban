import { expect, it } from "vitest";
import { mergeProjectContentSearch } from "./project-content-search";

const hit = (path: string) => ({ path, line: 1, column: 1, matchText: "needle", preview: "needle", matchStart: 0, matchEnd: 6 });

it("replaces disk hits even when the same buffer no longer matches", () => {
  const disk = { matches: [hit("z.ts"), hit("removed.ts"), hit("a.ts")], stopped: null };
  const value = mergeProjectContentSearch(disk, [{ path: "removed.ts", text: "no longer present" }, { path: "a.ts", text: "// needle draft" }], "needle", false);
  expect(value.matches.map(match => [match.path, match.source])).toEqual([["a.ts", "draft"], ["z.ts", undefined]]);
  expect(value.matches[0]!.preview).toBe("// needle draft");
  expect(disk.matches.map(match => match.path)).toEqual(["z.ts", "removed.ts", "a.ts"]);
});

it("uses literal matching and UTF-16 positions, preserving the original matched case", () => {
  const drafts = [{ path: "a.ts", text: "🐱 FooXbar1\n// 🐱 测试 Foo.bar[1]\nfoo.bar[1]" }];
  const value = mergeProjectContentSearch(undefined, drafts, "foo.bar[1]", false);
  expect(value.matches.map(match => [match.line, match.column, match.matchText])).toEqual([[2, 10, "Foo.bar[1]"], [3, 1, "foo.bar[1]"]]);
  const hit = value.matches[0]!;
  expect(hit.preview.slice(hit.matchStart, hit.matchEnd)).toBe("Foo.bar[1]");
  expect(mergeProjectContentSearch(undefined, drafts, "foo.bar[1]", true).matches.map(match => match.line)).toEqual([3]);
});

it("keeps previews bounded without changing the full-file column", () => {
  const value = mergeProjectContentSearch(undefined, [{ path: "a.ts", text: "x".repeat(500) + "needle" + "y".repeat(500) }], "needle", true).matches[0]!;
  expect(value.column).toBe(501); expect(value.matchStart).toBe(60); expect(value.preview.length).toBe(186);
});

it("caps the combined list, sorts paths and keeps a partial disk-read warning", () => {
  const drafts = [{ path: "z.ts", text: "needle\n".repeat(120) }, { path: "a.ts", text: "needle\n".repeat(3) }];
  const value = mergeProjectContentSearch({ matches: [hit("middle.ts")], stopped: null }, drafts, "needle", false);
  expect(value.matches).toHaveLength(100); expect(value.stopped).toBe("limit");
  expect(value.matches.slice(0, 4).map(match => match.path)).toEqual(["a.ts", "a.ts", "a.ts", "middle.ts"]);
  expect(mergeProjectContentSearch({ matches: [], stopped: "timeout" }, drafts, "needle", false).stopped).toBe("timeout");
});

it("does not reuse results for an empty or multiline query", () => {
  for (const query of ["", "needle\nnext"])
    expect(mergeProjectContentSearch({ matches: [hit("a.ts")], stopped: "limit" }, [], query, false)).toEqual({ matches: [], stopped: null });
});
