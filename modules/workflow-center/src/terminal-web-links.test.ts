import { expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { terminalWebLinks, terminalWebReferences, terminalWebUrl } from "./terminal-web-links";

it("recognizes web links without sentence punctuation and preserves balanced URL parentheses", () => {
  const text = '打开（https://example.test/docs?q=1#intro）。 [docs](https://example.test/a_(b)) http://localhost:8080/callback?code=synthetic';
  const links = terminalWebReferences(text);
  expect(links.map(link => link.text)).toEqual([
    "https://example.test/docs?q=1#intro", "https://example.test/a_(b)", "http://localhost:8080/callback?code=synthetic",
  ]);
  expect(links.map(link => text.slice(link.start, link.end))).toEqual(links.map(link => link.text));
});

it("accepts only explicit HTTP(S) targets and never upgrades another scheme or hidden whitespace", () => {
  for (const value of ["javascript:alert(1)", "file:///private/test", "data:text/html,test", "//example.test", "https://u:p@example.test/", "https://example.test/\nnext", "https://"]) {
    expect(terminalWebUrl(value), value).toBeUndefined();
  }
  expect(terminalWebReferences("javascript:https://example.test file:///tmp/test //example.test")).toEqual([]);
  expect(terminalWebUrl("https://示例.测试/资料")).toBe(new URL("https://示例.测试/资料").href);
  expect(terminalWebUrl("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000/");
});

it("maps actual xterm wrapping after CJK, emoji and combining glyphs without joining log lines", async () => {
  const terminal = new Terminal({ cols: 24, rows: 8, allowProposedApi: true });
  try {
    await new Promise<void>(resolve => terminal.write("\x1b[31m中😀e\u0301 https://example.test/long?q=1\x1b[0m\r\nhttps://second.test", resolve));
    const first = terminalWebLinks(terminal, 1), second = terminalWebLinks(terminal, 2);
    expect(first).toEqual(second);
    expect(first).toEqual([{ text: "https://example.test/long?q=1", url: "https://example.test/long?q=1",
      range: { start: { x: 6, y: 1 }, end: { x: 10, y: 2 } } }]);
    expect(terminalWebLinks(terminal, 3)[0]?.text).toBe("https://second.test");
    expect(terminalWebLinks(terminal, 50)).toEqual([]);
  } finally { terminal.dispose(); }
});
