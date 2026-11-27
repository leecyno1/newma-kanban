import { Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { LSPPlugin } from "@codemirror/lsp-client";
import { codeOffset } from "./project-completion";
import type { ProjectLanguage } from "./project-language";
import type { ProjectDocument } from "./local-session-client";
import { applyDraftBatch, undoDraftBatch } from "./project-draft-batch";
import { textFileChange, type TextFileChange } from "./project-text-change";

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type Edit = { range: Range; newText: string };
type Edits = { changes: Record<string, Edit[]> };
type Snapshot = { text: string; modified: string };
export type RenameFile = TextFileChange;
export type RenameState = { oldName: string; newName: string; phase: "editing" | "loading" | "preview" | "applying" | "applied" | "stale"; files: RenameFile[]; error?: string };
const reserved = new Set("break case catch class const continue debugger default delete do else enum export extends false finally for function if import in instanceof new null return super switch this throw true try typeof var void while with implements interface let package private protected public static yield await".split(" "));
export const validSymbolName = (value: string) => value.length <= 256 && /^[$_\p{ID_Start}][$_\p{ID_Continue}]*$/u.test(value) && !reserved.has(value);

export function renameFile(path: string, disk: ProjectDocument, before: string, edits: Edit[]): RenameFile {
  const doc = Text.of(before.split("\n"));
  return textFileChange(path, disk, before, edits.map(edit => ({ from: codeOffset(doc, edit.range.start), to: codeOffset(doc, edit.range.end), insert: edit.newText })));
}

export class ProjectRename {
  state?: RenameState;
  private generation = 0;
  private source?: { uri: string; position: Position };
  private snapshots = new Map<string, Snapshot>();
  constructor(readonly host: ProjectLanguage, readonly notify: (state: RenameState | undefined) => void, readonly allowed: () => boolean) {}
  private update(state?: RenameState) { this.state = state; this.notify(state); }
  close(focus = false) {
    this.generation++; this.source = undefined; this.update();
    if (focus) this.host.workspace.getFile(this.host.fileUri(this.host.drafts.selected))?.getView()?.focus();
  }
  changed() {
    if (this.state && !["applied", "stale"].includes(this.state.phase)) {
      this.generation++; this.update({ ...this.state, phase: "stale", error: "草稿已变化，请重新选择符号预览；未应用任何改动" });
    }
  }
  private available() { return this.host.ready && this.allowed() && !this.host.drafts.operation && ![...this.host.drafts.files.values()].some(d => d.saving); }
  private snapshot() { return new Map([...this.host.drafts.files].map(([path, draft]) => [path, { text: draft.text, modified: draft.disk.modified }])); }
  private unchanged() { return [...this.snapshots].every(([path, value]) => {
    const draft = this.host.drafts.files.get(path); return draft?.text === value.text && draft.disk.modified === value.modified && !draft.changedOnDisk;
  }); }
  async begin(view: EditorView) {
    if (!this.available() || view.state.readOnly) return;
    this.host.quickFix.close();
    const plugin = LSPPlugin.get(view);
    if (!plugin) return;
    const generation = ++this.generation, doc = view.state.doc, head = view.state.selection.main.head;
    this.source = undefined; this.update(); this.host.lsp.sync();
    this.snapshots = this.snapshot();
    const source = { uri: plugin.uri, position: plugin.toPosition(view.state.selection.main.head) };
    try {
      const result = await this.host.lsp.request<unknown, Range | { range: Range } | null>("textDocument/prepareRename", {
        textDocument: { uri: source.uri }, position: source.position });
      if (generation !== this.generation || !this.available() || this.host.workspace.getFile(plugin.uri)?.getView() !== view || view.state.doc !== doc || view.state.selection.main.head !== head || !this.unchanged()) return;
      if (!result) throw new Error("此处不能重命名符号");
      const range = "range" in result ? result.range : result;
      const oldName = doc.sliceString(codeOffset(doc, range.start), codeOffset(doc, range.end));
      if (!validSymbolName(oldName)) throw new Error("此处不是可重命名的标识符");
      this.source = source; this.update({ oldName, newName: oldName, phase: "editing", files: [] });
    } catch (error) { if (generation === this.generation && this.host.ready) this.host.status(error instanceof Error ? error.message : "符号重命名暂不可用"); }
  }
  async preview(newName: string) {
    const original = this.state, source = this.source;
    if (!original || !source || !this.available() || ["loading", "applying", "applied", "stale"].includes(original.phase)) return;
    if (!validSymbolName(newName) || newName === original.oldName) { this.update({ ...original, error: "请输入不同的有效符号名称，不能使用关键字" }); return; }
    const generation = ++this.generation;
    const current = () => generation === this.generation && this.available() && this.unchanged();
    this.update({ ...original, newName, phase: "loading", files: [], error: "" });
    const query = () => this.host.lsp.request<unknown, Edits>("textDocument/rename", { textDocument: { uri: source.uri }, position: source.position, newName });
    try {
      if (!current()) throw new Error("草稿已变化，请重新选择符号");
      this.host.lsp.sync();
      const discovery = await query();
      if (!current()) return;
      const loaded = new Map<string, ProjectDocument>();
      for (const uri of Object.keys(discovery.changes)) {
        const path = this.host.filePath(uri), disk = await this.host.api.projectDocument(this.host.taskId, this.host.targetId, path);
        if (!current()) return;
        const draft = this.host.drafts.files.get(path);
        if (!disk.editable || draft?.changedOnDisk || draft && draft.disk.modified !== disk.modified) throw new Error("相关文件只读或磁盘已变化，整批未应用");
        loaded.set(path, disk);
      }
      if (new Set([...this.host.drafts.files.keys(), ...loaded.keys()]).size > 80) throw new Error("重命名需要打开超过80个文件，请在原 IDE 处理");
      // Open exact snapshots before the definitive query. The first pass only
      // discovers files; its unversioned ranges must never be applied to new text.
      for (const [path, disk] of loaded) if (!this.host.drafts.files.has(path)) this.host.drafts.files.set(path, { disk, text: disk.text });
      this.snapshots = this.snapshot(); this.host.lsp.sync();
      const result = await query();
      if (!current()) return;
      const files: RenameFile[] = [];
      for (const [uri, edits] of Object.entries(result.changes)) {
        const path = this.host.filePath(uri), disk = loaded.get(path), draft = this.host.drafts.files.get(path);
        if (!disk || !draft) throw new Error("关联文件集合已变化，请重新预览");
        if (edits.length) files.push(renameFile(path, disk, draft.text, edits));
      }
      if (!files.length) throw new Error("没有找到需要修改的符号");
      this.update({ ...original, newName, phase: "preview", files });
    } catch (error) { if (generation === this.generation) this.update({ ...original, newName, phase: "editing", files: [], error: error instanceof Error ? error.message : "重命名预览失败，未应用" }); }
    finally { if (generation === this.generation && this.state?.phase === "loading") this.update({ ...original, phase: "stale", error: "草稿或权限已变化，请重新选择符号；未应用改动" }); }
  }
  async apply() {
    const state = this.state;
    if (state?.phase !== "preview" || !this.available()) return;
    const generation = ++this.generation;
    this.update({ ...state, phase: "applying", error: "" });
    try {
      for (const file of state.files) {
        const disk = await this.host.api.projectDocument(this.host.taskId, this.host.targetId, file.path);
        if (generation !== this.generation || !this.host.ready) return;
        if (!disk.editable || disk.modified !== file.disk.modified || disk.text !== file.disk.text) throw new Error("磁盘内容已变化，整批未应用，请重新预览");
      }
      if (!this.available() || !this.unchanged()) throw new Error("草稿或编辑权限已变化，整批未应用，请重新预览");
      applyDraftBatch(this.host.drafts, state.files, () => this.update({ ...state, phase: "applied" }));
      this.host.lsp.sync();
      this.host.status(`已更新 ${state.files.length} 个文件草稿 · 尚未保存`);
    } catch (error) { if (generation === this.generation) this.update({ ...state, phase: "stale", error: error instanceof Error ? error.message : "重命名未应用" }); }
  }
  undoBatch() {
    const state = this.state;
    if (state?.phase !== "applied" || !this.available()) return;
    try {
      undoDraftBatch(this.host.drafts, state.files, () => this.close()); this.host.lsp.sync();
      this.host.status("已撤销本次整批草稿修改 · 没有改动磁盘文件");
    } catch { this.update({ ...state, error: "部分文件已继续编辑或保存，未整批撤销；请使用各文件撤销或手动调整" }); }
  }
}
