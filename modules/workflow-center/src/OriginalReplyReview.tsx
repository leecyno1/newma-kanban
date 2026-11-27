import { useEffect, useRef, useState } from "react";
import type { ReplyReceipt, createLocalSessionClient } from "./local-session-client";

type Client = ReturnType<typeof createLocalSessionClient>;
export function OriginalReplyReview({ client, sessionId, identity, reviewed, label = "人工核验投递", missing }: {
  client: Client; sessionId: string; identity: { requestId: string } | { receiptId: string }; reviewed: (receipt: ReplyReceipt) => void; label?: string;
  missing?: { requestId: string; text: string; model: string };
}) {
  const [open, setOpen] = useState(false), [note, setNote] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const active = useRef(true), flight = useRef(false), input = useRef<HTMLTextAreaElement>(null), trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { if (open) input.current?.focus({ preventScroll: true }); }, [open]);
  function close() { setOpen(false); if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true }); }
  async function submit() {
    const value = note.trim();
    if (!value || flight.current) return;
    flight.current = true; setBusy(true); setError("");
    try {
      const receipt = missing ? await client.reviewMissingReply(sessionId, missing, value) : await client.reviewReply(sessionId, identity, value);
      if (!active.current) return;
      if (receipt.sessionId !== sessionId || receipt.status !== "reviewed" || receipt.reviewNote !== value || (missing && receipt.source !== "local-unreserved")
        || ("receiptId" in identity && receipt.id !== identity.receiptId)) throw Error("核验回执不匹配");
      reviewed(receipt); close();
    } catch (reason) {
      if (active.current) setError((reason instanceof Error ? reason.message : "核验结果待确认") + "；请重新读取，不会自动发送。");
    } finally { flight.current = false; if (active.current) setBusy(false); }
  }
  return <><button ref={trigger} type="button" onClick={() => setOpen(true)}>{label}</button>
    {open && <div role="group" data-kb-child-layer aria-label="人工核验原会话投递">
      <small>请先检查原会话及文件变更，并确认原任务不再运行。记录仅表示人工核验，系统仍无法确认是否送达；不会自动重发。</small>
      {missing && <small>服务端没有预留回执；核验后将记录本地请求标识，阻止相同标识的迟到请求执行。</small>}
      <label>核验记录<textarea ref={input} aria-label="核验记录" maxLength={500} disabled={busy} value={note} onChange={event => setNote(event.target.value)} /></label>
      <button type="button" disabled={busy || !note.trim()} onClick={() => void submit()}>确认已核验</button>
      <button type="button" data-kb-child-layer-close disabled={busy} onClick={close}>取消</button>
      {error && <small role="alert">{error}</small>}
    </div>}
  </>;
}
