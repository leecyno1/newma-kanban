import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type DragEvent, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import type { BoardTask, TaskAction, createLocalSessionClient } from "./local-session-client";
import { TASK_LANES, TOOL_NAMES, isOpenCodeSourceOffline } from "./task-board-model";
import type { AttentionReport } from "./ConversationAttention";
import type { HistoryLocation } from "./task-conversation-route";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useDialogDismissal } from "./dialog-dismissal";
import { loadConversationSurface, preparedConversationSurface } from "./conversation-surface-loader";
import { captureSurfaceFocus } from "./conversation-surface-focus";
import { useTaskNavigation } from "./task-navigation";
import { useConversationWindow } from "./conversation-window";
import { matchesSearchTransfer, type ConversationSearchTransfer } from "./conversation-search-transfer";
import { createConversationHistory } from "./conversation-history-reader";
import { prefersNativeConversation } from "./conversation-view-preference";
import { prepareConversationDependencies } from "./conversation-preload";

export type TaskConversationProps = {
  task?: BoardTask; client: ReturnType<typeof createLocalSessionClient>;
  close: () => void; adjacent?: (step: number) => void; changed: (expectedRunId?: string) => Promise<void>;
  organize: (tasks: BoardTask[], action: TaskAction) => Promise<void>;
  edit?: (task: BoardTask) => void;
  notice: string; writing: boolean; available?: boolean; autoFocus?: boolean;
  openWorkspace?: (search?: ConversationSearchTransfer) => void;
  initialSearch?: ConversationSearchTransfer; onInitialSearchConsumed?: () => void;
  panelExpansion?: { expanded: boolean; toggle: () => void };
  onAttentionChange?: AttentionReport;
  presentation?: "dialog" | "panel"; motion?: "pointer" | "instant";
  openTask?: (id: string) => void; tasks?: BoardTask[];
  historyTarget?: HistoryLocation & { requestId?: string };
  returnFocusTarget?: (taskId: string, origin: HTMLElement | null) => HTMLElement | null;
};
type Handlers = { keyDown: (event: KeyboardEvent) => void; cancel: () => void; opened: () => void; drop: (event: DragEvent) => string | undefined; retain: () => boolean };
export type ConversationSurfaceControl = {
  active: boolean;
  element: HTMLElement | null; origin: RefObject<HTMLElement | null>;
  dialog: RefObject<HTMLDialogElement | null>; panel: RefObject<HTMLElement | null>;
  closeButton: RefObject<HTMLButtonElement | null>; handlers: RefObject<Handlers | undefined>;
  ime: ReturnType<typeof useImeKeyboardGuard>; dismiss: (pointer?: boolean) => void;
  clearBackdrop: () => void;
  restoreFocus: () => boolean;
  dropNotice: string; setDropNotice: (value: string) => void;
  expanded: boolean; setExpanded: Dispatch<SetStateAction<boolean>>;
  searchOpen: boolean; setSearchOpen: Dispatch<SetStateAction<boolean>>;
  navigation: ReturnType<typeof useTaskNavigation>;
  resize?: ReturnType<typeof useConversationWindow>["handles"];
  cancelResize: () => boolean;
};

function surfaceKeyDownCapture(surface: ConversationSurfaceControl, event: KeyboardEvent<HTMLElement>) {
  surface.ime.bind.onKeyDownCapture?.(event);
  if (surface.active && event.key === "Escape" && isPlainKey(event) && !surface.ime.isComposingKey(event) && surface.cancelResize()) {
    event.preventDefault(); event.stopPropagation();
  }
}

function surfaceKeyDown(surface: ConversationSurfaceControl, event: KeyboardEvent) {
  if (!surface.active) return;
  if (surface.handlers.current) {
    surface.handlers.current.keyDown(event);
    // Let the workspace own F6 after local controls, not the embedded host.
    if (!event.defaultPrevented && event.key === "F6" && !event.ctrlKey && !event.metaKey && !event.altKey
      && !surface.ime.isComposingKey(event) && surface.panel.current?.closest(".kb-workspace-dialog")) return;
    containComposerKey(event); return;
  }
  if (!event.defaultPrevented && event.key === "Escape" && isPlainKey(event) && !surface.ime.isComposingKey(event)) {
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) surface.dismiss();
  }
}

// Run local handlers first; keep typing and native editing inside the composer.
// Stopping propagation never cancels the browser's text/clipboard defaults.
function containComposerInput(event: SyntheticEvent) {
  const input = event.target;
  if (input instanceof HTMLTextAreaElement && (input.hasAttribute("data-kb-composer") || input.getAttribute("aria-label") === "补充需求"))
    event.stopPropagation();
}
function containComposerKey(event: KeyboardEvent) {
  const command = event.ctrlKey !== event.metaKey && !event.altKey;
  const editing = command && (["a", "c", "x", "v", "z", "y"].includes(event.key.toLowerCase())
    || ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Backspace", "Delete"].includes(event.key));
  if (event.defaultPrevented || editing || ["Meta", "Control", "Alt", "Shift"].includes(event.key)
    || !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== "Tab" && event.key !== "Escape")
    containComposerInput(event);
}

function fileDrag(event: DragEvent) {
  return !!event.dataTransfer.files.length || event.dataTransfer.types.includes("Files");
}
function surfaceDragOver(event: DragEvent) { if (fileDrag(event)) event.preventDefault(); }
function surfaceDrop(surface: ConversationSurfaceControl, event: DragEvent) {
  if (!surface.active) return;
  if (event.defaultPrevented || !fileDrag(event)) return;
  event.preventDefault();
  surface.setDropNotice(surface.handlers.current ? surface.handlers.current.drop(event) || ""
    : "对话仍在准备，文件尚未添加；请等待界面就绪后重新拖入。");
}

/** Keep conversation state above dialog/panel DOM changes, including newma's right-side presentation. */
export function ConversationPortal({ surface, children }: { surface: ConversationSurfaceControl; children: ReactNode }) {
  return surface.element && createPortal(<div {...surface.ime.bind} hidden={!surface.active} inert={!surface.active}
    style={{ display: surface.active ? "contents" : "none" }}
    onKeyDownCapture={event => surfaceKeyDownCapture(surface, event)}
    onClickCapture={event => { if (!surface.active) { event.preventDefault(); event.stopPropagation(); } }}
    onPointerDownCapture={surface.clearBackdrop} onPointerUpCapture={surface.clearBackdrop} onPointerCancelCapture={surface.clearBackdrop}
    onDragOver={surfaceDragOver} onDrop={event => surfaceDrop(surface, event)}
    onKeyUp={containComposerKey} onKeyPress={containComposerKey}
    onInput={containComposerInput} onBeforeInput={containComposerInput}
    onKeyDown={event => surfaceKeyDown(surface, event)}>{children}
    {surface.dropNotice && <div className="kb-composer-bottom"><small role="status">{surface.dropNotice}</small>
      <button type="button" aria-label="关闭文件提示" onClick={() => surface.setDropNotice("")}>×</button></div>}
    {surface.resize && <button type="button" className="kb-dialog-resize" aria-label="调整对话窗口大小"
      title="拖动调整大小 · Esc取消调整 · 方向键40像素，Shift+方向键10像素 · 双击或Home恢复默认"
      {...surface.resize}>↘</button>}
  </div>, surface.element);
}

class ConversationLoadBoundary extends Component<{ children: ReactNode; fallback: ReactNode; onError?: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError?.(); }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function Content({ surface, ...props }: TaskConversationProps & { surface: ConversationSurfaceControl }) {
  const [Renderer, setRenderer] = useState(() => preparedConversationSurface());
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const loadFailed = useRef(false);
  const [history] = useState(() => props.task?.sessionId && !props.task.nativeSource && !isOpenCodeSourceOffline(props.task)
    ? createConversationHistory(props.client, props.task.sessionId) : undefined);
  useEffect(() => {
    if (Renderer || failed || !surface.active) return;
    let active = true;
    void loadConversationSurface().then(module => {
      if (active) setRenderer(() => module.default);
    }, () => {
      if (!active) return;
      loadFailed.current = true; history?.stop(); setFailed(true);
    });
    if (props.task) prepareConversationDependencies(props.task, props.client);
    return () => { active = false; };
  }, [Renderer, failed, surface.active, attempt, props.task, props.client]);
  useEffect(() => {
    if (!loadFailed.current && surface.active && props.available !== false && props.task && !prefersNativeConversation(props.client, props.task.id)) history?.prepare();
    return () => history?.stop();
  }, [history, surface.active, attempt]);
  const retry = () => {
    loadFailed.current = false;
    setFailed(false);
    setRenderer(() => preparedConversationSurface());
    setAttempt(value => value + 1);
  };
  // The shell already provides immediate feedback. Commit ready code directly
  // rather than waiting for Suspense's fallback retry throttle on first open.
  // Failed downloads/rendering still require an explicit retry.
  return <ConversationLoadBoundary key={attempt} onError={() => { loadFailed.current = true; history?.stop(); }} fallback={<ConversationPortal surface={surface}><Loading task={props.task!} surface={surface} retry={retry} /></ConversationPortal>}>
    {Renderer ? <Renderer {...props} surface={surface} initialHistory={history} />
      : <ConversationPortal surface={surface}><Loading task={props.task!} surface={surface} retry={failed ? retry : undefined} /></ConversationPortal>}
  </ConversationLoadBoundary>;
}

function Loading({ task, surface, retry }: { task: BoardTask; surface: ConversationSurfaceControl; retry?: () => void }) {
  return <>
    <header className="kb-chat-head"><div><small>{TOOL_NAMES[task.tool] || task.tool} · 任务对话</small><h2>{task.title}</h2></div>
      <div className="kb-dialog-controls"><button ref={surface.closeButton} type="button" aria-label="关闭对话"
        onClick={event => surface.dismiss(event.detail > 0)}>×</button></div></header>
    <div className="kb-chat-context"><span>{task.project || "未分组"}</span><span>{TASK_LANES.find(lane => lane.id === task.lane)?.title}</span></div>
    <div className="kb-chat-body" data-kb-conversation-loading><div className="kb-messages">
      <p className="kb-muted" role={retry ? "alert" : "status"}>{retry ? "对话界面暂未载入，未发送新消息。" : "正在准备对话…"}</p>
      {retry && <button type="button" onClick={retry}>重新加载对话界面</button>}
    </div></div>
  </>;
}

export function TaskConversation(props: TaskConversationProps) {
  const database = props.client.draftScope?.();
  const [scope, setScope] = useState({ client: props.client, database, version: 0 });
  if (scope.client !== props.client || scope.database !== database) setScope({ client: props.client, database, version: scope.version + 1 });
  return <ConversationFrame key={scope.version} {...props} />;
}

/** A stable surface opens immediately; optional UI code never replaces the dialog itself. */
function ConversationFrame(props: TaskConversationProps) {
  const { task, close, presentation = "dialog", motion = "instant", returnFocusTarget } = props;
  const navigation = useTaskNavigation(task?.id, props.openTask);
  const dialog = useRef<HTMLDialogElement>(null), panel = useRef<HTMLElement>(null), closeButton = useRef<HTMLButtonElement>(null);
  const handlers = useRef<Handlers | undefined>(undefined), ime = useImeKeyboardGuard(task?.id);
  // One warm slot only. Incomplete lazy surfaces still unmount on close, so
  // code arriving late cannot begin reading a card that was never ready.
  const [slot, setSlot] = useState({ task, open: !!task, retained: false });
  if (task && task !== slot.task || !!task !== slot.open || !task && slot.retained && props.available === false)
    setSlot({ task: task || slot.task, open: !!task,
      retained: !task && props.available !== false && !!handlers.current?.retain() });
  const contentTask = task || (props.available !== false && slot.retained ? slot.task : undefined);
  const [expanded, setExpanded] = useState(false);
  const windowSize = useConversationWindow(dialog, !!task && presentation === "dialog" && !expanded, task?.id);
  const [searchOpen, setSearchOpen] = useState(() => matchesSearchTransfer(props.client, task, props.initialSearch));
  const [dropNotice, setDropNotice] = useState("");
  useLayoutEffect(() => { setDropNotice(""); }, [task?.id]);
  const dismiss = useDialogDismissal(dialog, task ? `${presentation}:${task.id}` : undefined, close);
  const origin = useRef<HTMLElement | null>(null), lastTask = useRef("");
  const visible = useRef(false);
  const movedFocus = useRef<{ taskId: string; restore: () => boolean } | undefined>(undefined);
  // One portal target survives both presentation changes and closing/reopening.
  // Prepared content can commit before showModal without a blank first render.
  const [element] = useState(() => {
    const node = document.createElement("div"); node.style.display = "contents"; node.dataset.kbConversationSurface = ""; return node;
  });
  const bindSurface = useCallback((node: HTMLElement | null) => {
    if (!node) {
      const restore = captureSurfaceFocus(element);
      movedFocus.current = restore ? { taskId: lastTask.current, restore } : undefined;
    }
    dialog.current = node instanceof HTMLDialogElement ? node : null; panel.current = node;
    if (node) {
      node.appendChild(element);
      // Moving a stable DOM subtree preserves components, but browser Ranges
      // still collapse. Refresh matching text without remounting the history.
      element.dispatchEvent(new Event("kb:conversation-reparented"));
    }
  }, [element]);
  const press = useRef<{ pointerId: number; completed: boolean } | undefined>(undefined);
  const surface: ConversationSurfaceControl = { active: !!task, element, origin, dialog, panel, closeButton, handlers, ime, dismiss, expanded, setExpanded, searchOpen, setSearchOpen, navigation,
    resize: presentation === "dialog" && !expanded ? windowSize.handles : undefined,
    cancelResize: windowSize.cancelResize,
    clearBackdrop: () => { press.current = undefined; }, dropNotice, setDropNotice,
    restoreFocus: () => {
      const saved = movedFocus.current; movedFocus.current = undefined;
      return !!saved && saved.taskId === task?.id && saved.restore();
    } };
  useLayoutEffect(() => {
    press.current = undefined;
    if (task && !visible.current && document.activeElement instanceof HTMLElement && !element.contains(document.activeElement))
      origin.current = document.activeElement;
    visible.current = !!task;
    if (task) lastTask.current = task.id;
    if (presentation !== "dialog") return;
    if (task && !dialog.current?.open) {
      dialog.current?.showModal();
      if (handlers.current) handlers.current.opened(); else surface.restoreFocus();
    }
    if (!task && dialog.current?.open) {
      dialog.current.close();
      const target = returnFocusTarget?.(lastTask.current, origin.current) || origin.current;
      if (target?.isConnected) target.focus({ preventScroll: true });
    }
  }, [task?.id, presentation]);
  const content = contentTask && <Content key={JSON.stringify([contentTask.id, contentTask.sessionId, !!contentTask.nativeSource, isOpenCodeSourceOffline(contentTask)])}
    {...props} task={contentTask} surface={surface} />;
  const keyDown = (event: KeyboardEvent) => surfaceKeyDown(surface, event);
  if (presentation === "panel") return <><section {...ime.bind} ref={bindSurface} style={task ? undefined : { display: "none" }} className="kb-conversation-panel" role="region" aria-label="任务对话" onKeyDown={keyDown}
    onDragOver={surfaceDragOver} onDrop={event => surfaceDrop(surface, event)} />{content}</>;
  function outside(event: { target: EventTarget; currentTarget: HTMLDialogElement; clientX: number; clientY: number }) {
    if (event.target !== event.currentTarget) return false;
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
  }
  return <><dialog {...ime.bind} ref={bindSurface} style={windowSize.style} data-kb-open-motion={motion} className={`kb-dialog kb-chat-dialog${expanded ? " kb-chat-expanded" : ""}`}
    aria-label="任务对话" onKeyDownCapture={event => surfaceKeyDownCapture(surface, event)} onKeyDown={keyDown} onCancel={event => {
      event.preventDefault(); if (ime.isComposing()) return;
      if (windowSize.cancelResize()) return;
      if (handlers.current) handlers.current.cancel(); else dismiss();
    }} onDragOver={surfaceDragOver} onDrop={event => surfaceDrop(surface, event)} onPointerDownCapture={event => {
      press.current = event.isPrimary && event.button === 0 && outside(event) ? { pointerId: event.pointerId, completed: false } : undefined;
    }} onPointerUpCapture={event => {
      const start = press.current;
      if (start && event.isPrimary && event.button === 0 && start.pointerId === event.pointerId && outside(event)) start.completed = true;
      else press.current = undefined;
    }} onPointerCancelCapture={() => { press.current = undefined; }} onClick={event => {
      const start = press.current; press.current = undefined;
      if (start?.completed && event.button === 0 && event.detail > 0 && !event.defaultPrevented && !ime.isComposing() && outside(event)) dismiss(true);
    }} />{content}</>;
}
