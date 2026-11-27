import { LocalSessionError, type ProjectDocument, type createLocalSessionClient } from "./local-session-client";
import type { FileDraft, Workspace } from "./project-editor-drafts";

type SaveStatus = "queued" | "saving" | "saved" | "conflict" | "failed" | "unknown" | "skipped" | "stopped";
export type SaveResult = { status: SaveStatus; message?: string };
export type SaveBatch = { running: boolean; stopRequested: boolean; items: (SaveResult & { path: string })[] };
type SaveContext = { client: ReturnType<typeof createLocalSessionClient>; taskId: string; targetId: string; workspace: Workspace };
export function notifyDrafts(workspace: Workspace) { workspace.persist?.(true); workspace.listeners?.forEach(listener => listener(false)); }

// Shared by single-file and batch save. A reply updates the disk baseline, never newer draft text/undo.
export async function saveDraft({ client, taskId, targetId, workspace }: SaveContext, draft: FileDraft): Promise<SaveResult> {
  if (draft.restored) return { status: "skipped", message: "恢复的草稿尚未核对磁盘，请先打开此文件" };
  if (draft.unconfirmed) return { status: "unknown", message: "上次保存结果待核验，请先读取磁盘版本" };
  if (draft.changedOnDisk) return { status: "conflict", message: "磁盘已变化，请先合并" };
  if (!draft.disk.editable || draft.saving) return { status: "skipped", message: "只读或已有保存进行中" };
  if (draft.text === draft.disk.text) return { status: "skipped", message: "没有未保存改动" };
  const submitted = draft.text, baseline = { ...draft.disk };
  draft.saving = true; draft.submitting = { text: submitted, modified: baseline.modified }; draft.error = ""; draft.saved = false; notifyDrafts(workspace);
  try {
    const value = await client.saveProjectDocument(taskId, baseline, submitted);
    if (value.text !== submitted) {
      draft.changedOnDisk = value; draft.error = "保存后文件再次变化；保留草稿，请核验磁盘内容。";
      return { status: "conflict", message: draft.error };
    }
    draft.disk = value; draft.changedOnDisk = undefined; draft.saved = true;
    return { status: "saved" };
  } catch (error) {
    draft.error = (error instanceof Error ? error.message : "保存结果未确认") + "；不会自动重发。";
    const status = error instanceof LocalSessionError ? error.status : 0;
    if (status === 409) {
      try {
        const value = await client.projectDocument(taskId, targetId, baseline.path);
        if (value.modified !== baseline.modified) draft.changedOnDisk = value;
      } catch { /* Retain the draft and the original failure. */ }
    }
    const result: SaveResult = { status: status === 409 ? "conflict" : [403, 422].includes(status) ? "failed" : "unknown", message: draft.error };
    if (result.status === "unknown") draft.unconfirmed = { text: submitted, modified: baseline.modified };
    return result;
  } finally { draft.saving = false; draft.submitting = undefined; notifyDrafts(workspace); }
}

// A read can resolve a lost save reply without repeating the PUT or replacing newer typing.
export function verifyDraftSave(workspace: Workspace, draft: FileDraft, disk: ProjectDocument) {
  if (!draft.unconfirmed || draft.saving) return false;
  draft.restored = false; draft.disk = { ...draft.disk, editable: disk.editable, note: disk.note };
  const pending = draft.unconfirmed;
  const row = workspace.saveBatch?.items.find(item => item.path === disk.path && item.status === "unknown");
  let result: SaveResult;
  if (disk.text === pending.text) {
    draft.disk = disk; draft.changedOnDisk = undefined; draft.saved = true; draft.error = "";
    result = { status: "saved", message: "已读回提交内容，没有重复保存" };
  } else if (disk.modified !== pending.modified) {
    draft.changedOnDisk = disk; draft.error = "磁盘版本与提交内容不一致，请先合并；草稿保留。";
    result = { status: "conflict", message: draft.error };
  } else {
    draft.error = "核验时磁盘仍为原版本，草稿保留；如需重试请再次明确保存。";
    result = { status: "skipped", message: draft.error };
  }
  draft.unconfirmed = undefined;
  if (row) Object.assign(row, result);
  return true;
}

export async function saveAllDrafts(context: SaveContext, allowed: () => boolean) {
  const { workspace } = context;
  if (!allowed() || workspace.saveBatch?.running || workspace.operation || [...workspace.files.values()].some(draft => draft.saving)) return;
  const plan = [...workspace.files].filter(([, draft]) => draft.text !== draft.disk.text)
    .map(([path, draft]) => ({ path, draft, text: draft.text, modified: draft.disk.modified }));
  if (!plan.length) return;
  const batch: SaveBatch = { running: true, stopRequested: false, items: plan.map(({ path }) => ({ path, status: "queued" })) };
  workspace.saveBatch = batch; notifyDrafts(workspace);
  try {
    for (const [index, item] of plan.entries()) {
      const row = batch.items[index]!;
      if (batch.stopRequested || !allowed() || workspace.operation) {
        row.status = "stopped"; row.message = "未发送；重新确认保存后再处理";
      } else if (workspace.files.get(item.path) !== item.draft || item.draft.text !== item.text || item.draft.disk.modified !== item.modified) {
        row.status = "skipped"; row.message = "本轮开始后草稿或基线变化，未保存新改动";
      } else {
        row.status = "saving"; notifyDrafts(workspace);
        const result = await saveDraft(context, item.draft);
        Object.assign(row, result);
        if (result.status === "unknown" || result.status === "failed") batch.stopRequested = true;
      }
      notifyDrafts(workspace);
    }
  } finally { batch.running = false; notifyDrafts(workspace); }
}
