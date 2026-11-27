import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ClipboardEvent, DragEvent } from "react";
import type { ProjectFilePreview, TaskAttachment, createLocalSessionClient } from "./local-session-client";
import { ProjectFilePicker } from "./ProjectFilePicker";
import { connectionRecords } from "./conversation-cache";
import { composerStorage } from "./composer-storage";
import { ConversationImage } from "./ConversationImage";

type Client = ReturnType<typeof createLocalSessionClient>;
type Item = { id: string; name: string; file?: TaskAttachment; error?: string; preview?: File };
type Upload = { id: string; file: File };
type Draft = { items: Item[]; busy: boolean; checking: boolean; error: string; storageNote?: string };
type Entry = { value: Draft; listeners: Set<() => void>; initialized: boolean; restoring?: Promise<void>; uploadQueue?: Upload[]; uploadAbort?: AbortController; snapshot?: { controller: AbortController; path: string } };
const connectionDrafts = connectionRecords<Entry>();
const ACCEPT = "image/png,image/jpeg,image/gif,image/webp,.pdf,.txt,.md,.csv,.json,.jsonl,.yaml,.yml,.toml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.sh,.sql,.rs,.go,.java,.c,.h,.cpp,.log";

export function useTaskAttachments(taskId: string, scope: string, client: Client, enabled = true, changed?: () => void) {
  const drafts = connectionDrafts(client);
  const storage = composerStorage(client, "attachments", JSON.stringify([taskId, scope]));
  const key = JSON.stringify([storage.scope, taskId, scope]);
  if (!drafts.has(key)) {
    const saved = storage.read<{ items: { id: string; name: string }[]; uploading?: boolean }>();
    const items = Array.isArray(saved.value?.items) ? saved.value.items.filter(item => typeof item.id === "string" && typeof item.name === "string")
      .slice(0, 8).map(({ id, name }) => ({ id, name })) : [];
    drafts.set(key, { value: { items, busy: false, checking: !!items.length,
      error: saved.error || (saved.value?.uploading ? "上次上传被刷新中断，请重新选择未完成的文件；不会自动重传" : "") },
      listeners: new Set(), initialized: false });
  }
  const entry = drafts.get(key)!;
  const state = useSyncExternalStore(callback => { entry.listeners.add(callback); return () => { entry.listeners.delete(callback); }; }, () => entry.value);
  function save(value: Draft) {
    const items = value.items.map(({ id, name }) => ({ id, name }));
    const error = storage.save(items.length || value.busy ? { items, uploading: value.busy } : undefined);
    entry.value = { ...value, storageNote: error || (storage.enabled && items.length ? "附件引用已保留于本标签页" : "") };
    entry.listeners.forEach(listener => listener());
  }
  function restore() {
    if (entry.restoring) return entry.restoring;
    const pending = entry.value.items.filter(item => !item.file || item.error);
    if (!pending.length) return;
    save({ ...entry.value, checking: true });
    const work = Promise.all(pending.map(async item => {
      try {
        const file = await client.attachmentMetadata(taskId, item.id, AbortSignal.timeout(10000));
        if (file.id !== item.id || file.taskId !== taskId) throw Error("Attachment identity mismatch");
        return { id: item.id, name: file.source?.path || file.name, file } as Item;
      } catch { return { id: item.id, name: item.name, error: "附件暂不可用，请重试或移除后重新选择" } as Item; }
    })).then(restored => {
      const byId = new Map(restored.map(item => [item.id, item]));
      // A receipt may clear a sent attachment while metadata is still loading.
      save({ ...entry.value, checking: false, items: entry.value.items.map(item => byId.get(item.id) || item) });
    }).finally(() => { entry.restoring = undefined; });
    entry.restoring = work;
    return work;
  }
  useEffect(() => {
    if (entry.initialized) return;
    entry.initialized = true;
    void restore();
  }, [entry]);
  const busy = state.busy || state.checking;
  async function add(files: File[]) {
    const previous = entry.value;
    if (!enabled || !files.length) return;
    if (previous.checking || (previous.busy && !entry.uploadQueue)) { save({ ...previous, error: "附件正在处理，请稍后再添加" }); return; }
    if (previous.items.length + (entry.uploadQueue?.length || 0) + files.length > 8) { save({ ...previous, error: "每次最多8个附件（包括上传中）" }); return; }
    changed?.();
    const uploads = files.map(file => ({ id: crypto.randomUUID(), file }));
    if (entry.uploadQueue) { entry.uploadQueue.push(...uploads); save({ ...previous }); return; }
    const queue = uploads, controller = new AbortController();
    entry.uploadQueue = queue; entry.uploadAbort = controller;
    save({ ...previous, busy: true, error: "" });
    while (entry.uploadQueue === queue && queue.length) {
      const { file } = queue[0]!;
      try {
        if (!file.size || file.size > 10 * 1024 * 1024) throw new Error(`${file.name}：文件为空或超过10MB`);
        const value = await client.uploadAttachment(taskId, file, controller.signal);
        if (entry.uploadQueue !== queue || controller.signal.aborted) return;
        queue.shift();
        const current = entry.value;
        save({ ...current, items: [...current.items, { id: value.id, name: value.name, file: value, preview: value.kind === "image" ? file : undefined }] });
      } catch (error) {
        if (entry.uploadQueue !== queue || controller.signal.aborted) return;
        queue.shift();
        const current = entry.value;
        save({ ...current, error: [current.error, error instanceof Error ? error.message : "文件上传失败"].filter(Boolean).join("；") });
      }
    }
    if (entry.uploadQueue !== queue) return;
    entry.uploadQueue = undefined; entry.uploadAbort = undefined;
    save({ ...entry.value, busy: false });
  }
  async function addProjectFile(preview: ProjectFilePreview) {
    const previous = entry.value;
    if (!enabled || previous.busy || previous.checking) return false;
    if (previous.items.length >= 8) { save({ ...previous, error: "每次最多8个附件" }); return false; }
    if (previous.items.some(({ file }) => file?.source?.targetId === preview.targetId && file.source.path === preview.path && file.source.modified === preview.modified)) return true;
    const snapshot = { controller: new AbortController(), path: preview.path };
    entry.snapshot = snapshot;
    changed?.(); save({ ...previous, busy: true, error: "" });
    try {
      const value = await Promise.race([client.snapshotProjectFile(taskId, preview, snapshot.controller.signal),
        new Promise<never>((_, reject) => snapshot.controller.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }))]);
      if (entry.snapshot !== snapshot) return false;
      entry.snapshot = undefined;
      const current = entry.value;
      save({ ...current, busy: false, items: [...current.items, { id: value.id, name: value.source?.path || value.name, file: value }] }); return true;
    } catch (error) {
      if (entry.snapshot !== snapshot) return false;
      entry.snapshot = undefined;
      save({ ...entry.value, busy: false, error: error instanceof Error ? error.message : "文件快照失败，请重新预览" }); return false;
    }
  }
  function canRestoreReferences(ids: string[]) {
    const current = entry.value;
    return !current.busy && !current.checking && new Set(ids).size <= 8
      && current.items.every(item => ids.includes(item.id));
  }
  function restoreReferences(ids: string[]) {
    if (!canRestoreReferences(ids)) return false;
    // Reuse stored snapshots; never upload again or overwrite an unrelated draft attachment.
    const previous = new Map(entry.value.items.map(item => [item.id, item]));
    save({ ...entry.value, items: [...new Set(ids)].map(id => previous.get(id) || { id, name: "附件" }), error: "" });
    void restore();
    return true;
  }
  return { ...state, taskId, client, busy, add, addProjectFile, retry: restore, uploading: entry.uploadQueue?.map(item => item.file.name) || [],
    queuedUploads: entry.uploadQueue?.map((item, index) => ({ ...item, active: index === 0 })) || [],
    snapshotting: entry.snapshot?.path, ids: state.items.map(item => item.id),
    canRestoreReferences, restoreReferences,
    removeQueuedUpload(id: string) {
      const queue = entry.uploadQueue, index = queue?.findIndex(item => item.id === id) ?? -1;
      // The first file is already being sent; only waiting files can be removed individually.
      if (!queue || index < 1) return;
      queue.splice(index, 1); changed?.(); save({ ...entry.value });
    },
    cancelSnapshot() {
      const snapshot = entry.snapshot;
      if (!snapshot) return;
      entry.snapshot = undefined; snapshot.controller.abort();
      save({ ...entry.value, busy: false, error: "已取消等待文件快照；服务端可能已保存，不会自动加入草稿。" });
    },
    cancelUpload() {
      if (!entry.uploadQueue) return;
      entry.uploadAbort?.abort(); entry.uploadQueue = undefined; entry.uploadAbort = undefined;
      save({ ...entry.value, busy: false, error: "已取消未完成及排队的上传；服务端可能已保存，不会自动重传或加入草稿。" });
    },
    files: state.items.flatMap(item => item.file ? [item.file] : []), unavailable: state.items.some(item => !item.file || !!item.error),
    clear(ids: string[]) { save({ ...entry.value, items: entry.value.items.filter(item => !ids.includes(item.id)), error: "" }); },
    remove(id: string) { if (busy) return; changed?.(); save({ ...entry.value, items: entry.value.items.filter(item => item.id !== id) }); },
    onPaste(event: ClipboardEvent) { if (enabled && event.clipboardData.files.length) { if (!event.clipboardData.getData?.("text/plain")) event.preventDefault(); void add(Array.from(event.clipboardData.files)); } },
    onDragOver(event: DragEvent) { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); },
    onDrop(event: DragEvent) {
      if (!event.dataTransfer.files.length && !event.dataTransfer.types.includes("Files")) return;
      event.preventDefault();
      if (!enabled) { save({ ...entry.value, error: "当前不能添加附件，请检查 Agent 支持情况或等待当前操作完成" }); return; }
      void add(Array.from(event.dataTransfer.files));
    },
  };
}

function AttachmentThumbnail({ file, name }: { file?: File; name: string }) {
  const [source, setSource] = useState<{ file: File; url: string }>();
  const [failed, setFailed] = useState<File>();
  useEffect(() => {
    if (!file || !file.size || file.size > 10 * 1024 * 1024 || !/^image\/(png|jpeg|gif|webp)$/.test(file.type)
      || typeof URL.createObjectURL !== "function") return;
    const url = URL.createObjectURL(file); setSource({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  if (!source || source.file !== file || failed === file) return null;
  return <img className="kb-attachment-thumbnail" data-kb-attachment-thumbnail={name} src={source.url} alt="" aria-hidden="true"
    decoding="async" onError={() => setFailed(file)} />;
}

export function AttachmentPicker({ value, disabled, addDisabled = false, project }: { value: ReturnType<typeof useTaskAttachments>; disabled: boolean; addDisabled?: boolean;
  project?: { taskId: string; targetId: string; client: Client } }) {
  const input = useRef<HTMLInputElement>(null);
  const preview = useAttachmentPreview(value.taskId, value.client, value.files);
  const cannotAdd = disabled || addDisabled || value.checking || !!value.snapshotting || value.items.length + value.queuedUploads.length >= 8;
  useLayoutEffect(() => {
    const target = input.current?.closest("[data-kb-attachment-picker]");
    const receive = (event: Event) => {
      const files: unknown = (event as CustomEvent).detail;
      if (cannotAdd || !Array.isArray(files) || !files.length || !files.every(file => file instanceof File)) return;
      event.preventDefault(); void value.add(files);
    };
    target?.addEventListener("kb:attachment-files", receive);
    return () => target?.removeEventListener("kb:attachment-files", receive);
  }, [cannotAdd, value.add]);
  return <div className="kb-attachments" data-kb-attachment-picker>
    <div className="kb-attachment-row"><button type="button" disabled={cannotAdd} title="添加附件 · ⌘/Ctrl+Shift+A" onClick={() => input.current?.click()}>＋ 文件</button>
      <input ref={input} type="file" data-kb-attachment-input aria-label="添加任务附件" accept={ACCEPT} multiple hidden disabled={cannotAdd} onChange={e => {
        void value.add(Array.from(e.currentTarget.files || [])); e.currentTarget.value = "";
      }} />
      {project && <ProjectFilePicker key={project.targetId} {...project} disabled={disabled || addDisabled || value.busy || value.items.length >= 8} add={value.addProjectFile} />}
      <small>{addDisabled ? "当前 Agent 不支持附件，请移除附件或切换 Agent" : value.checking ? "正在恢复附件，核验后可发送…" : value.snapshotting ? "正在保存文件快照…" : value.busy ? "上传中，完成后可发送…" : "可粘贴图片 / 拖入文件 · 最多8个"}</small></div>
    {!!value.uploading.length && <div><small role="status">正在上传：{value.uploading.join("、")}</small><button type="button" onClick={value.cancelUpload}>取消上传</button></div>}
    {!!value.queuedUploads.length && <div className="kb-attachment-row" aria-label="上传队列">{value.queuedUploads.map(item => <span className="kb-attachment-chip kb-attachment-pending" key={item.id}>
      <AttachmentThumbnail file={item.file} name={item.file.name} />
      <span className="kb-attachment-caption" title={item.file.name}>{item.file.name}<small>{item.active ? "上传中" : "等待上传"}</small></span>
      {!item.active && <button type="button" aria-label={`移除排队附件 ${item.file.name}`} title="仅移除这份尚未上传的文件" onClick={() => value.removeQueuedUpload(item.id)}>×</button>}
    </span>)}</div>}
    {value.snapshotting && <div><small role="status">正在保存文件快照：{value.snapshotting}</small><button type="button" onClick={value.cancelSnapshot}>取消文件快照</button></div>}
    {!!value.files.length && <div className="kb-attachment-row">{value.files.map(file => <span className="kb-attachment-chip" key={file.id} title={`${file.source ? file.source.targetId + "/" + file.source.path : file.name} · ${Math.ceil(file.size / 1024)}KB${file.truncated ? " · 仅发送前6万字" : ""}`}>
      {file.kind === "image" ? <button type="button" className="kb-attachment-name" data-kb-reading-action aria-label={`预览图片 ${file.name}`} onClick={() => preview.open(file)}>
        <AttachmentThumbnail file={value.items.find(item => item.id === file.id)?.preview} name={file.name} /><span>图片 · {file.name}</span></button>
        : file.source ? "＠ " + file.source.path : (file.kind === "pdf" ? "PDF" : "文件") + " · " + file.name}{file.truncated && "（截断）"}
      <button type="button" disabled={disabled || value.busy} aria-label={`移除附件 ${file.name}`} onClick={() => value.remove(file.id)}>×</button></span>)}</div>}
    {value.items.filter(item => !item.file).map(item => <span className="kb-attachment-chip" key={item.id}>
      {item.name} · {value.checking ? "恢复中" : "待核验"}
      <button type="button" disabled={disabled || value.busy} aria-label={`移除待恢复附件 ${item.name}`} onClick={() => value.remove(item.id)}>×</button>
    </span>)}
    {value.unavailable && !value.busy && <div className="kb-composer-bottom"><small className="kb-inline-error" role="alert">有附件未恢复，发送前请重试或移除；不会自动丢弃。</small><button type="button" disabled={disabled} onClick={() => void value.retry()}>重试附件恢复</button></div>}
    {value.storageNote && <small className="kb-history-note">{value.storageNote}</small>}
    {value.error && <small className="kb-inline-error" role="alert">{value.error}</small>}
    {preview.view}
  </div>;
}

function useAttachmentPreview(taskId: string, client: Client, files: TaskAttachment[]) {
  type Preview = { taskId: string; client: Client; file: TaskAttachment; blob?: Blob; error?: string };
  const [selection, setSelection] = useState<Preview>();
  const request = useRef<AbortController | undefined>(undefined), origin = useRef<Element | null>(null);
  const current = selection?.taskId === taskId && selection.client === client && files.some(file => file.id === selection.file.id) ? selection : undefined;
  const ids = files.map(file => file.id).join(",");
  useEffect(() => () => request.current?.abort(), [taskId, client]);
  useEffect(() => { if (selection && !current) { request.current?.abort(); setSelection(undefined); } }, [taskId, client, ids, selection, current]);
  function close() {
    request.current?.abort(); setSelection(undefined);
    if (origin.current instanceof HTMLElement && origin.current.isConnected) origin.current.focus({ preventScroll: true });
  }
  function open(file: TaskAttachment) {
    if (file.kind !== "image" || !files.some(item => item.id === file.id)) return;
    request.current?.abort(); const controller = new AbortController(); request.current = controller;
    origin.current = document.activeElement;
    setSelection({ taskId, client, file });
    void client.downloadAttachment(taskId, file.id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      if (!/^image\/(?:png|jpeg|gif|webp)$/.test(blob.type) || !blob.size || blob.size > 10 * 1024 * 1024) throw new Error("此附件不是可预览的图片或超过10MB");
      setSelection({ taskId, client, file, blob });
    }).catch(reason => { if (!controller.signal.aborted) setSelection({ taskId, client, file, error: reason instanceof Error ? reason.message : "图片暂不可读" }); });
  }
  return { open, view: current && <section className="kb-attachment-preview" aria-label="附件图片预览" onKeyDown={event => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); event.stopPropagation(); close(); }
  }}><div className="kb-changes-toolbar"><strong>{current.file.name}</strong><button type="button" data-kb-reading-action onClick={close}>关闭图片预览</button></div>
    {current.error ? <p role="alert" className="kb-inline-error">{current.error}<button type="button" onClick={() => open(current.file)}>重试预览</button></p>
      : current.blob ? <ConversationImage blob={current.blob} name={current.file.name} label="本卡附件" /> : <small role="status">正在读取图片…</small>}
  </section> };
}

export function AttachmentHistory({ taskId, ids, client }: { taskId: string; ids?: string[]; client: Client }) {
  const [files, setFiles] = useState<TaskAttachment[]>([]);
  const [error, setError] = useState("");
  const key = (ids || []).join(",");
  const preview = useAttachmentPreview(taskId, client, files);
  useEffect(() => {
    let active = true; setFiles([]); setError("");
    if (ids?.length) void Promise.all(ids.map(id => client.attachmentMetadata(taskId, id))).then(value => {
      if (active) setFiles(value);
    }).catch(() => { if (active) setError("附件资料暂不可读"); });
    return () => { active = false; };
  }, [taskId, key, client]);
  async function download(file: TaskAttachment) {
    try {
      const blob = await client.downloadAttachment(taskId, file.id);
      const url = URL.createObjectURL(blob), link = document.createElement("a");
      link.href = url; link.download = file.name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch { setError("附件下载失败，请重新连接后重试"); }
  }
  if (!ids?.length) return null;
  return <div className="kb-attachment-history"><div className="kb-attachment-row">{files.map(file => file.kind === "image"
    ? <span className="kb-attachment-chip" key={file.id}><button type="button" className="kb-attachment-name" data-kb-reading-action aria-label={`预览图片 ${file.name}`} onClick={() => preview.open(file)}>{file.name}</button>
      <button type="button" aria-label={`下载附件 ${file.name}`} onClick={() => void download(file)}>↓</button></span>
    : <button type="button" className="kb-attachment-chip" key={file.id} onClick={() => void download(file)} title="下载原附件">
      {file.source ? "＠ " + file.source.path : file.name}{file.truncated && "（截断）"}</button>)}{error && <small role="status">{error}</small>}</div>{preview.view}</div>;
}
