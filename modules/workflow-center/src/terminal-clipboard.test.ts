import { expect, it } from "vitest";
import { decodeTerminalClipboard } from "./terminal-clipboard";

const encoded = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
it("reads UTF-8 OSC 52 copy payloads for the system clipboard only", () => {
  for (const selector of ["", "c"]) expect(decodeTerminalClipboard(`${selector};${encoded("中文\ncopy 😀")}`)).toBe("中文\ncopy 😀");
  expect(decodeTerminalClipboard("p;" + encoded("selection"))).toBeUndefined();
});
it("does not interpret clipboard read requests, empty/invalid data or non-UTF-8 bytes as copy", () => {
  for (const value of ["c;?", "c;", "c;***", "c;/w==", "c", "cp;YWJj"]) expect(decodeTerminalClipboard(value)).toBeUndefined();
});
it("bounds decoded clipboard writes to 32KiB without truncating the selected text", () => {
  expect(decodeTerminalClipboard("c;" + encoded("x".repeat(32768)))).toHaveLength(32768);
  expect(decodeTerminalClipboard("c;" + encoded("x".repeat(32769)))).toBeUndefined();
});
