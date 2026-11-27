import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { SearchAddon, type ISearchOptions, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { terminalNavigationKey } from "./terminal-keys";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

export function refreshTerminalSearch(search: SearchAddon, query: string, options: ISearchOptions, preserveView?: Terminal) {
  // addon-search 0.16 caches highlights by text; option/theme changes also
  // need invalidation, otherwise the count can describe the previous search.
  const selection = preserveView?.getSelectionPosition(), viewport = preserveView?.buffer.active.viewportY;
  search.clearDecorations();
  const found = search.findNext(query, { ...options, incremental: true });
  if (preserveView) {
    if (selection) preserveView.select(selection.start.x, selection.start.y,
      (selection.end.y - selection.start.y) * preserveView.cols + selection.end.x - selection.start.x);
    else preserveView.clearSelection();
    if (viewport !== undefined && viewport !== preserveView.buffer.active.viewportY) preserveView.scrollToLine(viewport);
  }
  return found;
}

export type TerminalSearchRequest = { selection?: string; origin: Element | null };

export function TerminalSearch({ terminal, open, close, active = true, request }: {
  terminal?: Terminal; open: boolean; close: () => void; active?: boolean; request?: TerminalSearchRequest;
}) {
  const addon = useRef<SearchAddon>(undefined), input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  useConversationLayerDismiss(root, open && active, () => { close(); return true; });
  const [query, setQuery] = useState(""), [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const selectQuery = useRef<string>(undefined);
  const [result, setResult] = useState<ISearchResultChangeEvent>({ resultIndex: -1, resultCount: 0 });
  const openRef = useRef(open); openRef.current = open;
  const resumeView = useRef(false);
  const ime = useImeKeyboardGuard();
  useEffect(() => {
    if (!open || !terminal) { resumeView.current = false; return; }
    if (!active) { resumeView.current = true; return; }
    const search = new SearchAddon({ highlightLimit: 1000 });
    terminal.loadAddon(search); addon.current = search;
    let stopped = false;
    const changed = search.onDidChangeResults(value => { if (!stopped) setResult(old => old.resultCount === value.resultCount && old.resultIndex === value.resultIndex ? old : value); });
    return () => { stopped = true; changed.dispose(); search.dispose(); if (!openRef.current) terminal.clearSelection(); addon.current = undefined; };
  }, [terminal, open, active]);
  function find(previous = false, incremental = false) {
    if (!active || !addon.current) return;
    const preserveView = resumeView.current ? terminal : undefined; resumeView.current = false;
    if (!query) { addon.current.clearDecorations(); if (!preserveView) terminal?.clearSelection(); setResult({ resultIndex: -1, resultCount: 0 }); return; }
    const style = getComputedStyle(input.current!);
    const accent = style.getPropertyValue("--vibe-accent").trim();
    const surface = style.getPropertyValue("--vibe-accent-surface").trim();
    const options: ISearchOptions = { regex: false, caseSensitive, wholeWord, incremental, decorations: {
      matchOverviewRuler: accent, activeMatchColorOverviewRuler: accent,
      matchBorder: accent, activeMatchBorder: accent,
      matchBackground: /^#[0-9a-f]{6}$/i.test(surface) ? surface : undefined,
    } };
    if (incremental) refreshTerminalSearch(addon.current, query, options, preserveView);
    else if (previous) addon.current.findPrevious(query, options);
    else addon.current.findNext(query, options);
  }
  useEffect(() => {
    if (!open || !terminal || !active) return;
    const refresh = () => find(false, true);
    refresh(); window.addEventListener("newma:themechange", refresh);
    return () => window.removeEventListener("newma:themechange", refresh);
  }, [terminal, open, query, caseSensitive, wholeWord, active]);
  // Only an explicit opening request owns focus, not a cached pane returning.
  useLayoutEffect(() => {
    if (!open || !active || request && document.activeElement !== request.origin) return;
    if (request?.selection !== undefined) { selectQuery.current = request.selection; setQuery(request.selection); }
    input.current?.focus({ preventScroll: true }); input.current?.select();
  }, [open, request]);
  useLayoutEffect(() => {
    if (selectQuery.current !== query) return;
    selectQuery.current = undefined;
    if (document.activeElement === input.current) input.current?.select();
  }, [query]);
  if (!open) return null;
  return <div {...ime.bind} ref={root} className="kb-terminal-search" role="search" aria-label="终端输出搜索" onKeyDown={event => {
    // Window/input navigation is owned by the surrounding live conversation.
    if (!event.defaultPrevented && !ime.isComposingKey(event) && terminalNavigationKey(event, true, true, true)) return;
    event.stopPropagation();
    if (!active || event.defaultPrevented || ime.isComposingKey(event) || event.altKey || event.ctrlKey && event.metaKey) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g") {
      event.preventDefault(); if (!event.repeat) find(event.shiftKey); return;
    }
    if (event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape" && !event.shiftKey) { event.preventDefault(); close(); }
    else if (event.key === "Enter" && event.target === input.current || event.key === "F3") { event.preventDefault(); find(event.shiftKey); }
  }}>
    <input ref={input} aria-label="搜索终端输出" placeholder="搜索保留的终端输出" value={query} maxLength={512} disabled={!active}
      onChange={event => setQuery(event.target.value)} />
    <small aria-label="终端搜索匹配数" role="status">{!query ? "保留输出" : result.resultCount
      ? `${result.resultIndex < 0 ? "—" : result.resultIndex + 1} / ${result.resultCount >= 1000 ? "≥1000" : result.resultCount}` : "无匹配"}</small>
    <button type="button" aria-label="区分大小写" aria-pressed={caseSensitive} title="区分大小写" disabled={!active} onClick={() => setCaseSensitive(value => !value)}>Aa</button>
    <button type="button" aria-label="全词匹配" aria-pressed={wholeWord} title="全词匹配" disabled={!active} onClick={() => setWholeWord(value => !value)}>ab</button>
    <button type="button" aria-label="上一处终端匹配" title="上一处 · Shift+Enter / Shift+F3；搜索框内 ⌘/Ctrl+Shift+G" disabled={!active || !query || !result.resultCount} onClick={() => find(true)}>↑</button>
    <button type="button" aria-label="下一处终端匹配" title="下一处 · Enter / F3；搜索框内 ⌘/Ctrl+G" disabled={!active || !query || !result.resultCount} onClick={() => find()}>↓</button>
    <button type="button" aria-label="关闭终端搜索" title="关闭搜索 · Esc" disabled={!active} onClick={close}>×</button>
  </div>;
}
