import { useLayoutEffect, useRef, useState, type RefObject, type SyntheticEvent } from "react";
import { connectionRecords, rememberConversation } from "./conversation-cache";

type Position = { top: number; anchor?: string; offset?: number };
type ReadingState = { position?: Position; returnPosition?: Position; expanded: Map<string, boolean> };
const records = connectionRecords<ReadingState>();
function readingState(client: object, taskId: string) {
  const cache = records(client);
  const state = cache.get(taskId) || { expanded: new Map<string, boolean>() };
  rememberConversation(cache, taskId, state);
  return state;
}

export function useConversationExpansion(client: object, taskId: string, key: string, initial: boolean) {
  const state = readingState(client, taskId);
  const [open, setOpen] = useState(() => state.expanded.get(key) ?? initial);
  useLayoutEffect(() => {
    // A new run can arrive before the task snapshot identifies it as current.
    // Promote its default only; never override an explicit reading choice.
    if (initial && !state.expanded.has(key)) setOpen(true);
  }, [state, key, initial]);
  return [open, (value: boolean) => { state.expanded.set(key, value); setOpen(value); }] as const;
}

function anchorId(node: HTMLElement) {
  return node.dataset.kbMessageKey ?? JSON.stringify([node.closest<HTMLElement>("[data-kb-run]")?.dataset.kbRun, node.dataset.kbHistoryAnchor]);
}
const anchorSelector = "[data-kb-message-key], [data-kb-history-anchor]";
function anchors(box: HTMLElement) {
  return [...box.querySelectorAll<HTMLElement>(anchorSelector)].filter(node => {
    // Mounted history groups are envelopes, not the message being read.
    // Keep unmounted placeholders as anchors until their messages are visible.
    if (node.dataset.kbHistoryWindow === "visible") return false;
    // Hidden details stay mounted for the active composer, but are not reading anchors.
    let closed = node.parentElement?.closest("details:not([open])");
    if (closed && node.tagName === "SUMMARY" && node.parentElement === closed) closed = closed.parentElement?.closest("details:not([open])");
    return !closed && !(node.dataset.kbHistoryAnchor === "answer" && node.querySelector("[data-kb-history-anchor]"));
  });
}

function scrollsInside(target: EventTarget | null, box: HTMLElement, delta?: number) {
  for (let node = target instanceof Element ? target : null; node && node !== box; node = node.parentElement) {
    if (node.scrollHeight <= node.clientHeight || !/auto|scroll/.test(getComputedStyle(node).overflowY)) continue;
    if (delta === undefined || delta < 0 && node.scrollTop > 0 || delta > 0 && node.scrollTop + node.clientHeight < node.scrollHeight) return true;
  }
  return false;
}
function capturePosition(box: HTMLElement, nodes: HTMLElement[]): Position {
  const bounds = box.getBoundingClientRect(), top = bounds.top + box.clientTop;
  let lo = 0, hi = nodes.length - 1, found: HTMLElement | undefined;
  // Measuring even a few skipped content-visibility messages forces their
  // layout. Prefer a visible anchor; sample past short gaps between messages.
  const hitTest = box.ownerDocument.elementFromPoint;
  if (hitTest && box.clientWidth > 0 && box.clientHeight > 0) {
    const x = bounds.left + box.clientLeft + box.clientWidth / 2;
    for (const offset of [1, 24, 48]) {
      if (offset >= box.clientHeight) break;
      const hit = hitTest.call(box.ownerDocument, x, top + offset);
      const anchor = hit?.closest<HTMLElement>(anchorSelector);
      if (anchor && box.contains(anchor) && nodes.includes(anchor)) { found = anchor; break; }
    }
  }
  // Obscured/empty surfaces and engines without hit testing retain the original
  // logarithmic fallback, including nested run and history anchors.
  while (!found && lo <= hi) {
    const mid = (lo + hi) >>> 1, node = nodes[mid]!;
    if (node.getBoundingClientRect().top <= top) { lo = mid + 1; }
    else hi = mid - 1;
  }
  found ||= nodes[Math.max(0, hi)];
  const rect = found?.getBoundingClientRect();
  return found && rect && rect.height > 0
    ? { top: box.scrollTop, anchor: anchorId(found), offset: rect.top - top }
    : { top: box.scrollTop };
}

/** Restore a reading anchor as asynchronous history grows; never store the temporary clamped offset. */
export function useConversationReading(client: object, taskId: string | undefined, presentation: string,
  box: RefObject<HTMLDivElement | null>, content: RefObject<HTMLDivElement | null>) {
  const [atBottom, setAtBottom] = useState(true);
  const [canReturn, setCanReturn] = useState(false);
  const database = (client as { draftScope?: () => string | undefined }).draftScope?.();
  const touchY = useRef<number | undefined>(undefined);
  const controls = useRef({ scroll: () => {}, latest: () => {}, returnToReading: (): boolean => false, navigate: () => {}, pause: (_userScroll?: boolean) => {}, restore: () => {} });
  useLayoutEffect(() => {
    const el = box.current, body = content.current;
    if (!taskId || !el || !body) return;
    const state = readingState(client, taskId);
    let position = state.position, following = !position;
    let written: number | undefined;
    let lastTop = el.scrollTop;
    let frame: number | undefined;
    let userScrolling = false, pointerHeld = false, scrollIdle: ReturnType<typeof setTimeout> | undefined;
    let focusedControl: HTMLElement | undefined;
    const finishScroll = () => { clearTimeout(scrollIdle); if (!pointerHeld) userScrolling = false; };
    const allowScroll = () => {
      clearTimeout(scrollIdle); userScrolling = true;
      // Retain touch/trackpad inertia between input events. scrollend ends it
      // immediately; idle also covers engines without that event.
      scrollIdle = setTimeout(finishScroll, 200);
    };
    const pointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch" || event.target instanceof Element && event.target !== el
        && event.target.closest('input, textarea, select, button, summary, [contenteditable]:not([contenteditable="false"]), [role="textbox"], .kb-code-editor, .kb-terminal-screen')) return;
      // A paused scrollbar drag or text-selection drag is still a gesture.
      pointerHeld = true; allowScroll();
    };
    const pointerUp = () => { if (pointerHeld) { pointerHeld = false; allowScroll(); } };
    el.addEventListener("pointerdown", pointerDown);
    el.ownerDocument.addEventListener("pointerup", pointerUp);
    el.ownerDocument.addEventListener("pointercancel", pointerUp);
    el.addEventListener("scrollend", finishScroll);
    let directory: { nodes: HTMLElement[]; byId: Map<string, HTMLElement> } | undefined;
    function anchorDirectory() {
      if (!directory) {
        const nodes = anchors(el!);
        directory = { nodes, byId: new Map(nodes.map(node => [anchorId(node), node])) };
      }
      return directory;
    }
    const save = () => { state.position = position; rememberConversation(records(client), taskId, state); };
    function cancelFrame() {
      if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; }
    }
    function scheduleRestore() {
      if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; restore(); });
    }
    function restore() {
      if (el!.closest("[hidden]")) return;
      // Native focus is navigation, not a layout jump. CodeMirror owns its
      // document scroll; reveal its bounded viewport, never the long content.
      if (focusedControl && el!.ownerDocument.activeElement === focusedControl) {
        const target = focusedControl.matches(".cm-content") ? focusedControl.closest<HTMLElement>(".cm-editor") || focusedControl : focusedControl;
        const bounds = el!.getBoundingClientRect(), rect = target.getBoundingClientRect();
        const top = bounds.top + el!.clientTop, bottom = top + el!.clientHeight;
        if (rect.height > 0) {
          const delta = rect.top < top ? rect.top - top : rect.bottom > bottom ? Math.min(rect.top - top, rect.bottom - bottom) : 0;
          if (delta) el!.scrollTop += delta;
          written = lastTop = el!.scrollTop;
          position = capturePosition(el!, anchorDirectory().nodes); save();
          return;
        }
      }
      focusedControl = undefined;
      let top = following ? el!.scrollHeight : position?.top;
      if (!following && position?.anchor) {
        const node = anchorDirectory().byId.get(position.anchor);
        const rect = node?.getBoundingClientRect();
        if (rect && rect.height > 0) {
          top = el!.scrollTop + rect.top - el!.getBoundingClientRect().top - el!.clientTop - (position.offset || 0);
        }
      }
      if (top !== undefined && Math.abs(el!.scrollTop - top) > .5) {
        el!.scrollTop = top;
        written = el!.scrollTop; // The browser may clamp while cached history is still loading.
      }
      lastTop = el!.scrollTop;
    }
    controls.current = {
      scroll() {
        // Collapsed background panes can emit a native zero-offset scroll.
        // It is layout, not reading intent; retain their last visible anchor.
        if (el.closest("[hidden]")) return;
        // Native scroll events also come from layout/scroll anchoring while
        // streamed code and tables grow. Only userScroll/selection/navigation
        // can leave follow mode; a layout event merely schedules its repair.
        if (following) { lastTop = el.scrollTop; scheduleRestore(); return; }
        if (written !== undefined && Math.abs(el.scrollTop - written) < 1) return;
        // Reopening/Markdown/windowing may produce native layout scrolls.
        // They must not replace the saved message anchor with an intermediate
        // layout. Only explicit navigation or a reader gesture may save it.
        if (!userScrolling) { scheduleRestore(); return; }
        allowScroll();
        written = undefined;
        following = el.scrollHeight - el.scrollTop - el.clientHeight < 60 && el.scrollTop >= lastTop;
        lastTop = el.scrollTop;
        position = following ? undefined : capturePosition(el, anchorDirectory().nodes);
        save(); setAtBottom(following);
      },
      latest() {
        finishScroll();
        // A menu can pause follow at the bottom. Do not replace an earlier,
        // useful bookmark with that unchanged latest position.
        if (!following && el.scrollHeight - el.scrollTop - el.clientHeight > 1)
          state.returnPosition = position || capturePosition(el, anchorDirectory().nodes);
        cancelFrame(); following = true; position = undefined; save();
        setCanReturn(!!state.returnPosition); setAtBottom(true); restore();
      },
      returnToReading() {
        if (!state.returnPosition) return false;
        finishScroll();
        cancelFrame(); position = state.returnPosition; state.returnPosition = undefined;
        following = false; written = undefined; save(); setCanReturn(false); setAtBottom(false); restore();
        return true;
      },
      restore() { cancelFrame(); restore(); },
      navigate() { focusedControl = undefined; allowScroll(); following = false; position = undefined; written = undefined; state.position = { top: el.scrollTop }; setAtBottom(false); },
      pause(userScroll = false) { if (userScroll) { focusedControl = undefined; allowScroll(); } following = false; position = capturePosition(el, anchorDirectory().nodes); lastTop = el.scrollTop; written = undefined; save(); setAtBottom(false); },
    };
    const focusChanged = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || target.closest("[hidden], .kb-terminal-screen")) return;
      const code = target.matches('.cm-content[role="textbox"]') && target.closest(".kb-code-editor");
      if (!code && (!target.matches("input, textarea, select, button, summary") || target.closest(".kb-code-editor"))) return;
      controls.current.navigate(); focusedControl = target; scheduleRestore();
    };
    el.addEventListener("focusin", focusChanged);
    const selectionChanged = () => {
      if (!following) return;
      const selection = el.ownerDocument.getSelection();
      if (!selection || selection.isCollapsed || !selection.rangeCount
        || !body.contains(selection.anchorNode) || !body.contains(selection.focusNode)) return;
      // Selecting/copying a response is reading intent, just like scrolling up.
      // Clearing the selection must not jump the reader back into a live stream.
      controls.current.pause();
    };
    el.ownerDocument.addEventListener("selectionchange", selectionChanged);
    setCanReturn(!!state.returnPosition); setAtBottom(following); restore();
    // Streaming Markdown can emit both resize and DOM notifications in one
    // frame. Defer observer-driven layout work, but keep explicit jumps instant.
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scheduleRestore);
    resize?.observe(body); resize?.observe(el);
    const mutations = new MutationObserver(changes => {
      // Text/code rendering does not change message identities. Avoid walking
      // the full history again on the reader's next scroll for every token.
      if (directory && changes.some(change => change.type === "attributes" || [...change.addedNodes, ...change.removedNodes]
        .some(node => node instanceof Element && (node.matches(anchorSelector) || node.querySelector(anchorSelector))))) directory = undefined;
      scheduleRestore();
    });
    mutations.observe(body, { childList: true, subtree: true, attributes: true,
      attributeFilter: ["open", "data-kb-message-key", "data-kb-history-anchor", "data-kb-run"] });
    return () => {
      pointerHeld = false; finishScroll(); el.removeEventListener("scrollend", finishScroll);
      el.removeEventListener("pointerdown", pointerDown);
      el.ownerDocument.removeEventListener("pointerup", pointerUp);
      el.ownerDocument.removeEventListener("pointercancel", pointerUp);
      el.ownerDocument.removeEventListener("selectionchange", selectionChanged);
      el.removeEventListener("focusin", focusChanged);
      resize?.disconnect(); mutations.disconnect(); cancelFrame();
      controls.current = { scroll: () => {}, latest: () => {}, returnToReading: () => false, navigate: () => {}, pause: () => {}, restore: () => {} };
    };
  }, [client, database, taskId, presentation, box, content]);
  function userScroll(event: SyntheticEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    const el = event.currentTarget;
    // Filter non-scrolling keys before reading ancestor geometry. Editors and
    // nested controls own these keys; typing must not interrupt live follow.
    if (event.type === "keydown") {
      const key = "key" in event ? String(event.key) : "";
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(key)
        || event.target instanceof Element && event.target.closest('input, textarea, select, button, summary, [contenteditable]:not([contenteditable="false"]), [role="textbox"], .kb-code-editor, .kb-terminal-screen')) return;
    }
    // Browsers report trackpad pinch as Ctrl+wheel. It changes zoom, not the
    // user's reading intent; ResizeObserver already restores the right anchor.
    if (event.type === "wheel" && "ctrlKey" in event && event.ctrlKey) return;
    if (event.type === "touchstart") {
      const touches = "touches" in event ? event.touches as TouchList : undefined;
      touchY.current = touches?.length === 1 ? touches[0]?.clientY : undefined;
      return;
    }
    if (event.type === "touchmove") {
      const touches = "touches" in event ? event.touches as TouchList : undefined;
      if (touches?.length !== 1) { touchY.current = undefined; return; }
      const y = touches[0]?.clientY;
      if (y === undefined) return;
      if (touchY.current === undefined) { touchY.current = y; return; }
      const delta = touchY.current - y;
      if (Math.abs(delta) < 4) return;
      // Track the latest meaningful movement, so reversing a swipe is not
      // mistaken for continuing in the direction of the initial touch.
      touchY.current = y;
      if (delta > 0 && atBottom || scrollsInside(event.target, el, delta)) return;
      controls.current.pause(true);
      return;
    }
    if (event.type === "pointerdown" && "pointerType" in event && event.pointerType === "touch") return;
    if (event.type === "pointerdown" && event.target !== el) return; // Only the viewport scrollbar.
    const delta = "deltaY" in event ? Number(event.deltaY) : undefined;
    if (delta === 0 || scrollsInside(event.target, el, delta)) return;
    if (delta !== undefined && delta > 0 && atBottom) return;
    // Abandon an old restoration target immediately, even before native scrolling fires.
    controls.current.pause(true);
  }
  return { atBottom, canReturn, returnToReading: () => controls.current.returnToReading(),
    onScroll: (event: SyntheticEvent<HTMLDivElement>) => { if (event.target === event.currentTarget) controls.current.scroll(); },
    jumpToBottom: () => controls.current.latest(), restorePosition: () => controls.current.restore(),
    navigate: () => controls.current.navigate(), pause: () => controls.current.pause(), userScroll };
}
