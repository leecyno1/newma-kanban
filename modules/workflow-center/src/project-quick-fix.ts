import { LSPPlugin } from "@codemirror/lsp-client";
import type { EditorView } from "@codemirror/view";
import type { ProjectLanguage, ProjectProblem } from "./project-language";
import type { ProjectDocument } from "./local-session-client";
import { renameFile } from "./project-rename";
import { applyDraftBatch, undoDraftBatch } from "./project-draft-batch";
import type { TextFileChange } from "./project-text-change";

type Edit = { range: ProjectProblem["range"]; newText: string };
type Fix = { title: string; edit?: { changes: Record<string, Edit[]> }; disabled?: { reason: string } };
type Fixes = { items: Fix[]; truncated: boolean };
export type QuickFixState = Fixes & { phase: "loading" | "choosing" | "previewing" | "preview" | "applying" | "applied" | "stale";
  files: TextFileChange[]; title?: string; error?: string; focusRequest: number };

export class ProjectQuickFix {
  state?: QuickFixState;
  private generation = 0;
  private snapshots = new Map<string, { text: string; modified: string }>();
  private source?: { view: EditorView; uri: string; range: ProjectProblem["range"]; diagnostics: object[]; origin: Element | null };
  constructor(readonly host: ProjectLanguage, readonly notify: (state: QuickFixState | undefined) => void, readonly allowed: () => boolean) {}
  private update(state?: QuickFixState) { this.state = state; this.notify(state); }
  focusPanel(panel: HTMLElement | null) {
    if (this.state?.phase === "stale" || !this.source) return;
    const active = document.activeElement;
    if (active === this.source.origin || !!active && this.source.view.dom.contains(active)) panel?.focus({ preventScroll: true });
  }
  close(focus = false) {
    this.generation++; this.source = undefined; this.update();
    if (focus) this.host.workspace.getFile(this.host.fileUri(this.host.drafts.selected))?.getView()?.focus();
  }
  changed() {
    if (this.state && !["applied", "stale"].includes(this.state.phase)) {
      this.generation++; this.update({ ...this.state, phase: "stale", error: "草稿已变化，请重新读取快速修复；未应用改动" });
    }
  }
  private available() { return this.host.quickFixReady && this.allowed() && !this.host.drafts.operation
    && ![...this.host.drafts.files.values()].some(draft => draft.saving); }
  private snapshot() { return new Map([...this.host.drafts.files].map(([path, draft]) => [path, { text: draft.text, modified: draft.disk.modified }])); }
  private unchanged() { return [...this.snapshots].every(([path, snapshot]) => {
    const draft = this.host.drafts.files.get(path);
    return draft?.text === snapshot.text && draft.disk.modified === snapshot.modified && !draft.changedOnDisk && !draft.unconfirmed;
  }); }
  private query() {
    const source = this.source!;
    return this.host.lsp.request<unknown, Fixes>("textDocument/codeAction", { textDocument: { uri: source.uri },
      range: source.range, context: { only: ["quickfix"], diagnostics: source.diagnostics } });
  }
  async begin(view: EditorView) {
    if (!this.available() || view.state.readOnly) return;
    const plugin = LSPPlugin.get(view);
    if (!plugin) return;
    const path = this.host.filePath(plugin.uri), draft = this.host.drafts.files.get(path);
    if (!draft?.disk.editable || draft.changedOnDisk || draft.unconfirmed) { this.host.status("请先核验文件状态，再读取快速修复"); return; }
    this.host.rename.close(); this.host.closeReferences();
    const generation = ++this.generation, doc = view.state.doc, selection = view.state.selection.main;
    this.host.lsp.sync(); this.snapshots = this.snapshot();
    const range = { start: plugin.toPosition(selection.from), end: plugin.toPosition(selection.to) };
    const before = (a: typeof range.start, b: typeof range.start) => a.line < b.line || a.line === b.line && a.character <= b.character;
    const diagnostics = this.host.currentProblems(path).filter(item => before(item.range.start, range.end) && before(range.start, item.range.end))
      .map(({ range, code, message, severity, source }) => ({ range, code, message, severity, source }));
    this.source = { view, uri: plugin.uri, range, diagnostics, origin: document.activeElement };
    const state: QuickFixState = { phase: "loading", items: [], truncated: false, files: [], focusRequest: generation };
    this.update(state);
    try {
      const result = diagnostics.length ? await this.query() : { items: [], truncated: false };
      if (generation !== this.generation) return;
      if (!this.available() || !this.unchanged() || view.state.doc !== doc || !view.state.selection.main.eq(selection) || this.host.drafts.selected !== path
        || this.host.workspace.getFile(plugin.uri)?.getView() !== view) throw new Error("文件或草稿已变化，请重新读取快速修复");
      this.update({ ...state, ...result, phase: "choosing" });
    } catch (error) { if (generation === this.generation) this.update({ ...state, phase: "stale", error: error instanceof Error ? error.message : "快速修复暂不可用" }); }
  }
  async preview(index: number) {
    const state = this.state, fix = state?.items[index], source = this.source;
    if (!state || !fix?.edit || fix.disabled || !source || !this.available() || !["choosing", "preview"].includes(state.phase)) return;
    const generation = ++this.generation;
    const current = () => generation === this.generation && this.available() && this.unchanged()
      && this.host.drafts.selected === this.host.filePath(source.uri) && this.host.workspace.getFile(source.uri)?.getView() === source.view;
    this.update({ ...state, phase: "previewing", title: fix.title, files: [], error: "" });
    try {
      if (!current()) throw new Error("文件或草稿已变化，请重新读取快速修复");
      const loaded = new Map<string, ProjectDocument>();
      for (const uri of Object.keys(fix.edit.changes)) {
        const path = this.host.filePath(uri), disk = await this.host.api.projectDocument(this.host.taskId, this.host.targetId, path);
        if (!current()) throw new Error("文件或草稿已变化，请重新读取快速修复");
        const draft = this.host.drafts.files.get(path);
        if (disk.path !== path || disk.targetId !== this.host.targetId || !disk.editable
          || draft && (draft.disk.modified !== disk.modified || draft.disk.text !== disk.text)) throw new Error("相关文件只读或磁盘已变化，整批未应用");
        loaded.set(path, disk);
      }
      if (new Set([...this.host.drafts.files.keys(), ...loaded.keys()]).size > 80) throw new Error("修复涉及超过80个打开文件，请在原 IDE 处理");
      for (const [path, disk] of loaded) if (!this.host.drafts.files.has(path)) this.host.drafts.files.set(path, { disk, text: disk.text });
      this.snapshots = this.snapshot(); this.host.lsp.sync();
      // Re-query after opening affected buffers: never apply unversioned edits
      // discovered against different disk contents or hidden drafts.
      const result = await this.query();
      if (!current()) throw new Error("文件或草稿已变化，请重新读取快速修复");
      const matches = result.items.filter(item => item.title === fix.title && item.edit && !item.disabled);
      if (matches.length !== 1) throw new Error("修复方案已变化或不唯一，请重新读取");
      const files: TextFileChange[] = [];
      for (const [uri, edits] of Object.entries(matches[0]!.edit!.changes)) {
        const path = this.host.filePath(uri), disk = loaded.get(path), draft = this.host.drafts.files.get(path);
        if (!disk || !draft) throw new Error("关联文件集合已变化，请重新读取快速修复");
        if (edits.length) files.push(renameFile(path, disk, draft.text, edits));
      }
      if (!files.length) throw new Error("此方案没有文本改动");
      this.update({ ...state, phase: "preview", title: fix.title, files, error: "" });
    } catch (error) { if (generation === this.generation) this.update({ ...state, phase: "stale", files: [], error: error instanceof Error ? error.message : "修复预览失败，未应用" }); }
  }
  async apply() {
    const state = this.state;
    if (state?.phase !== "preview" || !this.available()) return;
    const generation = ++this.generation;
    this.update({ ...state, phase: "applying", error: "" });
    try {
      for (const file of state.files) {
        const disk = await this.host.api.projectDocument(this.host.taskId, this.host.targetId, file.path);
        if (generation !== this.generation) return;
        if (!disk.editable || disk.modified !== file.disk.modified || disk.text !== file.disk.text) throw new Error("磁盘内容已变化，整批未应用，请重新预览");
      }
      if (!this.available() || !this.unchanged()) throw new Error("草稿或权限已变化，整批未应用，请重新预览");
      applyDraftBatch(this.host.drafts, state.files, () => this.update({ ...state, phase: "applied" }));
      this.host.lsp.sync();
      this.host.status(`快速修复已应用到 ${state.files.length} 个文件草稿 · 可撤销，尚未保存`);
    } catch (error) { if (generation === this.generation) this.update({ ...state, phase: "stale", error: error instanceof Error ? error.message : "修复未应用" }); }
  }
  undoBatch() {
    const state = this.state;
    if (state?.phase !== "applied" || !this.available()) return;
    try {
      undoDraftBatch(this.host.drafts, state.files, () => this.close(true)); this.host.lsp.sync();
      this.host.status("已撤销本次快速修复 · 没有改动磁盘文件");
    } catch (error) { this.update({ ...state, error: error instanceof Error ? error.message : "未整批撤销" }); }
  }
}
