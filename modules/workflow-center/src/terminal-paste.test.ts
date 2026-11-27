import { expect, it } from "vitest";
import { MAX_TERMINAL_INPUT_BYTES, terminalPasteBytes, terminalPasteNeedsPreview } from "./terminal-paste";

it("counts UTF-8 and xterm's normalized line endings including optional paste markers", () => {
  expect(terminalPasteBytes("牛马😀\r\nline\nend\r", false)).toBe(20);
  expect(terminalPasteBytes("牛马😀\r\nline\nend\r", true)).toBe(32);
  expect(terminalPasteBytes("\r\n".repeat(20000), true)).toBe(20012);
});

it("previews controls and oversized wire input without modifying or truncating it", () => {
  expect(terminalPasteNeedsPreview("simple 中文", true)).toBe(false);
  for (const text of ["two\nlines", "command\r", "escape\x1b", "delete\x7f"]) expect(terminalPasteNeedsPreview(text, false)).toBe(true);
  expect(terminalPasteNeedsPreview("x".repeat(MAX_TERMINAL_INPUT_BYTES - 12), true)).toBe(false);
  expect(terminalPasteNeedsPreview("x".repeat(MAX_TERMINAL_INPUT_BYTES - 11), true)).toBe(true);
  expect(terminalPasteNeedsPreview("x".repeat(MAX_TERMINAL_INPUT_BYTES), false)).toBe(false);
});
