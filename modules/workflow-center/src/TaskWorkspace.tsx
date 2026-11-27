import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent } from "react";
import type { BoardTask } from "./local-session-client";
import { TaskConversation, type TaskConversationProps } from "./TaskConversation";
import { matchesSearchTransfer, type ConversationSearchTransfer } from "./conversation-search-transfer";
import { TaskQuickSwitcher } from "./TaskQuickSwitcher";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import type { AttentionHandle, AttentionReport } from "./ConversationAttention";
import { useWorkspaceSplits } from "./workspace-splits";
import { restoreWorkspaceLayout, saveWorkspaceLayout } from "./workspace-layout";

type Props = Pick<ComponentProps<typeof TaskConversation>, "client" | "organize" | "notice" | "writing" | "available"> & {
  tasks: BoardTask[]; initialTaskId?: string; initialSearch?: ConversationSearchTransfer; onInitialSearchConsumed?: () => void; close: () => void;
  changed: (taskId: string, expectedRunId?: string) => Promise<void>;
  returnFocus?: () => HTMLElement | null;
};

type PaneConversationProps = Omit<TaskConversationProps, "changed" | "panelExpansion"> & {
  task: BoardTask; scope?: string; expanded: boolean; toggle: () => void; changed: Props["changed"];
};
type PaneLookup = { id: string; controller: AbortController; timer?: ReturnType<typeof setTimeout> };

// Layout/attention chrome must not redraw every transcript. The scope remains
// part of this boundary so a same-client database change still reaches the view.
const PaneConversation = memo(function PaneConversation({ task, scope: _scope, expanded, toggle, changed, ...props }: PaneConversationProps) {
  const taskChanged = useCallback((expected?: string) => changed(task.id, expected), [changed, task.id]);
  const expansion = useMemo(() => ({ expanded, toggle }), [expanded, toggle]);
  return <TaskConversation {...props} task={task} changed={taskChanged} panelExpansion={expansion} />;
});

/** Presentation only. Each occupied pane retains its own conversation and Gateway scope. */
export function TaskWorkspace({ client, tasks, initialTaskId = "", initialSearch, onInitialSearchConsumed, close, changed, returnFocus, ...shared }: Props) {
  const dialog = useRef<HTMLDialogElement>(null), panes = useRef<(HTMLElement | null)[]>([]);
  const scope = client.draftScope?.();
  const [initial] = useState(() => ({ client, scope, state: restoreWorkspaceLayout(client, initialTaskId) }));
  const [slots, setSlots] = useState(initial.state.slots);
  const [searchTransfer, setSearchTransfer] = useState(initialSearch);
  const slotsRef = useRef(slots); slotsRef.current = slots;
  const [layout, setLayout] = useState<2 | 4>(initial.state.layout), [active, setActive] = useState(initial.state.active);
  const [zoomed, setZoomed] = useState<number>();
  const zoomedRef = useRef(zoomed); zoomedRef.current = zoomed;
  const grid = useRef<HTMLDivElement>(null), splits = useWorkspaceSplits(grid, layout, zoomed !== undefined, initial.state);
  const pendingNavigation = useRef<{ index: number; attention?: boolean } | undefined>(undefined);
  const activeRef = useRef(active); activeRef.current = active;
  const [picker, setPicker] = useState<number>();
  const [extraTasks, setExtraTasks] = useState<Record<string, BoardTask>>({});
  const [opening, setOpening] = useState<Record<number, { id: string; loading: boolean; note?: string }>>({});
  const [attention, setAttention] = useState<Record<number, AttentionHandle & { taskId: string }>>({});
  const attentionCursor = useRef(-1);
  const reports = useMemo(() => [0, 1, 2, 3].map(index => ((taskId, value) => {
    if (slotsRef.current[index] !== taskId) return;
    setAttention(previous => {
      if (!value && previous[index]?.taskId !== taskId) return previous;
      const next = { ...previous };
      if (value) next[index] = { ...value, taskId }; else delete next[index];
      return next;
    });
  }) satisfies AttentionReport), []);
  const lookups = useRef(new Map<number, PaneLookup>()), alive = useRef(true);
  const ime = useImeKeyboardGuard(scope);
  useEffect(() => {
    setOpening({});
    return () => {
      for (const request of lookups.current.values()) { clearTimeout(request.timer); request.controller.abort(); }
      lookups.current.clear();
    };
  }, [client, scope]);
  useEffect(() => {
    if (client === initial.client && scope === initial.scope)
      saveWorkspaceLayout(client, { slots, layout, active, ...splits.values });
  }, [client, scope, initial, slots, layout, active, splits.values]);
  function consumeInitialSearch() { setSearchTransfer(undefined); onInitialSearchConsumed?.(); }
  useEffect(() => {
    if (!searchTransfer) return;
    const task = tasks.find(row => row.id === searchTransfer.taskId) || extraTasks[searchTransfer.taskId];
    if (!slots.includes(searchTransfer.taskId) || task && !matchesSearchTransfer(client, task, searchTransfer)) consumeInitialSearch();
  }, [client, scope, searchTransfer, slots, tasks, extraTasks]);
  function focusInput(index: number) {
    const pane = panes.current[index];
    const input = pane?.querySelector<HTMLElement>('textarea[data-kb-composer]:not(:disabled), .kb-composer textarea:not(:disabled)')
      || pane?.querySelector<HTMLElement>('button[aria-label="关闭对话"]')
      || pane?.querySelector<HTMLElement>("[data-kb-choose-pane]");
    // Stacked narrow panes may be outside the grid viewport. Reveal the input;
    // transcript scrollers are siblings, so their reading positions stay put.
    (input || pane)?.focus();
  }
  function focusPane(index: number) {
    setActive(index);
    if (zoomedRef.current !== undefined && zoomedRef.current !== index) {
      pendingNavigation.current = { index }; setZoomed(index);
    } else focusInput(index);
  }
  function restoreZoom() {
    if (zoomedRef.current === undefined) return;
    pendingNavigation.current = { index: zoomedRef.current }; setZoomed(undefined);
  }
  function toggleZoom(index: number) {
    splits.cancel(); setActive(index); setZoomed(previous => previous === index ? undefined : index);
  }
  useLayoutEffect(() => {
    const request = pendingNavigation.current;
    if (!request) return;
    pendingNavigation.current = undefined;
    const item = attention[request.index];
    if (request.attention && item && item.taskId === slots[request.index] && item.count > 0 && item.navigate()) attentionCursor.current = request.index;
    else focusInput(request.index);
  }, [zoomed, slots, attention]);
  useLayoutEffect(() => {
    alive.current = true;
    const origin = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    if (slots[active]) focusPane(active);
    return () => {
      alive.current = false;
      dialog.current?.close();
      const target = returnFocus?.() || origin;
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    // A lookup bridges only the current snapshot; newer board data is authoritative.
    setExtraTasks({});
  }, [tasks]);

  function dismissOpening(index: number) {
    setOpening(previous => {
      if (!previous[index]) return previous;
      const next = { ...previous }; delete next[index]; return next;
    });
  }
  function cancelLookup(index: number, note?: string) {
    const request = lookups.current.get(index);
    if (request) { clearTimeout(request.timer); request.controller.abort(); lookups.current.delete(index); }
    if (request && note) setOpening(previous => ({ ...previous, [index]: { id: request.id, loading: false, note } }));
    else dismissOpening(index);
  }
  async function select(index: number, id: string) {
    if (client.draftScope?.() !== scope) return;
    cancelLookup(index);
    const controller = new AbortController(), request: PaneLookup = { id, controller };
    lookups.current.set(index, request);
    try {
      const existing = slotsRef.current.indexOf(id);
      if (existing >= 0) { focusPane(existing); return; }
      const known = tasks.find(task => task.id === id);
      if (!known) {
        setOpening(previous => ({ ...previous, [index]: { id, loading: true } }));
        request.timer = setTimeout(() => {
          if (!alive.current || lookups.current.get(index) !== request) return;
          cancelLookup(index, client.draftScope?.() === scope ? "所选任务读取超时，原对话和草稿已保留；可重试打开。" : undefined);
        }, 15000);
      }
      const row = known || await client.task(id, controller.signal);
      if (!alive.current || controller.signal.aborted || client.draftScope?.() !== scope) return;
      if (row.id !== id) throw Error("任务身份未确认，请重试选择。");
      dismissOpening(index);
      const duplicate = slotsRef.current.indexOf(id);
      if (duplicate >= 0) { if (activeRef.current === index) focusPane(duplicate); return; }
      if (!known) setExtraTasks(previous => ({ ...previous, [id]: row }));
      if (index === 0 && searchTransfer && id !== searchTransfer.taskId) consumeInitialSearch();
      const next = slotsRef.current.map((value, at) => at === index ? id : value);
      slotsRef.current = next; setSlots(next);
      // The new panel's own ready callback moves focus to its input after configuration loads.
      if (activeRef.current === index) panes.current[index]?.focus({ preventScroll: true });
    } catch (reason) {
      if (alive.current && !controller.signal.aborted && client.draftScope?.() === scope)
        setOpening(previous => ({ ...previous, [index]: { id, loading: false,
          note: reason instanceof Error ? reason.message : "无法读取所选任务，原窗格已保留。" } }));
    } finally {
      clearTimeout(request.timer);
      if (lookups.current.get(index) === request) lookups.current.delete(index);
    }
  }
  function clear(index: number) {
    if (index === 0 && searchTransfer) consumeInitialSearch();
    cancelLookup(index);
    const next = slotsRef.current.map((value, at) => at === index ? "" : value);
    slotsRef.current = next; setSlots(next);
    const other = next.findIndex(Boolean);
    if (other >= 0) focusPane(other);
    else {
      pendingNavigation.current = { index }; setZoomed(undefined);
    }
  }
  function keyDown(event: KeyboardEvent) {
    const target = event.target as Element;
    const field = target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]');
    if (event.defaultPrevented || picker !== undefined || ime.isComposingKey(event)
      || event.ctrlKey || event.metaKey || event.altKey || event.key !== "F6"
      || target.closest(".kb-code-editor, .kb-terminal-screen, .kb-switcher-shade, .kb-conversation-actions, .kb-model-select, [data-kb-child-layer]")
      || field && !field.matches("textarea[data-kb-composer], .kb-composer textarea")) return;
    const occupied = slots.map((id, index) => id ? index : -1).filter(index => index >= 0);
    if (!occupied.length) return;
    event.preventDefault(); event.stopPropagation();
    if (event.repeat) return;
    const at = occupied.indexOf(active), next = (at + (event.shiftKey ? -1 : 1) + occupied.length) % occupied.length;
    focusPane(occupied[next]!);
  }
  const canReduce = !slots[2] && !slots[3] && !opening[2]?.loading && !opening[3]?.loading;
  const pending = slots.slice(0, layout).flatMap((id, index) => {
    const item = attention[index];
    return item?.taskId === id && item.count > 0 && (tasks.some(task => task.id === id) || extraTasks[id]) ? [{ index, ...item }] : [];
  });
  const pendingCount = pending.reduce((total, item) => total + item.count, 0);
  function jumpAttention(index: number) {
    const item = pending.find(item => item.index === index);
    if (item && zoomedRef.current !== undefined && zoomedRef.current !== index) {
      pendingNavigation.current = { index, attention: true }; setActive(index); setZoomed(index); return;
    }
    if (item?.navigate()) { attentionCursor.current = index; setActive(index); }
  }
  const actions = useRef({ clear, select, changed, toggleZoom, consumeInitialSearch });
  actions.current = { clear, select, changed, toggleZoom, consumeInitialSearch };
  const paneActions = useMemo(() => [0, 1, 2, 3].map(index => ({
    close: () => actions.current.clear(index),
    openTask: (id: string) => { void actions.current.select(index, id); },
    toggle: () => actions.current.toggleZoom(index),
  })), []);
  const taskChanged = useCallback((id: string, expected?: string) => actions.current.changed(id, expected), []);
  const consumeSearch = useCallback(() => actions.current.consumeInitialSearch(), []);
  return <dialog {...ime.bind} ref={dialog} className="kb-dialog kb-workspace-dialog" aria-label="分屏对话工作台" onKeyDownCapture={event => {
    ime.bind.onKeyDownCapture?.(event);
    if (event.key === "Escape" && !ime.isComposingKey(event) && splits.cancel()) { event.preventDefault(); event.stopPropagation(); return; }
  }} onKeyDown={keyDown}
    onCancel={event => { event.preventDefault(); if (ime.isComposing() || splits.cancel()) return; if (picker !== undefined) setPicker(undefined); else if (zoomed !== undefined) restoreZoom(); else close(); }}>
    <div className="kb-workspace-shell">
      <header className="kb-workspace-head"><strong>分屏工作台</strong>
        <div role="group" aria-label="对话布局">
          <button type="button" aria-pressed={layout === 2} disabled={!canReduce} title={canReduce ? "双窗" : "请先关闭第3、4窗格的对话"} onClick={() => { restoreZoom(); setLayout(2); }}>双窗</button>
          <button type="button" aria-pressed={layout === 4} onClick={() => { restoreZoom(); setLayout(4); }}>四宫格</button>
          <button type="button" className="kb-workspace-reset" onClick={() => { restoreZoom(); splits.reset(); }} title="恢复左右、上下等分">均分窗格</button>
        </div>
        {zoomed !== undefined && <button type="button" onClick={restoreZoom} title="其他窗格继续同步，布局与输入保留">还原分屏</button>}
        {pendingCount > 0 && <button type="button" className="kb-workspace-attention" aria-label={`跨窗格定位待处理事项（${pendingCount}）`}
          title="轮流定位各窗格的待处理事项，不会批准或提交" onClick={() => jumpAttention((pending.find(item => item.index > attentionCursor.current) || pending[0])!.index)}>
          待处理 <span aria-live="polite">{pendingCount}</span> · 下一项</button>}
        <small>F6 / Shift+F6 切换 · ⌘/Ctrl+⇧Enter 放大/还原 · 关闭窗格不停止任务</small>
        <button type="button" aria-label="返回任务看板" onClick={close}>返回看板 ×</button>
      </header>
      <div ref={grid} className="kb-workspace-grid" data-layout={layout} data-zoomed={zoomed !== undefined}>
        {slots.slice(0, layout).map((id, index) => {
          const task = tasks.find(row => row.id === id) || extraTasks[id];
          return <section key={index} ref={node => { panes.current[index] = node; }} className="kb-workspace-pane"
            tabIndex={-1} aria-label={"对话窗格 " + (index + 1)} data-active={index === active}
            hidden={zoomed !== undefined && zoomed !== index} inert={zoomed !== undefined && zoomed !== index}
            data-attention={pending.some(item => item.index === index)}
            onFocusCapture={() => setActive(index)} onPointerDownCapture={() => setActive(index)}>
            <div className="kb-pane-toolbar"><span>窗格 {index + 1}</span>
              {pending.find(item => item.index === index) && <button type="button" className="kb-workspace-attention"
                aria-label={`定位窗格 ${index + 1} 的待处理事项（${attention[index]!.count}）`} onClick={() => jumpAttention(index)}>待处理 {attention[index]!.count}</button>}
              <button type="button" data-kb-choose-pane aria-label={`选择窗格 ${index + 1} 的任务`} onClick={() => { setActive(index); setPicker(index); }}>{id ? "更换对话" : "选择任务 ＋"}</button>
              {id && !task && <button type="button" onClick={() => clear(index)}>清空窗格</button>}
            </div>
            {opening[index] && <div className="kb-history-note">
              <small role={opening[index]!.loading ? "status" : "alert"}>{opening[index]!.loading ? "正在打开所选任务，原对话保留…" : opening[index]!.note}</small>
              {opening[index]!.loading ? <button type="button" onClick={() => cancelLookup(index, "已取消打开；任务和原草稿均保留，不会自动重试。")}>取消打开任务</button>
                : <><button type="button" onClick={() => void select(index, opening[index]!.id)}>重试打开任务</button>
                  <button type="button" aria-label="关闭打开提示" onClick={() => dismissOpening(index)}>×</button></>}
            </div>}
            {task ? <PaneConversation task={task} client={client} scope={scope} tasks={tasks} {...shared} presentation="panel"
              initialSearch={matchesSearchTransfer(client, task, searchTransfer) ? searchTransfer : undefined}
              onInitialSearchConsumed={consumeSearch}
              autoFocus={index === active} close={paneActions[index]!.close} changed={taskChanged}
              expanded={zoomed === index} toggle={paneActions[index]!.toggle}
              onAttentionChange={reports[index]}
              openTask={paneActions[index]!.openTask} />
              : <div className="kb-workspace-empty">{id ? "当前列表已没有此任务，请重新选择。" : "选择一个任务，在这里继续对话。"}<small>各窗格独立输入、模型选择和审批；选择不会启动任务。</small></div>}
          </section>;
        })}
        {splits.handles}
      </div>
      {picker !== undefined && <TaskQuickSwitcher key={"pane:" + picker} client={client} tasks={tasks} currentId={slots[picker]}
        close={() => setPicker(undefined)} select={id => void select(picker, id)} />}
    </div>
  </dialog>;
}

