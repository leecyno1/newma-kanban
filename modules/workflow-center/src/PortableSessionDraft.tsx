import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import type { useSessionComposer } from "./session-composer";
import { isLegacyOpenCodeCard } from "./task-board-model";
import { dshMarkKeys } from "./dsh-mark-keys.mjs";
import { CopyText } from "./ConversationCopy";

type Props = { task: BoardTask; client: ReturnType<typeof createLocalSessionClient>; composer: ReturnType<typeof useSessionComposer> };
const format = "newma.session-draft.v1";

function readDraft(raw: string, task: BoardTask) {
  if (!raw.trim()) return {};
  try {
    const data = JSON.parse(raw);
    if (data?.format !== format || typeof data.source !== "string" || typeof data.text !== "string"
      || !data.text.trim() || data.text.length > 16000) return { error: "草稿格式不正确或正文超过 16000 字。" };
    const source = dshMarkKeys(task.tool, data.source).at(-1);
    if (!source || source !== dshMarkKeys(task.tool, task.sessionId).at(-1)) return { error: "工具或原生会话 ID 与当前卡不一致。" };
    return { source: data.source as string, text: data.text as string };
  } catch { return { error: "请粘贴从原设备复制的完整草稿副本。" }; }
}

function pending(task: BoardTask) {
  return ["running", "unconfirmed"].includes(task.session?.lastReply?.status || "");
}

export function PortableSessionDraft(props: Props) {
  const [open, setOpen] = useState(false);
  return <section className="kb-source-review" aria-label="跨设备草稿">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>跨设备接续草稿</button>
    {open && <DraftTransfer {...props} />}
  </section>;
}

function DraftTransfer({ task, client, composer }: Props) {
  const [raw, setRaw] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const exportField = useRef<HTMLTextAreaElement>(null);
  const controller = useRef<AbortController | null>(null);
  const scope = client.draftScope();
  const draft = useMemo(() => readDraft(raw, task), [raw, task.tool, task.sessionId]);
  const text = pending(task) ? undefined : composer.transferableText();
  const exported = text?.trim() && text.length <= 16000 ? JSON.stringify({ format, source: task.sessionId, text }) : "";
  const canReceive = task.disposition === "active" && !isLegacyOpenCodeCard(task) && text === "";
  useLayoutEffect(() => () => controller.current?.abort(), []);

  async function save() {
    if (!draft.text || !canReceive || !scope || scope !== client.draftScope() || controller.current) return;
    const request = new AbortController(); controller.current = request;
    setBusy(true); setNotice("");
    try {
      const fresh = await client.task(task.id, request.signal);
      if (request.signal.aborted || scope !== client.draftScope()) return;
      if (fresh.id !== task.id || fresh.sessionId !== task.sessionId || fresh.revision !== task.revision || fresh.tool !== task.tool
        || fresh.source !== "session" || fresh.nativeSource || fresh.disposition !== "active" || pending(fresh)) {
        setNotice("当前卡状态已变化，请刷新后重新核对。"); return;
      }
      if (!composer.copyIntoEmpty(draft.text)) {
        setNotice("未保存，请核对当前草稿、投递状态和本标签页存储。"); return;
      }
      setRaw(""); setNotice("已保存到当前卡的草稿，发送前仍可编辑。");
    } catch {
      if (!request.signal.aborted) setNotice("无法核对当前卡，请刷新后重试。");
    } finally {
      if (!request.signal.aborted) setBusy(false);
      if (controller.current === request) controller.current = null;
    }
  }

  return <div className="kb-draft-transfer">
    {exported && <>
      <label>传到另一设备的草稿副本<textarea ref={exportField} readOnly value={exported} onFocus={e => e.target.select()} /></label>
      <CopyText text={exported} label="复制跨设备草稿" buttonText="复制草稿副本" selectionFallback={exportField} />
      <p>在另一设备打开对应卡片，在「跨设备接续草稿」中粘贴副本。</p>
    </>}
    {canReceive ? <>
      <label>粘贴另一设备的草稿副本<textarea value={raw} disabled={busy} onChange={e => { setRaw(e.target.value); setNotice(""); }} /></label>
      {draft.error && <p role="status">{draft.error}</p>}
      {draft.text && <>
        <p>来源 {draft.source}</p><p>目标 {task.title} · {task.project || "未分组"} · {task.sessionId}</p>
        <pre aria-label="待接续的草稿正文">{draft.text}</pre>
        <button type="button" disabled={busy} onClick={() => void save()}>确认保存到当前卡的空草稿</button>
      </>}
    </> : <p>{text === undefined ? "请先核验当前投递状态。" : text ? "当前卡已有草稿。接收副本需要空草稿。" : "请选择有明确来源的活动卡接收草稿。"}</p>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
