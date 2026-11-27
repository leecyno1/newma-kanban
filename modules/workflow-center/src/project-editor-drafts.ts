import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { CodeNavigation } from "./project-editor-navigation";
import type { ProjectDocument, createLocalSessionClient } from "./local-session-client";
import type { SaveBatch } from "./project-editor-save";
import { composerStorage } from "./composer-storage";

export type FileDraft = { disk: ProjectDocument; text: string; state?: EditorState; scroll?: ReturnType<EditorView["scrollSnapshot"]>; lineWrapping?: boolean; selection?: { anchor: number; head: number }; restored?: boolean; changedOnDisk?: ProjectDocument; saving?: boolean; submitting?: { text: string; modified: string }; error?: string; saved?: boolean; unconfirmed?: { text: string; modified: string } };
export type FileOperation = { kind: "create" | "rename"; path: string; source?: ProjectDocument; status: "editing" | "submitting" | "unknown"; error?: string };
export type Workspace = { files: Map<string, FileDraft>; selected: string; navigation?: CodeNavigation; hiddenFiles?: Set<string>; recentlyClosed?: string[]; operation?: FileOperation; fileNotice?: string; saveBatch?: SaveBatch; listeners?: Set<(reload?: boolean) => void>; persist?: (immediate?: boolean) => void; storageNote?: string };
const workspaces = new WeakMap<ReturnType<typeof createLocalSessionClient>, Map<string, Workspace>>();
const storageOwners = new Map<string, object>();
export function hasEditorDrafts(client: ReturnType<typeof createLocalSessionClient>) {
  return [...(workspaces.get(client)?.values() || [])].some(workspace => [...workspace.files.values()].some(file => file.text !== file.disk.text));
}
export function flushEditorDrafts(client: ReturnType<typeof createLocalSessionClient>) {
  workspaces.get(client)?.forEach(workspace => workspace.persist?.(true));
}
// Unsaved text lives in this tab only; restored content never restores write permission.
export function editorWorkspace(client: ReturnType<typeof createLocalSessionClient>, taskId: string, targetId: string) {
  let records = workspaces.get(client);
  if (!records) { records = new Map(); workspaces.set(client, records); }
  const storage = composerStorage(client, "editor", JSON.stringify([taskId, targetId]));
  const key = JSON.stringify([storage.scope, taskId, targetId]);
  let workspace = records.get(key);
  if (!workspace) {
    const saved = storage.read<{ selected: string; files: FileDraft[]; hiddenFiles?: string[]; recentlyClosed?: string[] }>();
    workspace = { files: new Map(), selected: "", storageNote: saved.error };
    if (saved.value) {
      const valid = Array.isArray(saved.value.files) && saved.value.files.every(draft => draft && typeof draft.text === "string"
        && draft.disk?.targetId === targetId && typeof draft.disk.path === "string" && typeof draft.disk.text === "string" && typeof draft.disk.modified === "string");
      if (valid) {
        for (const draft of saved.value.files) workspace.files.set(draft.disk.path, { disk: { ...draft.disk, editable: false }, text: draft.text,
          selection: draft.selection, unconfirmed: draft.unconfirmed, restored: true });
        workspace.hiddenFiles = new Set((Array.isArray(saved.value.hiddenFiles) ? saved.value.hiddenFiles : []).filter(path => workspace!.files.has(path)));
        workspace.recentlyClosed = (Array.isArray(saved.value.recentlyClosed) ? saved.value.recentlyClosed : []).filter(path => workspace!.hiddenFiles!.has(path));
        workspace.selected = workspace.files.has(saved.value.selected) && !workspace.hiddenFiles.has(saved.value.selected) ? saved.value.selected
          : [...workspace.files.keys()].find(path => !workspace!.hiddenFiles!.has(path)) || "";
        workspace.storageNote = "已恢复本标签页文件草稿；核对磁盘后才能保存";
      } else workspace.storageNote = "文件草稿记录无法恢复，请勿关闭本标签页并核验原文件";
    }
    const current = workspace;
    const owner = {};
    if (storage.enabled) storageOwners.set(key, owner);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const write = () => {
      clearTimeout(timer); timer = undefined;
      // Late replies on a replaced connection must not overwrite its newer drafts.
      if (storageOwners.get(key) !== owner) return;
      const files = [...current.files.values()].filter(draft => draft.text !== draft.disk.text || draft.unconfirmed || draft.saving).map(draft => {
        const { targetId, path, text, modified, size, newline, bom } = draft.disk;
        const selection = draft.state?.selection.main || draft.selection;
        return { disk: { targetId, path, text, modified, size, newline, bom, editable: false, note: "" }, text: draft.text,
          selection: selection ? { anchor: selection.anchor, head: selection.head } : undefined,
          unconfirmed: draft.unconfirmed || draft.submitting };
      });
      const hiddenFiles = files.map(file => file.disk.path).filter(path => current.hiddenFiles?.has(path));
      const recentlyClosed = current.recentlyClosed?.filter(path => hiddenFiles.includes(path));
      const error = storage.save(files.length ? { selected: current.selected, files, hiddenFiles, recentlyClosed } : undefined);
      const note = error ? "浏览器未能保存文件草稿；刷新前请复制未保存内容" : storage.enabled && files.length ? "文件草稿已保留于本标签页，刷新可恢复" : "";
      if (note !== current.storageNote) { current.storageNote = note; current.listeners?.forEach(listener => listener(false)); }
    };
    current.persist = immediate => {
      if (!storage.enabled) return;
      if (immediate) write();
      else { clearTimeout(timer); timer = setTimeout(write, 250); }
    };
    records.set(key, workspace);
  }
  return workspace;
}
export function receiveDocument(draft: FileDraft | undefined, disk: ProjectDocument): FileDraft {
  if (!draft) return { disk, text: disk.text };
  if (draft.saving) return draft;
  draft.restored = false;
  draft.disk = { ...draft.disk, editable: disk.editable, note: disk.note };
  if (draft.disk.modified === disk.modified && draft.disk.text === disk.text) return draft;
  if (draft.text !== draft.disk.text) { draft.changedOnDisk = disk; return draft; }
  return { disk, text: disk.text, lineWrapping: draft.lineWrapping };
}
