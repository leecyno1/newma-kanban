import type { ProjectDocument, ProjectTextResults, createLocalSessionClient } from "./local-session-client";
import type { FileDraft, Workspace } from "./project-editor-drafts";
import { applyDraftBatch, undoDraftBatch } from "./project-draft-batch";
import { textFileChange, type TextFileChange } from "./project-text-change";

export function literalFileReplacement(disk: ProjectDocument, before: string, query: string, replacement: string, caseSensitive: boolean) {
  if (!query || query.length > 200 || /[\r\n\0]/.test(query)) throw new Error("请输入单行搜索词");
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "gu" : "giu");
  const edits: { from: number; to: number; insert: string }[] = [];
  for (const match of before.matchAll(expression)) {
    if (match[0] !== replacement) edits.push({ from: match.index, to: match.index + match[0].length, insert: replacement });
    if (edits.length > 2000) throw new Error("超过2000处修改，请细化搜索词");
  }
  return textFileChange(disk.path, disk, before, edits);
}

export type ReplaceState = { phase: "loading" | "preview" | "applying" | "applied" | "stale"; files: TextFileChange[]; error?: string };
type Snapshot = { draft: FileDraft; text: string; disk: ProjectDocument; modified: string };

/** Reads exact versions twice; only the explicit confirmation changes local buffers. */
export class ProjectReplace {
  state?: ReplaceState;
  private generation = 0;
  private abort?: AbortController;
  private deadline?: ReturnType<typeof setTimeout>;
  private snapshots = new Map<string, Snapshot>();
  constructor(readonly api: ReturnType<typeof createLocalSessionClient>, readonly taskId: string, readonly targetId: string,
    readonly workspace: Workspace, readonly allowed: () => boolean, readonly notify: (state?: ReplaceState) => void) {}
  private update(state?: ReplaceState) { this.state = state; this.notify(state); }
  private available() { return this.allowed() && !this.workspace.operation && !this.workspace.saveBatch?.running
    && ![...this.workspace.files.values()].some(file => file.saving); }
  private snapshot() { this.snapshots = new Map([...this.workspace.files].map(([path, draft]) => [path, { draft, text: draft.text, disk: draft.disk, modified: draft.disk.modified }])); }
  private unchanged() { return this.workspace.files.size === this.snapshots.size && [...this.snapshots].every(([path, snapshot]) => {
    const draft = this.workspace.files.get(path);
    return draft === snapshot.draft && draft.text === snapshot.text && draft.disk === snapshot.disk
      && draft.disk.modified === snapshot.modified && !draft.changedOnDisk;
  }); }
  cancel(notify = true) {
    this.generation++; this.abort?.abort(); clearTimeout(this.deadline); this.deadline = undefined;
    if (notify) this.update();
  }
  changed() {
    if (this.state && !["applied", "stale"].includes(this.state.phase) && (!this.available() || !this.unchanged())) {
      this.invalidate("草稿或编辑权限已变化，请重新预览；整批未应用");
    }
  }
  invalidate(error: string) {
    if (!this.state || ["applied", "stale"].includes(this.state.phase)) return;
    const state = this.state; this.cancel(false); this.update({ ...state, phase: "stale", error });
  }
  private begin(phase: "loading" | "applying", files: TextFileChange[]) {
    this.cancel(false);
    const generation = this.generation, controller = new AbortController(); this.abort = controller;
    this.update({ phase, files });
    this.deadline = setTimeout(() => {
      if (generation !== this.generation) return;
      this.cancel(false); this.update({ phase: "stale", files, error: "文件核验超时，整批未应用；请手动重新预览" });
    }, 20000);
    return { controller, current: () => generation === this.generation && !controller.signal.aborted };
  }
  private checkedDocument(disk: ProjectDocument, path: string) {
    if (disk.targetId !== this.targetId || disk.path !== path || !disk.editable) throw new Error("相关文件只读或工程已变化，整批未应用");
    const draft = this.workspace.files.get(path);
    if (draft && (draft.restored || draft.unconfirmed || draft.changedOnDisk || !draft.disk.editable
      || draft.disk.modified !== disk.modified || draft.disk.text !== disk.text)) throw new Error("草稿或磁盘基线已变化，请先核对相关文件；整批未应用");
    return draft;
  }
  async preview(result: ProjectTextResults, complete: boolean, query: string, replacement: string, caseSensitive: boolean) {
    if (!this.available()) return;
    if (!complete || result.stopped) { this.update({ phase: "stale", files: [], error: "搜索尚未完整完成，请细化搜索或刷新后再预览" }); return; }
    if (replacement.length > 2000 || /\0/.test(replacement)) { this.update({ phase: "stale", files: [], error: "替换文本最长2000字且不能包含空字符" }); return; }
    const paths = [...new Set(result.matches.map(match => match.path))];
    if (!paths.length || new Set([...this.workspace.files.keys(), ...paths]).size > 80) {
      this.update({ phase: "stale", files: [], error: paths.length ? "涉及超过80个文件，请细化搜索" : "没有可替换的匹配" }); return;
    }
    this.snapshot();
    const operation = this.begin("loading", []);
    try {
      const files: TextFileChange[] = [];
      for (const path of paths) {
        const disk = await this.api.projectDocument(this.taskId, this.targetId, path, operation.controller.signal);
        if (!operation.current()) return;
        if (!this.available() || !this.unchanged()) throw new Error("草稿或编辑权限已变化，请重新预览；整批未应用");
        const draft = this.checkedDocument(disk, path), file = literalFileReplacement(disk, draft?.text ?? disk.text, query, replacement, caseSensitive);
        if (file.count) files.push(file);
        if (files.reduce((count, item) => count + item.count, 0) > 2000) throw new Error("超过2000处修改，请细化搜索词");
      }
      if (!files.length) throw new Error("没有实际改动，文件可能已变化；请刷新搜索");
      this.update({ phase: "preview", files });
    } catch (error) { if (operation.current()) this.update({ phase: "stale", files: [], error: error instanceof Error ? error.message : "替换预览失败，整批未应用" }); }
    finally { if (operation.current()) { clearTimeout(this.deadline); this.deadline = undefined; } }
  }
  async apply() {
    const state = this.state;
    if (state?.phase !== "preview" || !this.available()) return;
    const operation = this.begin("applying", state.files);
    try {
      for (const file of state.files) {
        const disk = await this.api.projectDocument(this.taskId, this.targetId, file.path, operation.controller.signal);
        if (!operation.current()) return;
        this.checkedDocument(disk, file.path);
        if (disk.modified !== file.disk.modified || disk.text !== file.disk.text) throw new Error("磁盘内容已变化，整批未应用，请重新预览");
      }
      if (!this.available() || !this.unchanged()) throw new Error("草稿或编辑权限已变化，请重新预览；整批未应用");
      applyDraftBatch(this.workspace, state.files, () => this.update({ ...state, phase: "applied" }));
    } catch (error) { if (operation.current()) this.update({ ...state, phase: "stale", error: error instanceof Error ? error.message : "替换未应用" }); }
    finally { if (operation.current()) { clearTimeout(this.deadline); this.deadline = undefined; } }
  }
  undo() {
    const state = this.state;
    if (state?.phase !== "applied" || !this.available()) return;
    try { undoDraftBatch(this.workspace, state.files, () => this.cancel()); }
    catch { this.update({ ...state, error: "部分文件已继续编辑或保存，未整批撤销；请使用各文件撤销" }); }
  }
}
