import { useLayoutEffect, useRef, useState } from "react";
import { CopyText } from "./ConversationCopy";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";
import { isPlainKey } from "./conversation-keyboard";
import type { SourceLiveTextPage } from "./local-session-client";

export type ReadMessageText = (messageId: string, signal: AbortSignal, cursor?: string) => Promise<SourceLiveTextPage>;

/** Explicit, plain-text pages keep long native replies out of the initial render. */
export function SourceMessageText({ messageId, preview, role, read, onOpenChange }: {
  messageId: string; preview: string; role: string; read: ReadMessageText; onOpenChange?: (open: boolean) => void;
}) {
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null), seen = useRef(new Set<string>());
  const [opened, setOpened] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [page, setPage] = useState<SourceLiveTextPage>();
  const openChange = useRef(onOpenChange); openChange.current = onOpenChange;
  const cancel = () => { request.current?.abort(); request.current = null; };
  useLayoutEffect(() => {
    cancel(); setOpened(false); setLoading(false); setError(""); setPage(undefined); seen.current.clear(); openChange.current?.(false);
    return () => { cancel(); openChange.current?.(false); };
  }, [messageId, preview, role, read]);
  function close() {
    cancel(); setOpened(false); setLoading(false); setError(""); setPage(undefined); seen.current.clear();
    openChange.current?.(false);
    trigger.current?.focus({ preventScroll: true });
    return true;
  }
  useConversationLayerDismiss(root, opened, close);
  async function load(cursor?: string) {
    if (request.current) return;
    const controller = new AbortController(); request.current = controller;
    setLoading(true); setError("");
    const deadline = setTimeout(() => {
      if (request.current !== controller) return;
      cancel(); setLoading(false); setError("正文读取超时，请重试");
    }, 10000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const next = await read(messageId, controller.signal, cursor);
      if (controller.signal.aborted) return;
      if (next.messageId !== messageId || next.role !== role || !cursor && !next.text.startsWith(preview))
        throw Error("原正文已变化，请刷新对话后重新读取");
      if (next.nextCursor && (next.nextCursor === cursor || seen.current.has(next.nextCursor)))
        throw Error("正文分页未推进，请收起后重新读取");
      if (cursor) seen.current.add(cursor);
      setPage(previous => ({ ...next, text: cursor && previous ? previous.text + next.text : next.text }));
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "正文读取失败，请重试");
    } finally {
      clearTimeout(deadline);
      if (request.current === controller) { request.current = null; setLoading(false); }
    }
  }
  return <div ref={root} className="kb-source-text" data-kb-child-layer={opened || undefined} onKeyDown={event => {
    if (opened && event.key === "Escape" && isPlainKey(event) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) close();
    }
  }}>
    <button ref={trigger} type="button" aria-expanded={opened} data-kb-child-layer-close={opened || undefined}
      onClick={() => { if (opened) close(); else { openChange.current?.(true); setOpened(true); void load(); } }}>{opened ? "收起长消息正文" : "读取长消息正文"}</button>
    {opened && <div className="kb-source-text-reader" aria-label="长消息正文阅读器">
      <small role="status">{page ? `已读取 ${page.end} / ${page.totalCharacters} 字符 · ${page.nextCursor ? "尚未读完" : "正文已读完"}` : "按需读取原文，不发送消息"}</small>
      {page && <><pre tabIndex={0} aria-label="已读取的原端正文">{page.text}</pre>
        <CopyText text={page.text} label={page.nextCursor ? "复制已读取正文" : "复制完整正文"} buttonText={page.nextCursor ? "复制已读取正文" : "复制完整正文"} /></>}
      {loading ? <><small role="status">正在读取正文…</small><button type="button" onClick={() => { cancel(); setLoading(false); }}>停止读取</button></>
        : (!page || page.nextCursor) && <button type="button" onClick={() => void load(page?.nextCursor || undefined)}>{error ? "重试读取正文" : page ? "读取下一段正文" : "读取正文"}</button>}
      {error && <small role="alert" className="kb-inline-error">{error}</small>}
      <small className="kb-muted">仅为读取时的原文；收起后重新打开可重新核验。Esc 收起。</small>
    </div>}
  </div>;
}
