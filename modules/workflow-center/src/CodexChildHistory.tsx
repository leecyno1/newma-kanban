import { memo, useCallback, useEffect, useRef, useState } from "react";
import { LocalSessionError, type SourceLiveTextPage, type createLocalSessionClient } from "./local-session-client";
import { CodexChildComposer } from "./CodexChildComposer";
import { ConversationMarkdown } from "./ConversationMessage";
import { CopyText } from "./ConversationCopy";
import { SourceMessageText } from "./SourceMessageText";

type Client = ReturnType<typeof createLocalSessionClient>;
type Snapshot = Awaited<ReturnType<Client["readCodexChild"]>>;
const childStates: Record<string, string> = { running: "子任务运行中", attention: "子任务等待审批或输入，请在原端处理",
  idle: "子任务当前空闲", failed: "子任务发生错误", interrupted: "子任务已中断", unknown: "子任务状态待核验" };

function ChildAgentMessage({ text }: { text: string }) {
  const [showRaw, setShowRaw] = useState(false);
  return <><CopyText text={text} label="复制子会话回复" />
    <ConversationMarkdown text={text} />
    <details onToggle={event => setShowRaw(event.currentTarget.open)}><summary>查看原文</summary>{showRaw && <pre>{text}</pre>}</details>
  </>;
}

type ReadChildText = (id: string, reference: string, signal: AbortSignal, cursor?: string) => Promise<SourceLiveTextPage>;
type TextOpenChange = (id: string, open: boolean) => void;
function ChildTextReader({ id, reference, preview, role, readText, onTextOpen }: {
  id: string; reference: string; preview: string; role: string; readText: ReadChildText; onTextOpen: TextOpenChange;
}) {
  const read = useCallback((messageId: string, signal: AbortSignal, cursor?: string) => readText(messageId, reference, signal, cursor), [readText, reference]);
  const onOpenChange = useCallback((open: boolean) => onTextOpen(id, open), [id, onTextOpen]);
  return <SourceMessageText messageId={id} preview={preview} role={role} read={read} onOpenChange={onOpenChange} />;
}
const ChildMessages = memo(function ChildMessages({ messages, readText, onTextOpen }: {
  messages: Snapshot["messages"]; readText?: ReadChildText; onTextOpen: TextOpenChange;
}) {
  return <div>{messages.map((message, index) => <div key={message.id || index}>
    <small>{message.role === "user" ? "任务" : "Agent"}{message.truncated ? " · 内容已截断" : ""}</small>
    {message.truncated && message.id && message.textCursor && readText && <ChildTextReader
      id={message.id} reference={message.textCursor} preview={message.text} role={message.role} readText={readText} onTextOpen={onTextOpen} />}
    {message.role === "user" ? <pre>{message.text}</pre> : <ChildAgentMessage text={message.text} />}
  </div>)}</div>;
});

type Props = {
  client: Client; taskId: string; runId: string; itemId: string; childId: string;
  canAutoRefresh?: boolean; parentEnded?: boolean;
};
export function CodexChildHistory(props: Props) {
  return <ChildSnapshot key={JSON.stringify([props.taskId, props.runId, props.itemId, props.childId])} {...props} />;
}
function ChildSnapshot({ client, taskId, runId, itemId, childId, canAutoRefresh = false, parentEnded = false }: Props) {
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [earlier, setEarlier] = useState<{ cursor: string; snapshot: Snapshot }[]>([]);
  const [retryCursor, setRetryCursor] = useState<string>();
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(false);
  const [auto, setAuto] = useState(false);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [interacting, setInteracting] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [readingText, setReadingText] = useState(false);
  const textReaders = useRef(new Set<string>());
  const onTextOpen = useCallback<TextOpenChange>((id, open) => {
    if (open) textReaders.current.add(id); else textReaders.current.delete(id);
    setReadingText(textReaders.current.size > 0);
  }, []);
  const readText = useCallback<ReadChildText>((id, reference, signal, cursor) =>
    client.readCodexChildText(taskId, runId, itemId, childId, id, cursor || reference, signal), [client, taskId, runId, itemId, childId]);
  const history = useRef<HTMLDivElement>(null);
  const active = useRef<AbortController | null>(null);
  const automaticRead = useRef(false);
  const timeout = useRef<number | undefined>(undefined);
  useEffect(() => {
    setOpen(false); setSnapshot(undefined); setEarlier([]); setRetryCursor(undefined); setStatus(""); setLoading(false); setAuto(false);
    textReaders.current.clear(); setReadingText(false);
    return () => { active.current?.abort(); active.current = null; window.clearTimeout(timeout.current); };
  }, [client, taskId, runId, itemId, childId]);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  function hasHistorySelection() {
    const selection = document.getSelection();
    return !!(history.current && selection && !selection.isCollapsed && selection.rangeCount
      && selection.getRangeAt(0).intersectsNode(history.current));
  }
  useEffect(() => {
    if (!open) return;
    const update = () => setSelecting(hasHistorySelection());
    update();
    document.addEventListener("selectionchange", update);
    return () => document.removeEventListener("selectionchange", update);
  }, [open]);
  useEffect(() => {
    if (!canAutoRefresh) setAuto(false);
    if ((!visible || !canAutoRefresh || interacting || selecting || readingText) && automaticRead.current && active.current) {
      active.current.abort(); active.current = null; automaticRead.current = false;
      window.clearTimeout(timeout.current); setLoading(false);
      setStatus(!visible ? "页面不可见，自动刷新已暂停" : !canAutoRefresh ? "执行状态已变化，显示上次快照" : "");
    }
  }, [visible, canAutoRefresh, interacting, selecting, readingText]);
  useEffect(() => {
    if (!auto || !open || !canAutoRefresh || !visible || interacting || selecting || readingText || loading || !snapshot) return;
    const timer = window.setTimeout(() => { if (!document.hidden) void read(true); }, 5000);
    return () => window.clearTimeout(timer);
  }, [auto, open, canAutoRefresh, visible, interacting, selecting, readingText, loading, snapshot, status]);

  function close() {
    active.current?.abort(); active.current = null; automaticRead.current = false;
    window.clearTimeout(timeout.current);
    setOpen(false); setSnapshot(undefined); setEarlier([]); setRetryCursor(undefined); setStatus(""); setLoading(false); setAuto(false); setSelecting(false);
    textReaders.current.clear(); setReadingText(false);
  }
  function toggleAuto() {
    if (auto && automaticRead.current && active.current) {
      active.current.abort(); active.current = null; automaticRead.current = false;
      window.clearTimeout(timeout.current); setLoading(false); setStatus("自动刷新已停止，显示上次快照");
    }
    setAuto(!auto);
  }
  async function read(automatic = false, cursor?: string) {
    if (active.current) return;
    if (automatic && (hasHistorySelection() || textReaders.current.size)) { setSelecting(hasHistorySelection()); return; }
    if (cursor) setAuto(false);
    setRetryCursor(cursor);
    window.clearTimeout(timeout.current);
    automaticRead.current = automatic;
    const controller = new AbortController(); active.current = controller;
    setOpen(true); setLoading(true); setStatus(cursor ? "正在读取较早记录…" : snapshot ? "正在刷新子会话…" : "正在读取子会话…");
    const timer = timeout.current = window.setTimeout(() => {
      if (active.current === controller) {
        active.current = null; automaticRead.current = false; controller.abort(); setLoading(false); setAuto(false); setStatus(cursor ? "较早记录读取超时，已保留现有记录；请重试" : snapshot ? "刷新超时，当前显示上次快照；请重试" : "读取超时，请重试");
      }
    }, 30000);
    try {
      const result = cursor
        ? await client.readCodexChild(taskId, runId, itemId, childId, controller.signal, cursor)
        : await client.readCodexChild(taskId, runId, itemId, childId, controller.signal);
      if (active.current !== controller) return;
      // Native selectionchange can follow the network response in a later task.
      if (automatic && (hasHistorySelection() || textReaders.current.size)) { setSelecting(hasHistorySelection()); setStatus(""); return; }
      if (cursor) {
        if (result.nextCursor === cursor || earlier.some(page => page.cursor === result.nextCursor)) throw new Error("历史位置未前进");
        setEarlier(pages => [{ cursor, snapshot: result }, ...pages]);
      } else { setSnapshot(result); setEarlier([]); }
      setStatus("");
    } catch (error) {
      if (active.current === controller) {
        setAuto(false);
        setStatus(cursor ? error instanceof LocalSessionError && error.status === 422 && error.message.startsWith("子会话历史")
          ? "较早记录的位置已变化，现有记录保留；请先刷新最新记录" : "较早记录读取失败，已保留现有记录；请重试"
          : snapshot ? "刷新失败，当前显示上次快照；请重试" : error instanceof LocalSessionError && error.status === 422 && error.message === "子会话尚未产生首条消息，请稍后重试" ? error.message : "子会话暂不可读，请重试");
      }
    } finally {
      window.clearTimeout(timer);
      if (active.current === controller) { active.current = null; automaticRead.current = false; setLoading(false); }
    }
  }
  const oldest = earlier.length ? earlier[0]!.snapshot : snapshot;
  const textReader = typeof client.readCodexChildText === "function" ? readText : undefined;
  return <section>
    {!open ? <button type="button" onClick={() => void read()}>查看子会话 {childId}</button> : <>
      <header><small>子会话 · 只读快照</small><button type="button" disabled={loading} onClick={() => void read()}>{earlier.length ? "回到最新并刷新" : "刷新子会话"}</button>
        {canAutoRefresh && <button type="button" disabled={!snapshot || !!earlier.length || loading && !auto} aria-pressed={auto} onClick={toggleAuto}>{auto ? "停止自动刷新" : "启用自动刷新"}</button>}
        <button type="button" onClick={close}>关闭子会话</button></header>
      {auto && <small>{readingText ? "正在阅读长消息，自动刷新已暂停" : selecting ? "正在选读，自动刷新已暂停" : "每次读取结束后间隔 5 秒刷新；页面隐藏、编辑或选读时暂停"}</small>}
      {earlier.length > 0 && <small>正在翻阅较早记录，自动刷新已暂停</small>}
      {status && <div role="status">{status}{status.includes("重试") && <button type="button" onClick={() => void read(false, retryCursor)}>重试</button>}</div>}
      {oldest?.nextCursor && <button type="button" disabled={loading} onClick={() => void read(false, oldest.nextCursor)}>读取更早记录</button>}
      {snapshot && <div ref={history}><small>{childStates[snapshot.state || "unknown"] || childStates.unknown} · 快照</small>
        {earlier.map(page => <ChildMessages key={page.cursor} messages={page.snapshot.messages} readText={textReader} onTextOpen={onTextOpen} />)}
        <ChildMessages messages={snapshot.messages} readText={textReader} onTextOpen={onTextOpen} />
        {!snapshot.messages.length && !earlier.some(page => page.snapshot.messages.length) && <small>没有可显示的文本</small>}
        {oldest?.hasMore && !oldest.nextCursor && <small>仅显示最近的部分记录</small>}</div>}
      {typeof client.childInputs === "function" && typeof client.appendChildInput === "function" &&
        <CodexChildComposer client={client} taskId={taskId} runId={runId} itemId={itemId} childId={childId} turnId={snapshot?.activeTurnId || ""}
          available={snapshot?.state === "running" && canAutoRefresh && !loading && !status} parentEnded={parentEnded} onInteractionChange={setInteracting} />}
    </>}
  </section>;
}
