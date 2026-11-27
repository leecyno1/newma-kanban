import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createLocalSessionClient, type BoardTask, type TaskAction } from "./local-session-client";
import { conversationTaskId, conversationHistoryLocation } from "./task-conversation-route";
import { notifyConversationPanel, conversationPanelVisibility } from "./local-board-host";
import { TaskConversation } from "./TaskConversation";
import { temporaryReadFailure } from "./local-read-failure";
import { confirmedRunInTask } from "./run-sync";
import { sameSnapshotValue } from "./snapshot-equality";
import "./task-board.css";

/** A presentation-only entry. CLI execution and approval remain owned by the existing connector. */
export function LocalConversationPage() {
  const client = useMemo(createLocalSessionClient, []);
  // A new open request must refresh even when it selects the same task again.
  const [selection, setSelection] = useState(() => ({ id: conversationTaskId(window.location.hash), history: conversationHistoryLocation(window.location.hash), request: 0 }));
  const taskId = selection.id;
  const [panelSelection, setPanelSelection] = useState(() => window.location.hash);
  const [panelVisible, setPanelVisible] = useState(true);
  const [task, setTask] = useState<BoardTask>();
  const [snapshotFresh, setSnapshotFresh] = useState(false);
  const freshRef = useRef(false);
  const setFresh = useCallback((value: boolean) => { freshRef.current = value; setSnapshotFresh(value); }, []);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [writing, setWriting] = useState(false);
  const selected = useRef(taskId); selected.current = taskId;
  const pending = useRef<AbortController | undefined>(undefined);
  const liveTask = useRef<string | undefined>(undefined);
  const alive = useRef(true);
  const connectingRef = useRef(false);
  const connectedRef = useRef(false);
  const autoConnectAttempted = useRef(false);
  const writePending = useRef(false);
  const cache = useRef(new Map<string, BoardTask>());

  const refresh = useCallback(async (afterWrite = false) => {
    const id = selected.current;
    if (!id || (writePending.current && !afterWrite)) return;
    pending.current?.abort();
    const controller = new AbortController(); pending.current = controller;
    let timedOut = false, timer: number | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => {
          if (!controller.signal.aborted) { timedOut = true; controller.abort(); }
          reject(new Error("任务读取超时，请刷新重试"));
        }, 20000);
      });
      const result = await Promise.race([client.task(id, controller.signal), timeout]);
      if (controller.signal.aborted || !alive.current || selected.current !== id) return;
      if (result.id !== id) { cache.current.delete(id); setTask(undefined); throw new Error("返回的任务与所选卡片不一致"); }
      cache.current.set(id, result);
      if (cache.current.size > 24) cache.current.delete(cache.current.keys().next().value!);
      setTask(result); setFresh(true); setError("");
      return result;
    } catch (reason) {
      if ((!controller.signal.aborted || timedOut) && alive.current && selected.current === id) {
        setFresh(false); setError(timedOut ? "任务读取超时，请刷新重试" : reason instanceof Error ? reason.message : "读取失败，请重试");
        if (!timedOut && !temporaryReadFailure(reason)) {
          cache.current.delete(id); setTask(undefined);
          const status = (reason as { status?: number }).status;
          if (status === 401 || status === 403) { cache.current.clear(); connectedRef.current = false; setConnected(false); }
        }
      }
    } finally {
      window.clearTimeout(timer);
      if (pending.current === controller) pending.current = undefined;
    }
  }, [client, setFresh]);
  const refreshConversation = useCallback(async (expectedRunId?: string) => {
    const id = selected.current;
    const result = await refresh();
    if (!result || (expectedRunId && (selected.current !== id || !(await confirmedRunInTask(client, result, expectedRunId)) || selected.current !== id)))
      throw Error("本卡状态尚未同步");
  }, [refresh]);

  const connect = useCallback(async () => {
    if (connectingRef.current || connectedRef.current) return;
    connectingRef.current = true; setConnecting(true); setError("");
    try { await client.connect(); if (alive.current) { connectedRef.current = true; setConnected(true); } }
    catch (reason) { if (alive.current) setError(reason instanceof Error ? reason.message : "本地连接失败"); }
    finally { connectingRef.current = false; if (alive.current) setConnecting(false); }
  }, [client]);

  useEffect(() => {
    alive.current = true;
    const select = () => {
      const id = conversationTaskId(window.location.hash);
      selected.current = id; pending.current?.abort();
      setSelection(previous => ({ id, history: conversationHistoryLocation(window.location.hash), request: previous.request + 1 })); setTask(cache.current.get(id)); setFresh(false); setError(""); setNotice("");
      setPanelSelection(window.location.hash);
    };
    window.addEventListener("hashchange", select);
    const visibility = (event: MessageEvent) => {
      const visible = conversationPanelVisibility(event);
      if (visible !== undefined) {
        setPanelVisible(visible);
        if (!visible) setFresh(false);
        else if (!autoConnectAttempted.current) { autoConnectAttempted.current = true; void connect(); }
      }
    };
    window.addEventListener("message", visibility);
    return () => { alive.current = false; pending.current?.abort(); window.removeEventListener("hashchange", select); window.removeEventListener("message", visibility); };
  }, [connect, setFresh]);
  useEffect(() => { notifyConversationPanel("ready"); }, [panelSelection]);
  useEffect(() => {
    if (!connected || !taskId || !panelVisible) return;
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden && !pending.current && !writePending.current && !(liveTask.current === taskId && freshRef.current)) void refresh();
    }, 10000);
    return () => { window.clearInterval(timer); pending.current?.abort(); };
  }, [selection, connected, panelVisible, refresh]);

  useEffect(() => {
    if (!connected || !taskId || !panelVisible || typeof client.watchTask !== "function") return;
    let controller: AbortController | undefined;
    let last: BoardTask | undefined, timer: number | undefined, retry: number | undefined, watchdog: number | undefined, needsRefresh = false;
    let stopped = false;
    const flush = () => {
      timer = undefined;
      if (stopped || document.hidden || selected.current !== taskId || !needsRefresh) return;
      if (pending.current || writePending.current) { timer = window.setTimeout(flush, 100); return; }
      needsRefresh = false;
      void refresh();
    };
    const start = () => {
      window.clearTimeout(retry); window.clearTimeout(watchdog); controller?.abort();
      if (liveTask.current === taskId) liveTask.current = undefined;
      if (stopped || document.hidden) return;
      controller = new AbortController();
      const signal = controller.signal;
      last = undefined;
      const offline = () => {
        if (stopped || signal.aborted) return;
        if (liveTask.current === taskId) liveTask.current = undefined;
        controller?.abort(); window.clearTimeout(watchdog);
        retry = window.setTimeout(start, 30000);
      };
      const activity = () => {
        if (stopped || signal.aborted) return;
        window.clearTimeout(watchdog);
        watchdog = window.setTimeout(offline, 30000);
      };
      activity();
      void client.watchTask(taskId, row => {
        if (signal.aborted || selected.current !== taskId || row.id !== taskId) return;
        liveTask.current = taskId;
        if (sameSnapshotValue(last, row)) return;
        last = row; needsRefresh = true;
        if (timer === undefined) flush();
      }, signal, activity).then(offline, offline);
    };
    const visibility = () => {
      if (document.hidden) { if (liveTask.current === taskId) liveTask.current = undefined; controller?.abort(); window.clearTimeout(retry); window.clearTimeout(watchdog); window.clearTimeout(timer); timer = undefined; needsRefresh = false; }
      else { start(); if (!pending.current && !writePending.current) void refresh(); }
    };
    start(); document.addEventListener("visibilitychange", visibility);
    return () => { stopped = true; if (liveTask.current === taskId) liveTask.current = undefined; controller?.abort(); window.clearTimeout(timer); window.clearTimeout(retry); window.clearTimeout(watchdog); document.removeEventListener("visibilitychange", visibility); };
  }, [client, taskId, connected, panelVisible, refresh]);

  async function organize(tasks: BoardTask[], action: TaskAction) {
    if (writePending.current || !snapshotFresh) return;
    const id = selected.current;
    writePending.current = true; pending.current?.abort(); setFresh(false); setWriting(true);
    try {
      const result = await client.changeTasks(tasks.map(t => ({ id: t.id, revision: t.revision })), action);
      if (alive.current && selected.current === id) setNotice(result.skipped.length ? result.skipped[0]!.reason : "任务状态已更新");
      if (alive.current && selected.current === id) await refresh(true);
    } catch (reason) {
      if (alive.current && selected.current === id) setNotice((reason instanceof Error ? reason.message : "操作未确认") + "；请刷新核验，不自动重试");
    } finally {
      writePending.current = false;
      if (alive.current) { setWriting(false); if (selected.current !== id) void refresh(); }
    }
  }

  return <main className="kb kb-conversation-page">
    <nav className="kb-conversation-toolbar" aria-label="对话连接"><span>看板 · 本地原会话</span><button onClick={() => connected ? void refresh() : void connect()} disabled={connecting || writing}>{connecting ? "连接中…" : connected ? "刷新" : "连接本机"}</button></nav>
    {error && <p className="kb-notice" role="alert">{error}</p>}
    {!connected && <div className="kb-conversation-empty">点击“连接本机”后查看当前任务，不会自动发送消息。</div>}
    {connected && !task && !error && <div className="kb-conversation-empty">{taskId ? "正在读取原任务…" : "请选择一张任务卡片"}</div>}
    <TaskConversation task={connected && panelVisible ? task : undefined} client={client} presentation="panel" available={snapshotFresh}
      historyTarget={selection.history ? { ...selection.history, requestId: String(selection.request) } : undefined}
      openTask={id => {
        // The host owns the panel envelope/hash. Internal source/branch
        // navigation must not forge a new host request or lose hide/close events.
        selected.current = id; pending.current?.abort(); setSelection(previous => ({ id, history: undefined, request: previous.request + 1 })); setTask(cache.current.get(id)); setFresh(false); setError(""); setNotice("");
      }}
      close={() => { notifyConversationPanel("closed"); window.location.hash = ""; }} changed={refreshConversation} organize={organize} notice={notice} writing={writing} />
  </main>;
}
