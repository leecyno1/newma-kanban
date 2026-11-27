import { expect, it } from "vitest";
import { appendTerminalQuote } from "./terminal-quote";

it("preserves the draft and exact selection as terminal output, including Markdown fences", () => {
  const quote = { text: "  TypeError\n```not a file```\n", cwd: '/project/"one"', label: "终端 2" };
  const result = appendTerminalQuote("原草稿\n", quote);
  expect(result).toEqual({ text: '原草稿\n\n\n终端输出摘录 · "终端 2" · 工作目录 "/project/\\"one\\""\n````\n  TypeError\n```not a file```\n\n````\n\n' });
});

it("rejects an empty selection and overflow without truncating or replacing the draft", () => {
  const quote = { text: " \n ", cwd: "/project", label: "终端 1" };
  expect(appendTerminalQuote("原草稿", quote)).toHaveProperty("error");
  expect(appendTerminalQuote("x".repeat(15999), { ...quote, text: "error" })).toHaveProperty("error");
  expect(appendTerminalQuote("x".repeat(15950), { ...quote, text: "x".repeat(40) })).toHaveProperty("error");
});
