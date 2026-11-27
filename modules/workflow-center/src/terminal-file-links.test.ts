import { expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { terminalFileLinks, terminalFileReferences, terminalFileUrl } from "./terminal-file-links";

it("keeps local OSC8 locations and percent-encoded filenames distinct from their visible labels", () => {
  for (const value of ["file:///workspace/main.ts#L3C4", "file:///workspace/main.ts:3:4", "file:///workspace/100%25.md", "file:///workspace/literal%2520.md"]) {
    expect(terminalFileUrl(value)).toBe(value);
  }
  expect(terminalFileUrl("FILE://localhost/workspace/中文 文件.md#L2-L4")).toBe(new URL("file:///workspace/中文 文件.md#L2-L4").href);
});

it("does not promote other protocols, remote hosts, relative paths, controls or unsupported fragments", () => {
  for (const value of ["https://example.test/main.ts", "javascript:alert(1)", "vscode://file/workspace/main.ts", "//host/main.ts", "file:relative.ts",
    "file://remote/workspace/main.ts", "file://127.0.0.1/workspace/main.ts", "file:///workspace/main.ts?line=2", "file:///workspace/main.ts#other", "file:///workspace/",
    "file:///workspace/a%ZZ.ts", "file:///workspace/a%00.ts", "file:///workspace/a\n.ts", "file:///%2Fremote/main.ts", "file:///" + "x".repeat(4096)]) {
    expect(terminalFileUrl(value), value).toBeUndefined();
  }
});

it("keeps a real OSC8 file label as text rather than mistaking it for a literal filename", async () => {
  const view = new Terminal({ cols: 32, rows: 4, allowProposedApi: true });
  try {
    const href = "file:///workspace/main.ts#L2C3";
    await new Promise<void>(resolve => view.write(`\x1b]8;;${href}\x1b\\查看源文件\x1b]8;;\x1b\\`, resolve));
    expect(view.buffer.active.getLine(0)?.translateToString(true)).toBe("查看源文件");
    expect(terminalFileLinks(view, 1)).toEqual([]);
    expect(terminalFileUrl(href)).toBe(href);
  } finally { view.dispose(); }
});

it("finds literal paths and locations without promoting URLs or unsafe schemes", () => {
  const text = 'See src/main.ts:12:3, `资料/有 空格.md`:4 and "src/100%.py#L2C3". https://host/a.ts javascript:fake.ts //host/a.ts';
  const links = terminalFileReferences(text);
  expect(links.map(link => link.text)).toEqual(["src/main.ts:12:3", "资料/有 空格.md:4", "src/100%.py#L2C3"]);
  expect(links.map(link => link.reference)).toEqual(links.map(link => encodeURIComponent(link.text)));
  expect(links.map(link => text.slice(link.start, link.end))).toEqual(["src/main.ts:12:3", "`资料/有 空格.md`:4", '"src/100%.py#L2C3"']);
  expect(terminalFileReferences("file:///workspace/a.ts#L3")[0]!.reference).toBe("file:///workspace/a.ts#L3");
});

it("recognizes local PDF and Office outputs without treating a web PDF as a local file", () => {
  const text = '成果 `资料/报告.pdf` "slides.pptx" https://example.test/report.pdf';
  expect(terminalFileReferences(text).map(link => link.text)).toEqual(["资料/报告.pdf", "slides.pptx"]);
});

function terminal(rows: { text: string; wrapped?: boolean }[], cols = 20) {
  const lines = rows.map(row => {
    const cells: { chars: string; width: number }[] = [];
    for (const chars of row.text) {
      const width = /[\u4e00-\u9fff]/u.test(chars) ? 2 : 1;
      cells.push({ chars, width }); if (width === 2) cells.push({ chars: "", width: 0 });
    }
    return { isWrapped: !!row.wrapped, length: cols, getCell: (x: number) => ({
      getChars: () => cells[x]?.chars || "", getWidth: () => cells[x]?.width ?? 1,
    }) };
  });
  return { cols, buffer: { active: { getLine: (y: number) => lines[y] } } } as unknown as Pick<Terminal, "buffer" | "cols">;
}

it("maps CJK cells and wrapped file paths to the same complete link on either row", () => {
  const view = terminal([{ text: "中文 src/very-long.", wrapped: false }, { text: "tsx:12:3", wrapped: true }]);
  const first = terminalFileLinks(view, 1), second = terminalFileLinks(view, 2);
  expect(first).toEqual(second);
  expect(first[0]).toMatchObject({ text: "src/very-long.tsx:12:3", range: { start: { x: 6, y: 1 }, end: { x: 8, y: 2 } } });
});

it("does not join separate log lines or advertise a clipped logical path", () => {
  const view = terminal([{ text: "src/main.ts:2" }, { text: "src/next.py:3" }]);
  expect(terminalFileLinks(view, 1).map(link => link.text)).toEqual(["src/main.ts:2"]);
  expect(terminalFileLinks(view, 2).map(link => link.text)).toEqual(["src/next.py:3"]);
  expect(terminalFileLinks(view, 50)).toEqual([]);
  const long = terminal(Array.from({ length: 18 }, (_, index) => ({ text: "src/very-long.ts", wrapped: index > 0 })));
  expect(terminalFileLinks(long, 1)).toEqual([]); expect(terminalFileLinks(long, 18)).toEqual([]);
});
