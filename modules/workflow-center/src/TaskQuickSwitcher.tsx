import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import type { BoardCard } from "./dsh-board-sessions";
import { TASK_LANES, BOARD_SOURCE_NAMES, duplicateTaskLabels } from "./task-board-model";
import { findSwitchTasks, indexSwitchTasks, recentSwitchTasks } from "./task-switcher";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollWithin } from "./conversation-scroll";
import { prepareConversationCode, useConversationPreload } from "./conversation-preload";
import { useSearchComposition } from "./search-composition";

const cached = new WeakMap<object, { scope: string; tasks: BoardTask[] }>();
const PAGE_SIZE = 20;

/** Navigation only: opening a result never starts, restores or confirms a task. */
export function TaskQuickSwitcher({ client, tasks, currentId = "", select, selectDsh, close }: {
  client: ReturnType<typeof createLocalSessionClient>; tasks?: BoardCard[]; selectDsh?: (nativeId: string) => void; currentId?: string;
  select: (id: string) => void; close: () => void;
}) {
  const ime = useImeKeyboardGuard(currentId);
  const scope = client.draftScope?.();
  const cachedTasks = scope && cached.get(client)?.scope === scope ? cached.get(client)?.tasks : undefined;
  const [query, setQuery] = useState("");
  const [includeOrganized, setIncludeOrganized] = useState(false);
  const [loaded, setLoaded] = useState({ client, scope, tasks: cachedTasks || [] });
  const [loading, setLoading] = useState(!tasks);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const pending = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const openIntent = useRef<{ controller: AbortController; query: string; open: (rows: BoardTask[]) => void } | undefined>(undefined);
  const [waitingToOpen, setWaitingToOpen] = useState(false);
  const [activeId, setActiveId] = useState("");
  const input = useRef<HTMLInputElement>(null), surface = useRef<HTMLElement>(null), list = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null), choosing = useRef(false);
  const listId = useId();
  const source = tasks || (loaded.client === client && loaded.scope === scope ? loaded.tasks : cachedTasks || []);
  const index = useMemo(() => indexSwitchTasks(source), [source]);
  // Freeze visit order while choosing, so another pane cannot move the active option.
  const recent = useMemo(() => recentSwitchTasks(client), [client, scope]);
  const matches = useMemo(() => findSwitchTasks(index, query, currentId, includeOrganized, recent), [index, query, currentId, includeOrganized, recent]);
  const active = Math.max(0, matches.findIndex(row => row.id === activeId));
  const pageStart = Math.floor(active / PAGE_SIZE) * PAGE_SIZE;
  const visible = matches.slice(pageStart, pageStart + PAGE_SIZE);
  const activeTask = matches[active];
  const preload = useConversationPreload(activeTask?.source === "dsh" ? undefined : activeTask, client, true);
  const duplicateLabels = useMemo(() => duplicateTaskLabels(source), [source]);

  useLayoutEffect(() => {
    previousFocus.current = document.activeElement as HTMLElement;
    input.current?.focus({ preventScroll: true });
  }, []);
  function cancelOpen() { openIntent.current = undefined; setWaitingToOpen(false); }
  const search = useSearchComposition(query, value => {
    cancelOpen(); if (value !== query) { setQuery(value); setActiveId(""); }
  }, true);
  useLayoutEffect(() => { setActiveId(""); cancelOpen(); }, [client, scope, currentId]);
  useLayoutEffect(() => {
    // Snapshot ordering can change while the palette is open. Keep the task,
    // not its former row number, selected until the user changes the query.
    const id = matches[active]?.id || "";
    if (id !== activeId) setActiveId(id);
  }, [matches, active, activeId]);
  useEffect(() => {
    cancelOpen();
    if (tasks) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true); setError("");
    const timer = setTimeout(() => {
      if (controller.signal.aborted || client.draftScope?.() !== scope) return;
      controller.abort(); pending.current = undefined; setLoading(false);
      cancelOpen();
      setError("列表读取超时，可继续打开已有记录或手动重试。");
    }, 15000);
    pending.current = { controller, timer };
    void client.board(controller.signal).then(snapshot => {
      if (controller.signal.aborted || client.draftScope?.() !== scope) return;
      if (scope) cached.set(client, { scope, tasks: snapshot.tasks });
      setLoaded({ client, scope, tasks: snapshot.tasks });
      const intent = openIntent.current;
      if (intent?.controller === controller) {
        cancelOpen();
        if (document.activeElement === input.current && input.current?.value === intent.query && !ime.isComposing() && !document.hidden)
          intent.open(snapshot.tasks);
      }
    }).catch(() => {
      if (!controller.signal.aborted && client.draftScope?.() === scope) {
        cancelOpen(); setError("列表暂未更新，可打开已有记录核验；不会启动任务。");
      }
    }).finally(() => {
      clearTimeout(timer);
      if (pending.current?.controller === controller) pending.current = undefined;
      if (!controller.signal.aborted && client.draftScope?.() === scope) setLoading(false);
    });
    return () => {
      clearTimeout(timer); controller.abort();
      if (openIntent.current?.controller === controller) openIntent.current = undefined;
      if (pending.current?.controller === controller) pending.current = undefined;
    };
  }, [client, tasks, scope, attempt]);
  useEffect(() => {
    if (!waitingToOpen) return;
    const hidden = () => { if (document.hidden) cancelOpen(); };
    window.addEventListener("blur", cancelOpen); document.addEventListener("visibilitychange", hidden);
    return () => { window.removeEventListener("blur", cancelOpen); document.removeEventListener("visibilitychange", hidden); };
  }, [waitingToOpen]);
  useLayoutEffect(() => {
    scrollWithin(list.current, list.current?.querySelector<HTMLElement>(`[data-switch-index="${active}"]`));
  }, [active, query, includeOrganized]);
  function dismiss() {
    cancelOpen();
    if (previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    close();
  }
  function cancelRead() {
    cancelOpen();
    if (!pending.current) return;
    clearTimeout(pending.current.timer); pending.current.controller.abort(); pending.current = undefined;
    setLoading(false); setError("已取消列表读取，可继续打开已有记录或手动重试。");
    input.current?.focus({ preventScroll: true });
  }
  function choose(id: string, loadedTask?: BoardCard) {
    cancelOpen();
    if (choosing.current) return;
    if (client.draftScope?.() !== scope) {
      setLoaded({ client, scope: client.draftScope?.(), tasks: [] });
      setError("任务库已切换，正在重新核对列表。");
      return;
    }
    if (id === currentId) { dismiss(); return; }
    preload.cancel();
    const chosen = loadedTask || matches.find(row => row.id === id);
    if (chosen?.source === "dsh") {
      if (!selectDsh) return;
      choosing.current = true; close(); selectDsh(chosen.nativeId); return;
    }
    if (chosen) prepareConversationCode(chosen, client);
    choosing.current = true; close(); select(id);
  }
  function page(step: -1 | 1) {
    cancelOpen();
    const next = matches[Math.max(0, Math.min(matches.length - 1, pageStart + step * PAGE_SIZE))];
    if (next) setActiveId(next.id);
    input.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    event.stopPropagation();
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "PageDown", "PageUp", "Home", "End"].includes(event.key)) cancelOpen();
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain || event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault(); if (!event.repeat) dismiss();
    } else if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const controls = [...surface.current!.querySelectorAll<HTMLElement>('input,button:not([tabindex="-1"])')].filter(node => !(node as HTMLButtonElement).disabled);
      const at = controls.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && at <= 0 || !event.shiftKey && at === controls.length - 1) {
        event.preventDefault(); controls[event.shiftKey ? controls.length - 1 : 0]?.focus({ preventScroll: true });
      }
    } else if (plain && event.target === input.current && matches.length
      && (["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : event.key === "PageDown" ? Math.min(matches.length - 1, active + PAGE_SIZE)
        : event.key === "PageUp" ? Math.max(0, active - PAGE_SIZE)
        : (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
      setActiveId(matches[next]!.id);
    } else if (event.target === input.current && event.key === "Enter") {
      event.preventDefault();
      if (!plain) { cancelOpen(); return; }
      if (event.repeat) return;
      if (matches[active]) choose(matches[active]!.id);
      else if (loading && !error && pending.current && document.activeElement === input.current) {
        // One explicit navigation intent, bound to this read and frozen query.
        // It never starts a task, prewarms a CLI or changes its disposition.
        openIntent.current = { controller: pending.current.controller, query, open: rows => {
          const chosen = findSwitchTasks(indexSwitchTasks(rows), query, currentId, includeOrganized, recent)[0];
          if (chosen) choose(chosen.id, chosen);
        } };
        setWaitingToOpen(true);
      }
    }
  }
  return <div {...ime.bind} className="kb-switcher-shade" onPointerDown={event => { if (event.target === event.currentTarget) dismiss(); }} onKeyDown={keyDown}>
    <section ref={surface} className="kb-switcher" role="dialog" aria-modal="true" aria-label="快速切换任务">
      <header><Search size={15} /><input ref={input} role="combobox" aria-label="搜索并切换任务" aria-expanded="true" aria-controls={listId}
        aria-activedescendant={matches[active] ? `${listId}-${active}` : undefined} autoComplete="off" placeholder="搜索任务、项目、Agent、模型…"
        value={search.value} {...search.bind} onBlur={() => { search.bind.onBlur(); cancelOpen(); }}
        onCompositionStart={event => { cancelOpen(); search.bind.onCompositionStart(event); }} />
        <button aria-label="关闭快速切换" onClick={dismiss}><X size={15} /></button></header>
      <div className="kb-switcher-tools"><span role="status">{loading ? waitingToOpen ? "列表返回后打开首个匹配项…" : "正在核对列表…" : `${matches.length} 项${!query.trim() && recent.length ? " · 最近访问优先" : ""}`}</span>
        {!tasks && loading && <button type="button" aria-label="取消列表读取" onClick={cancelRead}>取消读取</button>}
        <button aria-pressed={includeOrganized} onClick={() => { cancelOpen(); setIncludeOrganized(value => !value); setActiveId(""); }}>含归档／回收站</button></div>
      {error && <div className="kb-switcher-note"><span role="status">{error}</span> <button type="button" onClick={() => {
        cancelOpen(); setAttempt(value => value + 1); input.current?.focus({ preventScroll: true });
      }}>重试读取任务</button></div>}
      <div ref={list} id={listId} role="listbox" aria-label="匹配任务" aria-busy={loading} className="kb-switcher-list">
        {visible.map((row, i) => <button key={row.id} id={`${listId}-${pageStart + i}`} data-switch-index={pageStart + i} role="option" aria-selected={pageStart + i === active} tabIndex={-1}
          aria-posinset={pageStart + i + 1} aria-setsize={matches.length}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(row.id)}>
          <span className={`kb-switcher-status lane-${row.lane}`} aria-hidden="true" />
          <span className="kb-switcher-title"><strong>{row.title}</strong><small>{row.project || "未分组"} · {BOARD_SOURCE_NAMES[row.tool] || row.tool}{row.source !== "dsh" && row.model ? ` · ${row.model}` : ""}{duplicateLabels.has(row.id) ? " · " + duplicateLabels.get(row.id) : ""}</small></span>
          <small className="kb-switcher-state">{row.id === currentId ? "当前 · " : recent.includes(row.id) ? "最近 · " : ""}{row.disposition === "active" ? TASK_LANES.find(lane => lane.id === row.lane)?.title : row.disposition === "archive" ? "已归档" : "回收站"}</small>
        </button>)}
        {!visible.length && <p className="kb-switcher-empty">{loading ? "正在读取任务…" : query.trim() ? "没有匹配的任务" : "暂无任务"}</p>}
      </div>
      {matches.length > PAGE_SIZE && <div className="kb-list-pages">
        <small role="status">{pageStart + 1}–{pageStart + visible.length} / {matches.length}</small>
        <button type="button" aria-label="上一页任务" disabled={pageStart === 0} onClick={() => page(-1)}>上一页</button>
        <button type="button" aria-label="下一页任务" disabled={pageStart + PAGE_SIZE >= matches.length} onClick={() => page(1)}>下一页</button>
      </div>}
      <footer title="未输入搜索时，Home/End 定位首尾；输入搜索时保留文字编辑">↑↓ 选择 · PgUp/PgDn 翻页 · Enter 打开 · Esc 返回 <span>仅切换，不启动或整理任务</span></footer>
    </section>
  </div>;
}
