import { expect, it, vi } from "vitest";
import { Terminal } from "@xterm/xterm";
import { SearchAddon, type ISearchOptions, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { refreshTerminalSearch } from "./TerminalSearch";

const options: ISearchOptions = { regex: false, decorations: {
  matchOverviewRuler: "#a87432", activeMatchColorOverviewRuler: "#a87432", matchBackground: "#f1e3c6",
} };

function bufferSearch() {
  const terminal = new Terminal({ allowProposedApi: true, cols: 12, rows: 6, scrollback: 3000 });
  // Real ANSI/Unicode buffer and official search engine. Only DOM selection
  // and scrolling are omitted; this is not a browser rendering acceptance.
  vi.spyOn(terminal, "select").mockImplementation(() => {});
  vi.spyOn(terminal, "scrollLines").mockImplementation(() => {});
  const search = new SearchAddon({ highlightLimit: 1000 }); terminal.loadAddon(search);
  let result: ISearchResultChangeEvent = { resultIndex: -1, resultCount: 0 };
  search.onDidChangeResults(value => { result = value; });
  return { terminal, search, result: () => result,
    write: (text: string) => new Promise<void>(resolve => terminal.write(text, resolve)) };
}

it("searches real ANSI output, wrapped text and Chinese as literal text with case options", async () => {
  const { terminal, search, result, write } = bufferSearch();
  try {
    await write("prefix \x1b[31mError\x1b[0m\r\n错误: error\r\nliteral error.*\r\n");
    expect(search.findNext("error", options)).toBe(true); expect(result().resultCount).toBe(3);
    expect(refreshTerminalSearch(search, "error", { ...options, caseSensitive: true })).toBe(true); expect(result().resultCount).toBe(2);
    expect(search.findNext("error.*", options)).toBe(true); expect(result().resultCount).toBe(1);
    expect(search.findPrevious("错误", options)).toBe(true); expect(result().resultCount).toBe(1);
    expect(search.findNext("missing", options)).toBe(false); expect(result().resultCount).toBe(0);
  } finally { terminal.dispose(); }
});

it("caps decorations for common matches and can dispose search independently of the shell display", async () => {
  const { terminal, search, result, write } = bufferSearch();
  try {
    await write("match\r\n".repeat(1002));
    expect(search.findNext("match", options)).toBe(true);
    expect(result().resultCount).toBe(1000);
    search.dispose();
    await write("still available\r\n");
    expect(terminal.buffer.active.length).toBeGreaterThan(1002);
  } finally { terminal.dispose(); }
});

it("recounts real whole-word matches independently of literal substring and case options", async () => {
  const { terminal, search, result, write } = bufferSearch();
  try {
    await write("error errors [error]\r\n\x1b[31mError\x1b[0m terror\r\n错误\r\n");
    expect(refreshTerminalSearch(search, "error", options)).toBe(true); expect(result().resultCount).toBe(5);
    expect(refreshTerminalSearch(search, "error", { ...options, wholeWord: true })).toBe(true); expect(result().resultCount).toBe(3);
    expect(refreshTerminalSearch(search, "error", { ...options, wholeWord: true, caseSensitive: true })).toBe(true); expect(result().resultCount).toBe(2);
    expect(refreshTerminalSearch(search, "error", options)).toBe(true); expect(result().resultCount).toBe(5);
  } finally { terminal.dispose(); }
});

function trackSelection(terminal: Terminal) {
  let range: ReturnType<Terminal["getSelectionPosition"]>;
  vi.spyOn(terminal, "getSelectionPosition").mockImplementation(() => range);
  vi.spyOn(terminal, "clearSelection").mockImplementation(() => { range = undefined; });
  vi.mocked(terminal.select).mockImplementation((column, row, length) => {
    range = { start: { x: column, y: row }, end: { x: (column + length) % terminal.cols, y: row + Math.floor((column + length) / terminal.cols) } };
  });
  vi.mocked(terminal.scrollLines).mockImplementation(delta => terminal.scrollToLine(terminal.buffer.active.viewportY + delta));
}

it("reindexes real output on return without replacing a multiline selection or changing its viewport", async () => {
  const { terminal, search, result, write } = bufferSearch();
  try {
    trackSelection(terminal);
    await write("match\r\n".repeat(20));
    terminal.scrollToLine(0); terminal.select(1, 5, 14);
    const selection = terminal.getSelectionPosition(), viewport = terminal.buffer.active.viewportY;
    expect(refreshTerminalSearch(search, "match", options, terminal)).toBe(true);
    expect(result().resultCount).toBe(20);
    expect(terminal.getSelectionPosition()).toEqual(selection);
    expect(terminal.buffer.active.viewportY).toBe(viewport);
    expect(terminal.select).toHaveBeenLastCalledWith(1, 5, 14);
  } finally { terminal.dispose(); }
});

it("removes real hidden search listeners and counts new background output on return without inventing a selection", async () => {
  const { terminal, search, write } = bufferSearch();
  try {
    trackSelection(terminal);
    await write("match\r\nmatch\r\n");
    const changed = vi.fn(); search.onDidChangeResults(changed);
    search.findNext("match", options);
    search.dispose();
    const calls = changed.mock.calls.length;
    terminal.clearSelection(); terminal.scrollToLine(0);
    await write("match\r\n");
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(changed).toHaveBeenCalledTimes(calls);
    const resumed = new SearchAddon({ highlightLimit: 1000 }); terminal.loadAddon(resumed);
    let count = 0; resumed.onDidChangeResults(value => { count = value.resultCount; });
    expect(refreshTerminalSearch(resumed, "match", options, terminal)).toBe(true);
    expect(count).toBe(3); expect(terminal.getSelectionPosition()).toBeUndefined();
    expect(terminal.buffer.active.viewportY).toBe(0);
  } finally { terminal.dispose(); }
});
