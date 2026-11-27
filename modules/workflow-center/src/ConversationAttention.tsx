import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";

import { scrollConversationTarget } from "./conversation-scroll";

type Item = { element: HTMLElement; label: string };
function attentionStore() {
  let items: Item[] = [], selected: HTMLElement | undefined, frame: number | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const cancel = () => { if (frame !== undefined) cancelAnimationFrame(frame); frame = undefined; };
  return {
    snapshot: () => items,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    add(item: Item) {
      items = [...items, item]; notify();
      return () => { items = items.filter(value => value !== item); notify(); };
    },
    cancel,
    navigate(before: () => void, runId?: string) {
      const visible = items.filter(item => item.element.isConnected
        && (!runId || item.element.closest<HTMLElement>("[data-kb-run]")?.dataset.kbRun === runId)).sort((a, b) =>
        a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      if (!visible.length) return false;
      const index = runId ? -1 : visible.findIndex(item => item.element === selected);
      const item = visible[(index + 1) % visible.length]!;
      const focusBefore = item.element.ownerDocument.activeElement;
      selected = item.element; cancel(); before();
      // Active runs remain mounted even when their timeline details are folded.
      for (let parent = item.element.parentElement; parent; parent = parent.parentElement) {
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      }
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!items.includes(item) || !item.element.isConnected
          || item.element.ownerDocument.activeElement !== focusBefore && item.element.ownerDocument.activeElement !== item.element.ownerDocument.body) return;
        scrollConversationTarget(item.element, "center");
        // Questions may focus an answer field. Approvals focus the section, never the Allow button.
        const input = item.element.querySelector<HTMLElement>("[data-kb-attention-input]:not(:disabled)");
        (input || item.element).focus({ preventScroll: true });
      });
      return true;
    },
  };
}
const Attention = createContext<ReturnType<typeof attentionStore> | null>(null);

export type AttentionHandle = { count: number; navigate: () => boolean };
export type AttentionReport = (taskId: string, value: AttentionHandle | null) => void;

export function ConversationAttentionScope({ owner, scope, children }: { owner: object; scope?: string; children: ReactNode }) {
  const store = useMemo(attentionStore, [owner, scope]);
  useEffect(() => () => store.cancel(), [store]);
  return <Attention.Provider value={store}>{children}</Attention.Provider>;
}

/** Register only meaningful pending-state changes, never token/DOM mutations. */
export function useAttentionItem(active: boolean, label: string): RefObject<HTMLElement | null> {
  const store = useContext(Attention), element = useRef<HTMLElement>(null);
  useLayoutEffect(() => active && element.current ? store?.add({ element: element.current, label }) : undefined, [active, label, store]);
  return element;
}
export function useAttentionNavigator() { return useContext(Attention)?.navigate; }

/** Land only a card opened with known pending work; live updates never arm it. */
export function useAttentionLanding({ active, requested, runId, root, before }: {
  active: boolean; requested: boolean; runId?: string; root: HTMLElement | null; before: () => void;
}) {
  const store = useContext(Attention);
  const beforeRef = useRef(before); beforeRef.current = before;
  const armed = useRef<{ runId: string; cancel: () => void } | undefined>(undefined);
  useLayoutEffect(() => {
    if (!active || !requested || !runId || !store || !root) return;
    const document = root.ownerDocument, window = document.defaultView!;
    let waiting = true, frame: number | undefined, unsubscribe = () => {};
    const events = ["pointerdown", "keydown", "beforeinput", "input", "compositionstart", "wheel", "touchmove"];
    function detach() {
      if (armed.current?.cancel === cancel) armed.current = undefined;
      events.forEach(type => document.removeEventListener(type, intent, true));
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("blur", cancel);
    }
    function cancel() {
      waiting = false; unsubscribe(); detach(); store!.cancel();
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
    }
    function intent(event: Event) {
      if (event instanceof WheelEvent && event.ctrlKey) return;
      if (event instanceof KeyboardEvent && ["Control", "Meta", "Alt", "Shift"].includes(event.key)) return;
      cancel();
    }
    function visibility() { if (document.hidden) cancel(); }
    function attempt() {
      frame = undefined;
      if (!waiting) return;
      if (document.hidden || !root!.isConnected || document.activeElement !== document.body && !root!.contains(document.activeElement)) { cancel(); return; }
      if (!store!.navigate(() => beforeRef.current(), runId)) return;
      waiting = false; unsubscribe();
      // Keep intent cancellation until the navigator's own paint has run.
      frame = requestAnimationFrame(() => { frame = undefined; detach(); });
    }
    function schedule() { if (waiting && frame === undefined) frame = requestAnimationFrame(attempt); }
    armed.current = { runId, cancel };
    events.forEach(type => document.addEventListener(type, intent, { capture: true, passive: true }));
    document.addEventListener("visibilitychange", visibility); window.addEventListener("blur", cancel);
    unsubscribe = store.subscribe(schedule); schedule();
    return () => { cancel(); armed.current = undefined; };
    // Pending counts may change during replay. They must not rearm a visit.
  }, [active, store, root]);
  useLayoutEffect(() => {
    if (armed.current && (!requested || armed.current.runId !== runId)) armed.current.cancel();
  }, [runId, requested]);
}

function AttentionReporter({ store, taskId, before, report }: {
  store: ReturnType<typeof attentionStore>; taskId: string; before: () => void; report: AttentionReport;
}) {
  const items = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const beforeRef = useRef(before); beforeRef.current = before;
  const navigate = useCallback(() => store.navigate(() => beforeRef.current()), [store]);
  useEffect(() => {
    report(taskId, { count: items.length, navigate });
    return () => report(taskId, null);
  }, [taskId, items.length, navigate, report]);
  return null;
}

/** Share only the pending count and original read-only navigator, never execution actions. */
export function ConversationAttentionReporter({ taskId, before, report }: {
  taskId: string; before: () => void; report?: AttentionReport;
}) {
  const store = useContext(Attention);
  return store && report ? <AttentionReporter store={store} taskId={taskId} before={before} report={report} /> : null;
}

function AttentionButton({ store, before }: { store: ReturnType<typeof attentionStore>; before: () => void }) {
  const items = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  if (!items.length) return null;
  return <button type="button" className="kb-attention-jump" aria-label={`定位待处理事项（${items.length}）`}
    title={`${items.map(item => item.label).join("、")} · ⌘/Ctrl+Shift+Y 逐项定位，不自动提交`}
    onClick={() => store.navigate(before)}>待处理 <span aria-live="polite">{items.length}</span></button>;
}
export function ConversationAttentionButton({ before }: { before: () => void }) {
  const store = useContext(Attention);
  return store ? <AttentionButton store={store} before={before} /> : null;
}
