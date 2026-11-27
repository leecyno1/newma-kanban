import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TerminalAttachment } from "./local-session-client";

export type TerminalUpload = (file: File, signal: AbortSignal) => Promise<TerminalAttachment>;
type Item = { id: string; name: string; attachment?: TerminalAttachment; error?: string };
const ACCEPT = "image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.jsonl,.yaml,.yml,.toml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.sh,.sql,.rs,.go,.java,.c,.h,.cpp,.log";
const quoted = (value: string) => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function terminalAttachmentInput(items: TerminalAttachment[]) {
  return "请查看附件文件：" + items.map(item => `${quoted(item.name)} (${quoted(item.path)})`).join("；");
}

/** Stage snapshots first, then explicitly add references to the draft or CLI without Enter. */
export function useTerminalAttachments({ taskId, targetId, terminalId, upload, active, insert, compose }: {
  taskId: string; targetId: string; terminalId: string; upload?: TerminalUpload; active: boolean;
  insert: (text: string) => boolean;
  compose?: (text: string) => string | undefined;
}) {
  const [items, setItems] = useState<Item[]>([]), [busy, setBusy] = useState(false), [note, setNote] = useState("");
  const picker = useRef<HTMLInputElement>(null), records = useRef(items);
  const flight = useRef<AbortController>(undefined), mounted = useRef(false);
  const latest = useRef({ upload, active, insert, compose, taskId, targetId, terminalId });
  latest.current = { upload, active, insert, compose, taskId, targetId, terminalId };
  function update(value: Item[]) { records.current = value; setItems(value); }
  function cancelUploads() {
    flight.current?.abort(); flight.current = undefined;
    update(records.current.filter(item => item.attachment || item.error)); setBusy(false);
  }
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; flight.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!active || !upload) cancelUploads();
  }, [active, !!upload]);
  async function add(files: File[]) {
    const scope = latest.current;
    if (!files.length || !scope.upload || !scope.active || flight.current) return;
    const chosen = files.slice(0, 8 - records.current.length);
    if (!chosen.length) { setNote("每次最多8个附件，请先插入或移除。"); return; }
    const queued = chosen.map(file => ({ id: crypto.randomUUID(), name: file.name, file }));
    update([...records.current, ...queued.map(({ id, name }) => ({ id, name }))]);
    setNote(chosen.length < files.length ? "每次最多8个附件，其余未上传。" : ""); setBusy(true);
    const batch = new AbortController(); flight.current = batch;
    try {
      for (const item of queued) {
        if (batch.signal.aborted) break;
        const controller = new AbortController(), abort = () => controller.abort();
        batch.signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(abort, 30000);
        let attachment: TerminalAttachment | undefined, error: string | undefined;
        try {
          if (!item.file.size || item.file.size > 10 * 1024 * 1024) throw Error("请选择非空文件，单个不超过10MB");
          attachment = await scope.upload(item.file, controller.signal);
          if (controller.signal.aborted) throw Error("上传等待超时，请核验后重新选择；不会自动重传");
          if (attachment.taskId !== scope.taskId || attachment.targetId !== scope.targetId || attachment.terminalId !== scope.terminalId
              || !attachment.path.startsWith("/")) throw Error("附件与当前终端不一致，未采用");
        } catch (e) { error = controller.signal.aborted ? "上传已中断；不会自动重传" : e instanceof Error ? e.message : "上传失败，请重新选择"; }
        finally { clearTimeout(timer); batch.signal.removeEventListener("abort", abort); }
        if (!mounted.current || batch.signal.aborted || flight.current !== batch) return;
        update(records.current.map(value => value.id === item.id ? { id: item.id, name: item.name, attachment: error ? undefined : attachment, error } : value));
      }
    } finally { if (mounted.current && flight.current === batch) { flight.current = undefined; setBusy(false); } }
  }
  const addFiles = useRef(add); addFiles.current = add;
  useLayoutEffect(() => {
    const target = picker.current?.closest("[data-kb-attachment-picker]");
    const receive = (event: Event) => {
      const files: unknown = (event as CustomEvent).detail;
      if (!picker.current || picker.current.disabled || !Array.isArray(files) || !files.length || !files.every(file => file instanceof File)) return;
      event.preventDefault(); void addFiles.current(files);
    };
    target?.addEventListener("kb:attachment-files", receive);
    return () => target?.removeEventListener("kb:attachment-files", receive);
  }, [!!upload]);
  const cannotAdd = !active || busy || items.length >= 8;
  const ready = items.filter(item => item.attachment).map(item => item.attachment!);
  function applyStaged(intoDraft: boolean) {
    const scope = latest.current, staged = records.current.flatMap(item => item.attachment ? [item.attachment] : []);
    if (!scope.active || busy || !staged.length) return;
    const text = terminalAttachmentInput(staged);
    if (intoDraft) {
      if (!scope.compose) return;
      const error = scope.compose(text);
      if (error) { setNote(error); return; }
    } else if (!scope.insert(text)) { setNote("当前终端不可输入，附件保留，尚未插入。"); return; }
    update(records.current.filter(item => !item.attachment));
    setNote(intoDraft ? "附件引用已加入草稿，未填入 CLI、未发送；可继续编辑或撤销。" : "附件路径已插入，尚未发送；请检查后自行回车。");
  }
  const controls = upload ? <div className="kb-attachments" data-kb-attachment-picker aria-label="原生终端附件">
    <div className="kb-attachment-row">
      <input ref={picker} type="file" data-kb-attachment-input hidden multiple disabled={cannotAdd} accept={ACCEPT} aria-label="选择原生终端附件" onChange={event => {
        const files = Array.from(event.target.files || []); event.target.value = ""; void add(files);
      }} />
      <button type="button" disabled={cannotAdd} title="⌘⇧A（原生输入区）；也可粘贴或拖入图片/文件，上传不发送" onClick={() => picker.current?.click()}>添加附件</button>
      {busy && <button type="button" onClick={cancelUploads}>取消上传</button>}
      {items.map(item => <span key={item.id} className="kb-attachment-chip" title={item.error || item.name}>
        <span>{item.name}{item.error ? " · 失败" : !item.attachment ? " · 上传中" : ""}</span>
        {(item.attachment || item.error) && <button type="button" aria-label={`移除附件 ${item.name}`} onClick={() => update(records.current.filter(value => value.id !== item.id))}>×</button>}
      </span>)}
      {ready.length > 0 && compose && <button type="button" disabled={!active || busy}
        title="附件引用与需求一起编辑，只修改本地草稿，不填入终端" onClick={() => applyStaged(true)}>加入草稿</button>}
      {ready.length > 0 && <button type="button" disabled={!active || busy} onClick={() => applyStaged(false)}>插入附件路径</button>}
    </div>
    {(note || items.some(item => item.error)) && <small role="status">{[note, ...items.flatMap(item => item.error ? [`${item.name}：${item.error}`] : [])].filter(Boolean).join("；")}</small>}
    {items.length > 0 && <small>附件引用本机快照，不自动回车；读取和看图取决于 CLI、模型及审批。</small>}
  </div> : null;
  return { add, controls };
}
