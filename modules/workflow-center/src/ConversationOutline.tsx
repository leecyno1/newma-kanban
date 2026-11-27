import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollWithin } from "./conversation-scroll";
import type { BoardRun } from "./local-session-client";

type Entry = { element: HTMLElement; text: string; number: number; anchor?: string; messageIndex?: number; messageKey?: string; reveal?: () => void };
type Cursor = { entry: Entry; top: number; target?: HTMLElement; interrupted?: boolean };
type Snapshot = { owner: object; scope?: string; entries: Entry[]; origin: Element | null };
const PAGE_SIZE = 60;
const runs = new WeakMap<HTMLElement, BoardRun>();
const prompts = new WeakMap<HTMLElement, string>();
type GroupPrompt = { text: string; index: number; messageKey?: string };
const groups = new WeakMap<HTMLElement, { prompts: GroupPrompt[]; reveal: () => void }>();

/** A windowed group keeps its full prompt index without mounting its articles. */
export function useOutlineGroup(element: RefObject<HTMLElement | null>, entries: GroupPrompt[], reveal: () => void) {
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    groups.set(node, { prompts: entries, reveal });
    return () => { groups.delete(node); };
  }, [element, entries, reveal]);
}

/** Keep source text available while a long-history message is only a height anchor. */
export function useOutlinePrompt(element: RefObject<HTMLElement | null>, text: string | undefined) {
  useLayoutEffect(() => {
    const node = element.current;
    if (!node || text === undefined) return;
    prompts.set(node, text);
    return () => { prompts.delete(node); };
  }, [element, text]);
}

/** Folded runs expose their already-loaded requests without mounting stream renderers. */
export function useOutlineRun(run: BoardRun) {
  const element = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const node = element.current;
    if (!node) return;
    runs.set(node, run);
    return () => { runs.delete(node); };
  }, [run]);
  return element;
}

/** Read only on explicit open/refresh, never on streaming text mutations. */
function entriesIn(box: HTMLElement | null): Entry[] {
  const entries: Entry[] = [];
  const add = (element: HTMLElement, text: string, anchor?: string, messageIndex?: number, reveal?: () => void) => entries.push({ element, text: text.trim() || "附件提问", anchor, messageIndex, reveal, number: entries.length + 1 });
  for (const element of box?.querySelectorAll<HTMLElement>("[data-kb-outline-run], [data-kb-outline-group], [data-kb-user-prompt]") || []) {
    const group = groups.get(element);
    if (group) {
      for (const prompt of group.prompts) {
        add(element, prompt.text, "message:" + (prompt.messageKey ?? prompt.index), prompt.index, group.reveal);
        entries[entries.length - 1]!.messageKey = prompt.messageKey;
      }
      continue;
    }
    const run = runs.get(element);
    if (run) {
      if (run.request.operation) continue;
      add(element, run.request.text || [run.title, run.description].filter(Boolean).join("\n\n"), "request");
      for (const input of Object.values(run.inputs || {})) add(element, input.text, "input:" + input.requestId);
    } else if (!element.closest("[data-kb-outline-run], [data-kb-outline-group]")) add(element, prompts.get(element)
      ?? element.querySelector(":scope > p, :scope > div > p")?.textContent ?? "");
  }
  return entries.reverse();
}

function entryTarget(entry: Entry, cache?: Map<HTMLElement, HTMLElement[]>) {
  if (entry.messageIndex === undefined && !entry.anchor) return entry.element;
  let children = cache?.get(entry.element);
  if (!children) {
    children = [...entry.element.querySelectorAll<HTMLElement>("[data-message-index], [data-kb-history-anchor], summary")];
    cache?.set(entry.element, children);
  }
  if (entry.messageIndex !== undefined) return children.find(node => entry.messageKey
    ? node.dataset.kbMessageKey === entry.messageKey : node.dataset.messageIndex === String(entry.messageIndex)) || entry.element;
  return children.find(node => node.dataset.kbHistoryAnchor === entry.anchor)
    || children.find(node => node.tagName === "SUMMARY") || entry.element;
}

export function useConversationOutline(owner: object, scope: string | undefined, box: RefObject<HTMLDivElement | null>, navigate: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const frame = useRef<number | undefined>(undefined);
  const stopAnchoring = useRef<(() => void) | undefined>(undefined);
  const cursor = useRef<Cursor | undefined>(undefined);
  const current = snapshot?.owner === owner && snapshot.scope === scope ? snapshot : undefined;
  const cancel = () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined; stopAnchoring.current?.(); stopAnchoring.current = undefined;
  };
  useLayoutEffect(() => {
    setSnapshot(undefined); cursor.current = undefined;
    const root = box.current;
    function interrupt(event: Event) {
      if (event instanceof globalThis.KeyboardEvent && (!isPlainKey(event)
        || !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
        || event.target instanceof Element && event.target.closest('input, textarea, button, select, summary, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'))) return;
      if (event.type === "pointerdown" && event.target !== root || event instanceof WheelEvent && event.ctrlKey) return;
      if (cursor.current) cursor.current.interrupted = true;
      cancel();
    }
    const events = ["wheel", "touchmove", "pointerdown", "keydown"];
    for (const type of events) root?.addEventListener(type, interrupt, { passive: true });
    return () => { cancel(); for (const type of events) root?.removeEventListener(type, interrupt); };
  }, [owner, scope, box]);
  function dismiss() {
    cancel(); setSnapshot(undefined);
    if (current?.origin instanceof HTMLElement && current.origin.isConnected) current.origin.focus({ preventScroll: true });
  }
  function toggle() {
    if (current) { dismiss(); return; }
    cancel(); setSnapshot({ owner, scope, entries: entriesIn(box.current), origin: document.activeElement });
  }
  function choose(entry: Entry) {
    if (!box.current?.contains(entry.element)) return false;
    const focus = document.activeElement;
    cancel(); setSnapshot(undefined);
    const position: Cursor = { entry, top: box.current.scrollTop }; cursor.current = position;
    entry.reveal?.();
    // Older run bodies remain mounted inside folded details.
    for (let parent: HTMLElement | null = entry.element; parent && parent !== box.current; parent = parent.parentElement) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    }
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!box.current?.contains(entry.element) || !entry.element.isConnected
        || document.activeElement !== focus && document.activeElement !== document.body) {
        if (cursor.current === position) cursor.current = undefined;
        return;
      }
      const target = entryTarget(entry);
      position.target = target;
      // Focus reveals a windowed message. Let that render commit before
      // measuring, otherwise the placeholder's height can hide the prompt.
      target.focus({ preventScroll: true });
      const revealedFocus = document.activeElement;
      frame.current = requestAnimationFrame(() => {
        frame.current = undefined;
        if (!box.current?.contains(target) || !target.isConnected
          || document.activeElement !== revealedFocus && document.activeElement !== document.body) {
          if (cursor.current === position) cursor.current = undefined;
          return;
        }
        const root = box.current;
        function locate() {
          if (cursor.current !== position || position.interrupted || !root?.contains(target)
            || document.activeElement !== target) { resize?.disconnect(); return; }
          // Windowed groups and Markdown can resize after the initial jump.
          // Retain this explicit reader until the user scrolls or moves focus.
          navigate(); scrollWithin(root, target, "start"); position.top = root.scrollTop;
        }
        const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
          if (frame.current === undefined) frame.current = requestAnimationFrame(() => { frame.current = undefined; locate(); });
        });
        stopAnchoring.current = () => resize?.disconnect();
        resize?.observe(root); if (root.firstElementChild) resize?.observe(root.firstElementChild);
        locate();
      });
    });
    return true;
  }
  function move(step: -1 | 1) {
    const root = box.current, entries = entriesIn(root).reverse();
    if (!root || !entries.length) return false;
    // Cache only for this user command: windowing may mount different children
    // before the next one, so a persistent DOM index would become stale.
    const targets = new Map<HTMLElement, HTMLElement[]>();
    const previous = cursor.current;
    let index = previous && !previous.interrupted
      && (Math.abs(previous.top - root.scrollTop) < 2 || previous.target === document.activeElement)
      ? entries.findIndex(entry => entry.element === previous.entry.element && entry.anchor === previous.entry.anchor) : -1;
    if (!previous && root.contains(document.activeElement)) index = entries.findIndex(entry => entryTarget(entry, targets).contains(document.activeElement));
    if (index >= 0) return choose(entries[Math.max(0, Math.min(entries.length - 1, index + step))]!);
    // Manual scrolling changes the starting point. Only inspect geometry on a user command.
    const edge = root.getBoundingClientRect().top + root.clientTop + 4;
    const ordered = step < 0 ? [...entries].reverse() : entries;
    const targetTops = new Map<HTMLElement, number>(), tops = new Map<Element, number>();
    const next = ordered.find(entry => {
      const target = entryTarget(entry, targets);
      let top = targetTops.get(target);
      if (top === undefined) {
        const folded = target.closest("details:not([open])"), visible = folded?.querySelector("summary") || target;
        top = tops.get(visible);
        if (top === undefined) { top = visible.getBoundingClientRect().top; tops.set(visible, top); }
        targetTops.set(target, top);
      }
      return step < 0 ? top <= edge : top > edge;
    }) || entries[step < 0 ? 0 : entries.length - 1]!;
    return choose(next);
  }
  return { opened: !!current, toggle, close: dismiss, move, hasEntries: () => entriesIn(box.current).length > 0,
    view: current && <OutlineList key={scope} entries={current.entries} choose={choose} close={dismiss}
      refresh={() => setSnapshot({ ...current, entries: entriesIn(box.current) })} /> };
}

function OutlineList({ entries, choose, close, refresh }: { entries: Entry[]; choose: (entry: Entry) => void; close: () => void; refresh: () => void }) {
  const ime = useImeKeyboardGuard();
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), id = useId();
  const positioned = useRef(false);
  const [query, setQuery] = useState(""), [index, setIndex] = useState(0);
  const matches = useMemo(() => {
    const terms = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return entries.filter(entry => terms.every(term => entry.text.toLocaleLowerCase().includes(term)));
  }, [entries, query]);
  const active = Math.min(index, Math.max(0, matches.length - 1));
  const pageStart = Math.floor(active / PAGE_SIZE) * PAGE_SIZE;
  const visible = matches.slice(pageStart, pageStart + PAGE_SIZE);
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    // A fresh list already starts at its first row. Measuring it now forces
    // layout of the resized conversation before the directory's first paint.
    if (!positioned.current) { positioned.current = true; return; }
    scrollWithin(list.current, list.current?.querySelector<HTMLElement>(`[data-outline-index="${active}"]`));
  }, [active, query]);
  function page(step: -1 | 1) {
    setIndex(Math.max(0, Math.min(matches.length - 1, pageStart + step * PAGE_SIZE)));
    input.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) close(); }
    else if (plain && event.target === input.current && matches.length
      && (["ArrowUp", "ArrowDown", "PageUp", "PageDown"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault(); event.stopPropagation();
      setIndex(event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : event.key === "PageDown" ? Math.min(matches.length - 1, active + PAGE_SIZE)
        : event.key === "PageUp" ? Math.max(0, active - PAGE_SIZE)
        : (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
    } else if (event.target === input.current && event.key === "Enter") {
      event.preventDefault(); event.stopPropagation(); if (plain && !event.repeat && matches[active]) choose(matches[active]!);
    }
  }
  return <section {...ime.bind} className="kb-conversation-outline" aria-label="对话目录" onKeyDown={keyDown}>
    <header><input ref={input} role="combobox" aria-label="筛选提问目录" aria-expanded="true" aria-controls={id}
      aria-activedescendant={matches[active] ? `${id}-${active}` : undefined} placeholder="按提问定位…" value={query}
      onChange={event => { setQuery(event.target.value); setIndex(0); }} />
      <button type="button" onClick={refresh}>更新目录</button><button type="button" onClick={close}>关闭目录</button></header>
    <small title="未输入搜索时，Home/End 定位首尾；输入搜索时保留文字编辑">已加载 {entries.length} 条提问 · 最近在前{query.trim() ? ` · 匹配 ${matches.length} 条` : ""} · ↑↓ 选择，PgUp/PgDn 翻页，Enter 定位</small>
    <div ref={list} id={id} role="listbox" aria-label="已加载的提问" className="kb-outline-list">
      {visible.map((entry, i) => <button key={entry.number} type="button" role="option" aria-selected={pageStart + i === active} id={`${id}-${pageStart + i}`}
        aria-posinset={pageStart + i + 1} aria-setsize={matches.length}
        data-outline-index={pageStart + i} tabIndex={-1} onMouseDown={event => event.preventDefault()} onClick={() => choose(entry)}>
        <small>{entry.number}</small><span>{entry.text.slice(0, 180)}</span></button>)}
      {!visible.length && <p>{query ? "没有匹配的提问" : "暂无已加载的提问；可先加载更早对话再更新目录"}</p>}
    </div>
    {matches.length > PAGE_SIZE && <div className="kb-list-pages">
      <small role="status">{pageStart + 1}–{pageStart + visible.length} / {matches.length}</small>
      <button type="button" aria-label="上一页提问" disabled={pageStart === 0} onClick={() => page(-1)}>上一页</button>
      <button type="button" aria-label="下一页提问" disabled={pageStart + PAGE_SIZE >= matches.length} onClick={() => page(1)}>下一页</button>
    </div>}
  </section>;
}
