import { EditorSelection, EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { appendCodeQuote, selectedCode } from "./code-quote";

describe("selected code references", () => {
  it("preserves exact selected text and excludes the following empty line", () => {
    const state = EditorState.create({ doc: "first\n second\nthird", selection: { anchor: 14, head: 6 } });
    expect(selectedCode(state, "src/a.ts", true)).toEqual({ path: "src/a.ts", unsaved: true,
      excerpts: [{ text: " second\n", startLine: 2, endLine: 2 }] });
    expect(selectedCode(EditorState.create({ doc: "text" }), "a", false)).toBeUndefined();
  });
  it("includes all nonempty selections, not the intervening code", () => {
    const state = EditorState.create({ doc: "one\nPRIVATE\nthree", extensions: [EditorState.allowMultipleSelections.of(true)],
      selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.cursor(5), EditorSelection.range(12, 17)]) });
    const quote = selectedCode(state, "a.ts", false)!;
    expect(quote.excerpts.map(item => item.text)).toEqual(["one", "three"]);
    expect(JSON.stringify(quote)).not.toContain("PRIVATE");
  });
  it("appends without losing the draft, and encloses embedded Markdown fences literally", () => {
    const result = appendCodeQuote("继续检查", { path: "a.md", unsaved: true,
      excerpts: [{ text: "```js\nx\n```", startLine: 2, endLine: 4 }] }, "历史工程");
    expect(result).toHaveProperty("text");
    if (!("text" in result)) return;
    expect(result.text).toContain("继续检查\n\n代码引用");
    expect(result.text).toContain('工程 "历史工程" · 未保存的编辑器快照');
    expect(result.text).toContain('文件 "a.md" · 第 2–4 行\n````\n```js\nx\n```\n````');
  });
  it("refuses oversized combined drafts without truncation", () => {
    expect(appendCodeQuote("x".repeat(15990), { path: "a", unsaved: false,
      excerpts: [{ text: "abc", startLine: 1, endLine: 1 }] }, "p")).toHaveProperty("error");
  });
  it("adds a diagnostic snapshot with its exact location and literal message", () => {
    const result = appendCodeQuote("保留需求", { path: "src/报表.ts", unsaved: true,
      diagnostic: { severity: 1, message: "类型不兼容\n```\n原始诊断", source: "ts", code: 2322, line: 8, column: 4 },
      excerpts: [{ text: "const value: number = 'x';", startLine: 7, endLine: 9 }] }, "历史工程");
    expect(result).toHaveProperty("text");
    if (!("text" in result)) return;
    expect(result.text).toContain("保留需求\n\n代码引用");
    expect(result.text).toContain('工程 "历史工程" · 未保存的编辑器快照');
    expect(result.text).toContain("诊断快照 · 错误 · ts 2322 · 第 8 行，第 4 列");
    expect(result.text).toContain("````\n类型不兼容\n```\n原始诊断\n````");
    expect(result.text).toContain("仅已打开文件的异步诊断，不是构建结果");
    expect(result.text).toContain('文件 "src/报表.ts" · 第 7–9 行');
  });
  it("counts the entire diagnostic when refusing a too-large draft", () => {
    expect(appendCodeQuote("保留", { path: "a.ts", unsaved: false,
      diagnostic: { severity: 2, message: "x".repeat(16000), line: 1, column: 1 },
      excerpts: [{ text: "abc", startLine: 1, endLine: 1 }] }, "p")).toHaveProperty("error");
  });
});
