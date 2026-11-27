import { LocalSessionError, type ProjectDocument, type createLocalSessionClient } from "./local-session-client";
import type { FileDraft, FileOperation, Workspace } from "./project-editor-drafts";

export function ProjectFileActions({ taskId, targetId, client, workspace, draft, disabled, editable, changed, redraw }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>; workspace: Workspace; draft?: FileDraft;
  disabled: boolean; editable: boolean; changed: (document: ProjectDocument, previousPath?: string) => void; redraw: () => void;
}) {
  const action = workspace.operation;
  const sourceDraft = action?.source ? workspace.files.get(action.source.path) : undefined;
  const pending = action?.status === "submitting";
  const writable = editable && !disabled && !draft?.saving;
  function update(value?: FileOperation) { workspace.operation = value; redraw(); }
  function begin(kind: "create" | "rename") {
    if (!writable || workspace.operation) return;
    workspace.fileNotice = "";
    update({ kind, status: "editing", path: kind === "rename" ? draft!.disk.path : "", source: kind === "rename" ? { ...draft!.disk } : undefined });
  }
  async function submit() {
    const action = workspace.operation;
    if (!action || action.status !== "editing" || !writable || !action.path.trim()) return;
    const sourceDraft = action.source ? workspace.files.get(action.source.path) : undefined;
    if (action.kind === "rename" && (!sourceDraft || sourceDraft.text !== sourceDraft.disk.text || sourceDraft.changedOnDisk || sourceDraft.saving)) return;
    const path = action.path.trim(), existing = workspace.files.get(path);
    if (existing && (existing.saving || existing.text !== existing.disk.text || existing.changedOnDisk)) {
      update({ ...action, error: "目标路径有未保存草稿，请先处理，未执行文件操作。" }); return;
    }
    const operation = { ...action, path, source: action.kind === "rename" ? { ...sourceDraft!.disk } : undefined, status: "submitting" as const, error: "" };
    update(operation); // Synchronous reservation also blocks double clicks.
    try {
      const result = action.kind === "create" ? await client.createProjectDocument(taskId, targetId, path)
        : await client.renameProjectDocument(taskId, operation.source!, path);
      workspace.operation = undefined;
      workspace.fileNotice = action.kind === "create" ? "已新建空文件，并已回读；可直接编辑。" : "已重命名，并已从新路径回读核验。";
      changed(result, action.source?.path);
    } catch (error) {
      const known = error instanceof LocalSessionError && [403, 409, 422].includes(error.status);
      workspace.operation = { ...operation, status: known ? "editing" : "unknown",
        error: (error instanceof Error ? error.message : "文件操作结果未确认") + "；不会自动重发。" };
    } finally { workspace.persist?.(true); workspace.listeners?.forEach(listener => listener()); }
  }
  async function verify() {
    if (!action || action.status !== "unknown" || workspace.operation !== action) return;
    try {
      const result = await client.projectDocument(taskId, targetId, action.path);
      if (workspace.operation !== action) return;
      workspace.operation = undefined;
      workspace.fileNotice = "已读取目标路径，请核对内容；没有重复执行文件操作。";
      changed(result); // An unknown rename must not discard the old path's buffer.
    } catch (error) { if (workspace.operation === action) action.error = error instanceof Error ? error.message : "目标路径暂不可读，请在原文件管理器核验"; }
    finally { workspace.persist?.(true); workspace.listeners?.forEach(listener => listener()); }
  }
  return <div className="kb-file-actions">
    <div className="kb-changes-toolbar"><button type="button" disabled={!writable || !!action} onClick={() => begin("create")}>新建文件</button>
      <button type="button" disabled={!writable || !!action || !draft?.disk.editable || draft.text !== draft.disk.text || !!draft.changedOnDisk} onClick={() => begin("rename")}>重命名文件</button>
      {!editable && <small>此工程仅查看</small>}</div>
    {action && <div role="group" aria-label={action.kind === "create" ? "新建工程文件" : "重命名工程文件"}>
      {action.source && <small>原路径：{action.source.path}（先保存草稿再重命名）</small>}
      <input autoFocus aria-label="目标相对路径" placeholder="例如 src/example.ts；父目录须已存在" maxLength={1000} value={action.path}
        disabled={action.status !== "editing" || disabled} onChange={event => update({ ...action, path: event.target.value, error: "" })}
        onKeyDown={event => { event.stopPropagation(); if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void submit(); }
          else if (event.key === "Escape" && action.status === "editing") { event.preventDefault(); update(); } }} />
      <small>只操作所选工程内已有目录的文本文件，不覆盖同名文件，不启动 Agent。</small>
      {action.error && <small role="alert" className="kb-inline-error">{action.error}</small>}
      <div>{action.status === "unknown" ? <button type="button" onClick={() => void verify()}>读取目标文件核验</button>
        : <button type="button" className="kb-primary" disabled={!writable || pending || !action.path.trim() || action.kind === "rename" && (action.path.trim() === action.source?.path || !sourceDraft || !!sourceDraft.changedOnDisk || sourceDraft.text !== sourceDraft.disk.text || !!sourceDraft.saving)} onClick={() => void submit()}>{pending ? "操作中…" : action.kind === "create" ? "确认新建空文件" : "确认重命名"}</button>}
        {!pending && <button type="button" onClick={() => update()}>{action.status === "unknown" ? "关闭提示（不撤销操作）" : "取消文件操作"}</button>}</div>
    </div>}
    {workspace.fileNotice && <small role="status">{workspace.fileNotice}</small>}
  </div>;
}
