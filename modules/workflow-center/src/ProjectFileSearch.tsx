import { useEffect, useId, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { ProjectTextMatch } from "./local-session-client";
import { isPlainKey } from "./conversation-keyboard";
import { useSearchComposition } from "./search-composition";

export type FileSearchLoader = (query: string, signal: AbortSignal) => Promise<{ files: string[]; hasMore: boolean; matchMode?: "fuzzy" }>;

/** The editor's existing filename search, with a keyboard-first quick-open path. */
export function ProjectFileSearch({ load, refresh, focusRequest, query, setQuery, choose, dismiss }: {
  load: FileSearchLoader; refresh: number; focusRequest: number;
  query: string; setQuery: (query: string) => void;
  choose: (path: string, location?: ProjectTextMatch) => void; dismiss: () => void;
}) {
  const [active, setActive] = useState(0), [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ load: FileSearchLoader; key: string; files: string[]; more: boolean; matchMode?: "fuzzy"; error?: string }>();
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), composing = useRef(false);
  const cancelSearch = useRef<(() => void) | undefined>(undefined);
  const startSearch = useRef<(() => void) | undefined>(undefined);
  const openIntent = useRef<{ load: FileSearchLoader; key: string; query: string; open: (path: string) => void } | undefined>(undefined);
  const [waitingToOpen, setWaitingToOpen] = useState(false);
  function cancelOpen() { openIntent.current = undefined; setWaitingToOpen(false); }
  const search = useSearchComposition(query, value => {
    cancelOpen();
    if (value !== query) { setQuery(value); setActive(0); }
  }, true);
  const id = useId();
  const position = query.trim().match(/^(.*?):(\d+)(?::(\d+))?$/);
  const term = position ? position[1]!.trim() : query.trim();
  const line = position ? Math.min(10_000_000, Math.max(1, Number(position[2]))) : undefined;
  const column = position ? Math.min(10_000_000, Math.max(1, Number(position[3] || 1))) : undefined;
  const key = JSON.stringify([term, refresh, attempt]);
  const current = result?.load === load && result.key === key ? result : undefined;
  const files = current?.files || [], highlighted = Math.min(active, Math.max(0, files.length - 1));
  useEffect(() => {
    cancelOpen();
    if (!focusRequest) return;
    input.current?.focus({ preventScroll: true }); input.current?.select();
  }, [focusRequest]);
  useEffect(() => {
    cancelOpen();
    const controller = new AbortController();
    let started = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    function stop(error: string) {
      if (controller.signal.aborted) return;
      clearTimeout(timer); clearTimeout(deadline); controller.abort();
      cancelSearch.current = undefined;
      cancelOpen();
      setResult({ load, key, files: [], more: false, error });
    }
    const cancel = () => stop("已取消文件搜索");
    cancelSearch.current = cancel;
    function start() {
      if (started || controller.signal.aborted) return;
      started = true; clearTimeout(timer);
      deadline = setTimeout(() => stop("文件搜索超时，请重试"), 15_000);
      void load(term, controller.signal).then(value => {
        if (!controller.signal.aborted) {
          clearTimeout(deadline); cancelSearch.current = undefined;
          setResult({ load, key, files: value.files, more: value.hasMore, matchMode: value.matchMode });
          const intent = openIntent.current;
          if (intent?.load === load && intent.key === key) {
            cancelOpen();
            if (value.files[0] && document.activeElement === input.current && input.current?.value === intent.query && !composing.current)
              intent.open(value.files[0]);
          }
        }
      }).catch(reason => {
        if (!controller.signal.aborted) {
          clearTimeout(deadline); cancelSearch.current = undefined;
          cancelOpen();
          setResult({ load, key, files: [], more: false, error: reason instanceof Error ? reason.message : "文件列表暂不可读" });
        }
      });
    }
    const timer = setTimeout(start, 160);
    startSearch.current = start;
    return () => {
      clearTimeout(timer); clearTimeout(deadline); controller.abort();
      if (cancelSearch.current === cancel) cancelSearch.current = undefined;
      if (startSearch.current === start) startSearch.current = undefined;
      if (openIntent.current?.load === load && openIntent.current.key === key) openIntent.current = undefined;
    };
  }, [load, term, key]);
  function revealSelection() {
    const container = list.current;
    if (!container || document.activeElement !== input.current && !container.contains(document.activeElement)) return;
    const option = container.querySelector<HTMLElement>(`[data-file-index="${highlighted}"]`);
    if (!option) return;
    // Only move this list: scrollIntoView also scrolls the outer conversation.
    const top = container.getBoundingClientRect().top + container.clientTop;
    const bounds = option.getBoundingClientRect(), bottom = top + container.clientHeight;
    if (bounds.top < top) container.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) container.scrollTop += bounds.bottom - bottom;
  }
  useEffect(revealSelection, [highlighted, current, focusRequest]);
  function openFile(path: string) {
    cancelOpen();
    choose(path, line ? { path, line, column: column || 1, matchText: "", preview: "", matchStart: 0, matchEnd: 0, source: "navigation" } : undefined);
  }
  return <div className="kb-file-search" onKeyDown={event => {
    if (event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) {
      if (event.key === "Enter") event.preventDefault();
      event.stopPropagation(); return;
    }
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain) {
      event.preventDefault(); event.stopPropagation(); cancelOpen(); if (!event.repeat) dismiss(); return;
    }
    if (event.target !== input.current) return;
    // A new navigation gesture replaces an earlier "open when ready" request.
    // Leave text navigation alone when the query is nonempty or keys are modified.
    if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"].includes(event.key)) cancelOpen();
    if (event.key === "Enter") {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat && plain) {
        if (files[highlighted]) openFile(files[highlighted]!);
        else if (!current && document.activeElement === input.current) {
          openIntent.current = { load, key, query, open: openFile };
          setWaitingToOpen(true); startSearch.current?.();
        }
      }
    } else if (plain && (["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault(); event.stopPropagation();
      if (files.length) setActive(event.key === "Home" ? 0 : event.key === "End" ? files.length - 1
        : event.key === "PageDown" ? Math.min(files.length - 1, highlighted + 10)
        : event.key === "PageUp" ? Math.max(0, highlighted - 10)
        : (highlighted + (event.key === "ArrowDown" ? 1 : -1) + files.length) % files.length);
    }
  }}>
    <div className="kb-file-search-controls"><input ref={input} role="combobox" aria-label="查找要打开的文件" aria-expanded="true" aria-controls={id} aria-autocomplete="list"
      aria-activedescendant={files.length ? `${id}-${highlighted}` : undefined} placeholder="文件名或路径，可加 :行号:列号…" value={search.value} maxLength={200}
      onFocus={revealSelection} onBlur={() => { composing.current = false; search.bind.onBlur(); cancelOpen(); }}
      onCompositionStart={event => { composing.current = true; cancelOpen(); search.bind.onCompositionStart(event); }}
      onCompositionEnd={event => { composing.current = false; search.bind.onCompositionEnd(event); }}
      onChange={event => { cancelOpen(); search.bind.onChange(event); }} />
      <button type="button" aria-label="刷新文件列表" title="重新读取当前文件列表，不修改文件" onMouseDown={event => event.preventDefault()}
        onClick={() => { cancelOpen(); setAttempt(value => value + 1); input.current?.focus({ preventScroll: true }); }}><RefreshCw size={12} /></button></div>
    <div ref={list} id={id} className="kb-editor-file-list" role="listbox" aria-label="可打开的工程文件" aria-busy={!current}>
      {files.map((path, index) => <button type="button" role="option" key={path} id={`${id}-${index}`} data-file-index={index}
        title={path} aria-selected={highlighted === index} tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => openFile(path)}>{path}</button>)}
    </div>
    {!current ? <small role="status">{waitingToOpen ? "找到后打开 · Esc 取消… " : "读取文件列表… "}<button type="button" onMouseDown={event => event.preventDefault()}
      onClick={() => { cancelSearch.current?.(); input.current?.focus({ preventScroll: true }); }}>取消文件搜索</button></small>
      : current.error ? <small className="kb-inline-error" role="alert">{current.error} <button type="button" onClick={() => setAttempt(value => value + 1)}>重试文件搜索</button></small>
      : !files.length ? <small role="status">没有匹配的文本/代码文件{current.matchMode === "fuzzy" ? " · 支持路径缩写" : ""}</small>
      : <small title="PgUp/PgDn 每次跳过 10 项；空搜索时 Home/End 到首尾，有搜索时保留文字编辑">↑↓ 选择 · PgUp/PgDn 跳选 · Enter 打开 · Esc 返回{current.matchMode === "fuzzy" ? " · 支持路径缩写" : ""}{current.more ? " · 显示前60项，请细化搜索" : ""}</small>}
  </div>;
}
