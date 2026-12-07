import { useEffect, useMemo, useRef, useState } from "react";
import { ConversationMarkdown } from "./ConversationMessage";
import { createLocalSessionClient, type StatuslineHistory } from "./local-session-client";
import "./task-board.css";

export function StatuslineHistoryPage() {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const locationChanged = () => setHash(window.location.hash);
    window.addEventListener("hashchange", locationChanged);
    locationChanged();
    return () => window.removeEventListener("hashchange", locationChanged);
  }, []);
  return <HistoryView key={hash} hash={hash} />;
}

function HistoryView({ hash }: { hash: string }) {
  const location = new URLSearchParams(hash.slice(1));
  const tool = location.get("tool");
  const session = location.get("session") || "";
  const scope = location.get("scope") || "";
  const valid = (tool === "codex" || tool === "claude") && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(session)
    && /^[0-9a-f]{64}$/.test(scope);
  const client = useMemo(createLocalSessionClient, []);
  const pending = useRef<AbortController | null>(null);
  const [history, setHistory] = useState<StatuslineHistory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => pending.current?.abort(), []);

  async function read(before?: string) {
    if (!valid || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    if (!before) setHistory(undefined);
    try {
      if (!before) await client.connect(controller.signal);
      const page = await client.statuslineHistory(tool, session, scope, controller.signal, before);
      if (controller.signal.aborted || window.location.hash !== hash) return;
      setHistory(previous => before && previous ? { ...page, messages: [...page.messages, ...previous.messages] } : page);
    } catch (reason) {
      if (controller.signal.aborted || window.location.hash !== hash) return;
      setHistory(undefined);
      setError(reason instanceof Error ? reason.message : "原会话读取失败");
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <main className="kb kb-conversation-page">
    <nav className="kb-conversation-toolbar" aria-label="只读会话"><span>看板 · 本地原会话（只读）</span>
      {valid && <button disabled={busy} onClick={() => void read()}>{busy ? "读取中…" : history ? "刷新" : "连接本机"}</button>}
    </nav>
    {(!valid || error) && <p className="kb-notice" role="alert">{error || "状态栏链接无效，请从当前会话重新打开"}</p>}
    {valid && !history && !error && !busy && <p className="kb-conversation-empty">连接后可查看当前会话的原始记录。</p>}
    {history && <section className="kb-conversation-panel">
      <header className="kb-chat-head"><div><small>{history.toolName}</small><h2>{history.title}</h2></div></header>
      <div className="kb-messages">
        {history.nextCursor && <button disabled={busy} onClick={() => void read(history.nextCursor!)}>加载更早记录</button>}
        {!history.messages.length && <p className="kb-notice">{history.historyNote}</p>}
        {history.messages.map((message, index) => <article key={history.messages.length - index} className={`kb-message ${message.role === "user" ? "user" : "assistant"}`}>
          <header><small>{message.role === "user" ? "用户" : message.role === "assistant" ? "助手" : "记录"}{message.truncated ? " · 片段" : ""}</small></header>
          {message.role === "assistant" ? <ConversationMarkdown text={message.text} /> : <p>{message.text}</p>}
        </article>)}
      </div>
    </section>}
  </main>;
}
