import { useCallback, useEffect, useRef } from "react";
import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import { loadConversationMarkdown, loadStreamingMarkdown } from "./conversation-renderers";
import { loadConversationSurface } from "./conversation-surface-loader";
import { loadTaskExecution } from "./task-execution-loader";
import { loadTerminalView } from "./terminal-view-loader";
import { loadNativeTerminal } from "./native-terminal-loader";
import { prefersNativeConversation } from "./conversation-view-preference";

function renderer(task: BoardTask) {
  if (task.sessionId && !task.nativeSource) return loadConversationMarkdown;
  if (task.currentRun && ["completed", "failed", "cancelled"].includes(task.currentRun.status)) return loadConversationMarkdown;
  return task.nativeSource || task.branchSource || task.currentRun?.request?.adapter?.endsWith("-native")
    ? loadStreamingMarkdown : loadConversationMarkdown;
}

/** Code only: never fetch history, prewarm a CLI or send a task request. */
export function prepareConversationRenderer(task: BoardTask) {
  void renderer(task)().catch(() => { /* Optional preparation; normal opening still owns loading/errors. */ });
}

export function prepareNativeTerminal() {
  void loadNativeTerminal().catch(() => {});
  void loadTerminalView().catch(() => {});
}

/** Prepare child UI in parallel with the shell, including direct-link opens. Code only. */
export function prepareConversationDependencies(task: BoardTask, client: ReturnType<typeof createLocalSessionClient>) {
  if (document.hidden) return;
  if (!task.sessionId || task.nativeSource) void loadTaskExecution().catch(() => {});
  if (task.sessionId && !task.nativeSource && prefersNativeConversation(client, task.id)) prepareNativeTerminal();
  else prepareConversationRenderer(task);
}

/** Run on explicit activation as well as dwell, before mounting the selected view. */
export function prepareConversationCode(task: BoardTask, client: ReturnType<typeof createLocalSessionClient>) {
  if (document.hidden) return;
  void loadConversationSurface().catch(() => {});
  prepareConversationDependencies(task, client);
}

export function useConversationPreload(task: BoardTask | undefined, client: ReturnType<typeof createLocalSessionClient>, selected = false) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const load = task && renderer(task);
  const scope = client.draftScope?.();
  const cancel = useCallback(() => { clearTimeout(timer.current); timer.current = undefined; }, []);
  const prepareNow = useCallback(() => {
    cancel();
    if (task && client.draftScope?.() === scope) prepareConversationCode(task, client);
  }, [load, !!task?.sessionId, !!task?.nativeSource, task?.id, client, scope, cancel]);
  const prepare = useCallback(() => {
    cancel();
    if (load) timer.current = setTimeout(prepareNow, 180);
  }, [load, prepareNow, cancel]);
  useEffect(() => {
    if (selected) prepare();
    return cancel;
  }, [task?.id, selected, prepare, cancel]);
  return { prepare, prepareNow, cancel };
}
