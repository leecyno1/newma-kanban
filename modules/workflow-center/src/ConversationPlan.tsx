import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { NativePlan } from "./run-stream-model";
import { scrollConversationTarget } from "./conversation-scroll";

type PlanEntry = { element: HTMLDetailsElement; plan: NativePlan; ended: boolean; paused: boolean; truncated: boolean };
function planStore() {
  let entries: PlanEntry[] = [], frame: number | undefined;
  const listeners = new Set<() => void>();
  const cancel = () => { if (frame !== undefined) cancelAnimationFrame(frame); frame = undefined; };
  const latest = () => entries.filter(entry => entry.element.isConnected).sort((a, b) =>
    a.element.compareDocumentPosition(b.element) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1).at(-1);
  return {
    snapshot: () => entries,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    add(entry: PlanEntry) {
      entries = [...entries, entry]; listeners.forEach(listener => listener());
      return () => { entries = entries.filter(value => value !== entry); listeners.forEach(listener => listener()); };
    },
    cancel,
    latest,
    navigate(before: () => void) {
      const entry = latest();
      if (!entry) return false;
      cancel(); before();
      const focusBefore = entry.element.ownerDocument.activeElement;
      for (let parent: HTMLElement | null = entry.element; parent; parent = parent.parentElement)
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (!entries.includes(entry) || !entry.element.isConnected
          || entry.element.ownerDocument.activeElement !== focusBefore && entry.element.ownerDocument.activeElement !== entry.element.ownerDocument.body) return;
        scrollConversationTarget(entry.element, "start");
        entry.element.querySelector("summary")?.focus({ preventScroll: true });
      });
      return true;
    },
  };
}
const PlanContext = createContext<ReturnType<typeof planStore> | null>(null);

/** Each conversation/pane owns its plan navigator; no polling or token subscriptions. */
export function ConversationPlanScope({ owner, scope, children }: { owner: object; scope: string; children: ReactNode }) {
  const store = useMemo(planStore, [owner, scope]);
  useEffect(() => () => store.cancel(), [store]);
  return <PlanContext.Provider value={store}>{children}</PlanContext.Provider>;
}

export function useConversationPlan(plan: NativePlan | undefined, ended: boolean, paused: boolean, truncated: boolean) {
  const store = useContext(PlanContext), element = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => plan && element.current ? store?.add({ element: element.current, plan, ended, paused, truncated }) : undefined,
    [store, plan, ended, paused, truncated]);
  return element;
}

function PlanButton({ store, before }: { store: ReturnType<typeof planStore>; before: () => void }) {
  useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const entry = store.latest();
  // An empty latest snapshot must not revive an older plan or claim 0/0 done.
  if (!entry || !entry.plan.steps.length) return null;
  const done = entry.plan.steps.filter(step => step.status === "completed").length;
  const status = entry.ended ? "历史计划" : entry.paused ? "进度待核验" : "执行计划";
  const current = !entry.ended && !entry.paused && entry.plan.steps.find(step => step.status === "in_progress");
  const summary = `${done}/${entry.plan.steps.length}${entry.truncated ? " · 部分清单" : ""}`;
  return <button type="button" className="kb-plan-jump" aria-label={`定位最近执行计划：${status}，${summary}`}
    data-plan-state={entry.ended ? "ended" : entry.paused ? "paused" : "live"}
    title={`${status} · ${summary}${current ? " · " + current.text : ""}；只定位原生清单，不确认完成 · /progress`}
    onClick={() => store.navigate(before)}>{entry.ended ? "历史计划" : entry.paused ? "计划待核验" : "计划"} <span>{done}/{entry.plan.steps.length}{entry.truncated ? "+" : ""}</span></button>;
}

export function ConversationPlanButton({ before }: { before: () => void }) {
  const store = useContext(PlanContext);
  return store ? <PlanButton store={store} before={before} /> : null;
}

export function useConversationPlanNavigator() { return useContext(PlanContext)?.navigate; }
