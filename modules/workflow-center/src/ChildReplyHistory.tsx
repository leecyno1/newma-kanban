import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createChildReplyReplay } from "./child-reply-replay";
import { ConversationMarkdown } from "./ConversationMessage";
import { CopyText } from "./ConversationCopy";
import { childReplyAnchor, childReplySearchEvent, type ChildReplySearchRequest } from "./child-reply-search";
import type { createLocalSessionClient } from "./local-session-client";

type Client = ReturnType<typeof createLocalSessionClient>;
type Snapshot = ReturnType<ReturnType<typeof createChildReplyReplay>["result"]> & { client: Client; scope?: string; all?: boolean };
const PAGE_SIZE = 10;

export function ChildReplyHistory({ client, taskId, runId, itemId }: { client: Client; taskId: string; runId: string; itemId: string }) {
  const scope = client.draftScope?.();
  const [stored, setStored] = useState<Snapshot>();
  const snapshot = stored?.client === client && stored.scope === scope ? stored : undefined;
  const [offset, setOffset] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const flight = useRef<{ controller: AbortController; cancel: () => void } | undefined>(undefined);
  function stopRead() { const previous = flight.current; flight.current = undefined; previous?.cancel(); }
  useEffect(() => {
    setStored(undefined); setBusy(false); setError("");
    return stopRead;
  }, [client, scope, taskId, runId, itemId]);
  function close() {
    stopRead();
    setBusy(false); setStored(undefined); setError("");
  }
  function load(messageId?: string, signal?: AbortSignal) {
    if (signal?.aborted) return;
    const cached = messageId ? snapshot?.messages.findIndex(message => message.id === messageId) ?? -1 : -1;
    if (snapshot && cached >= 0) {
      setStored({ ...snapshot, all: cached >= snapshot.messages.length - 20 });
      setOffset(Math.floor(cached / PAGE_SIZE) * PAGE_SIZE); return;
    }
    if (flight.current && !messageId) return;
    stopRead();
    const controller = new AbortController(), replay = createChildReplyReplay(itemId);
    const cancel = () => { if (flight.current === request) { stopRead(); setBusy(false); } };
    const timer = setTimeout(() => {
      if (flight.current !== request) return;
      stopRead(); setBusy(false); setError("读取超时，请重试；没有执行新任务。");
    }, 15000);
    const request = { controller, cancel: () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); controller.abort(); } };
    signal?.addEventListener("abort", cancel, { once: true });
    flight.current = request; setBusy(true); setError("");
    function finish() {
      if (flight.current !== request) return;
      stopRead(); setBusy(false);
      if (client.draftScope?.() !== scope) return;
      const result = replay.result(), olderCount = Math.max(0, result.messages.length - 20);
      const position = messageId ? result.messages.findIndex(message => message.id === messageId) : -1;
      setStored({ ...result, client, scope, all: position >= olderCount || !messageId && olderCount === 0 });
      setOffset(position >= 0 ? Math.floor(position / PAGE_SIZE) * PAGE_SIZE : Math.max(0, olderCount - PAGE_SIZE));
      if (messageId && position < 0) setError("所选回复已不在本次记录窗口内，请重新搜索。");
    }
    function fail() {
      if (flight.current !== request) return;
      stopRead(); setBusy(false); setError("执行记录暂不可读或不连续，请重试；没有执行新任务。");
    }
    void client.watchRun(taskId, runId, 0, event => {
      if (flight.current !== request) return;
      try { replay.add(event); } catch { fail(); return; }
      if (["completed", "failed", "cancelled"].includes(event.type)) finish();
    }, controller.signal, finish, undefined, itemId).then(() => { if (flight.current === request) fail(); }).catch(fail);
  }
  const loadRef = useRef(load); loadRef.current = load;
  useLayoutEffect(() => {
    const element = root.current;
    const reveal = (event: Event) => {
      const { messageId, signal } = (event as CustomEvent<ChildReplySearchRequest>).detail;
      if (signal.aborted) return;
      event.preventDefault(); loadRef.current(messageId, signal);
    };
    element?.addEventListener(childReplySearchEvent, reveal);
    return () => element?.removeEventListener(childReplySearchEvent, reveal);
  }, []);
  const older = snapshot ? snapshot.all ? snapshot.messages : snapshot.messages.slice(0, -20) : [], page = older.slice(offset, offset + PAGE_SIZE);
  return <div ref={root} data-kb-child-history>
    {!snapshot && <><button type="button" disabled={busy} onClick={() => load()}>{busy ? "正在读取…" : "查看较早子任务回复"}</button><small>回复可能含敏感信息，仅在点击或搜索定位后读取。</small></>}
    {busy && <button type="button" onClick={close}>停止读取</button>}
    {error && <small role="status">{error}</small>}
    {snapshot && <section><header><small>读取时快照 · {older.length ? `${offset + 1}–${offset + page.length} / ${older.length} 条${snapshot.all ? "记录回复" : "较早回复"}` : "未找到更早的可识别回复"}{snapshot.incomplete ? " · 部分记录可能缺失" : ""} · 原工具可能未记录全部回复</small>
      <button type="button" aria-label="更早的子任务回复" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>更早</button>
      <button type="button" aria-label="更新的子任务回复" disabled={offset + PAGE_SIZE >= older.length} onClick={() => setOffset(Math.min(older.length - 1, offset + PAGE_SIZE))}>更新</button>
      <button type="button" onClick={close}>关闭历史回复</button></header>
      {page.map(message => <section key={message.id} data-kb-history-anchor={childReplyAnchor(itemId, message.id)}><header><small>子任务回复{message.truncated ? " · 前部可能缺失" : ""}</small><CopyText text={message.text} label="复制历史子任务回复" /></header><ConversationMarkdown text={message.text} /></section>)}
    </section>}
  </div>;
}
