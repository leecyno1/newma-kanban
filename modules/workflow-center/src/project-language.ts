import { ChangeSet, Text, Transaction, type Extension } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { EditorView, keymap } from "@codemirror/view";
import { LSPClient, LSPPlugin, Workspace as LspWorkspace, serverDiagnostics, type WorkspaceFile } from "@codemirror/lsp-client";
import { lintGutter, openLintPanel, setDiagnostics } from "@codemirror/lint";
import { autocompletion } from "@codemirror/autocomplete";
import { codeOffset, projectCompletionSource } from "./project-completion";
import { ProjectRename, type RenameState } from "./project-rename";
import { ProjectQuickFix, type QuickFixState } from "./project-quick-fix";
import { ProjectCodeHints } from "./project-code-hints";
import type { Workspace } from "./project-editor-drafts";
import { rememberCodeLocation } from "./project-editor-navigation";
import type { createLocalSessionClient } from "./local-session-client";

const ROOT = "file:///workspace/";
const uriFor = (path: string) => ROOT + path.split("/").map(encodeURIComponent).join("/");
function pathFor(uri: string) {
  if (!uri.startsWith(ROOT)) throw new Error("定义不在当前工程中");
  const path = decodeURIComponent(uri.slice(ROOT.length));
  if (!path || path.startsWith("/") || path.split("/").some(p => p === ".." || p === ".")) throw new Error("定义路径无效");
  return path;
}
const languageFor = (path: string) => /\.tsx$/i.test(path) ? "typescriptreact" : /\.jsx$/i.test(path) ? "javascriptreact"
  : /\.(ts|mts|cts)$/i.test(path) ? "typescript" : /\.(js|mjs|cjs)$/i.test(path) ? "javascript" : "";
type OpenFile = WorkspaceFile & { view: EditorView | null };
type Location = { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
type NavigationKind = "reference" | "definition";
type Locations = { locations: Location[]; excluded: number; truncated: boolean };
export type Reference = { location: Location; path: string; text: string; modified: string; preview: string; kind?: NavigationKind };
export type ReferenceResults = { items: Reference[]; excluded: number; truncated: boolean; loading?: boolean; error?: string;
  kind?: NavigationKind; focus?: boolean };
export type DocumentSymbol = { name: string; kind: number; range: Location["range"]; depth: number };
export type DocumentSymbols = { items: DocumentSymbol[]; truncated: boolean };
export type ProjectProblem = { path: string; text: string; range: Location["range"]; severity: number; message: string; code?: string | number; source?: string };

export class DraftLanguageWorkspace extends LspWorkspace {
  files: OpenFile[] = [];
  onView?: (uri: string, view: EditorView) => void;
  constructor(client: LSPClient, readonly drafts: Workspace) { super(client); this.reconcile(); }
  reconcile() {
    for (const file of [...this.files]) {
      if (!this.drafts.files.has(pathFor(file.uri))) { this.client.didClose(file.uri); this.files.splice(this.files.indexOf(file), 1); }
    }
    for (const [path, draft] of this.drafts.files) {
      if (!languageFor(path) || this.getFile(uriFor(path))) continue;
      const file: OpenFile = { uri: uriFor(path), languageId: languageFor(path), version: 0,
        doc: Text.of(draft.text.split("\n")), view: null, getView() { return this.view; } };
      this.files.push(file); this.client.didOpen(file);
    }
  }
  syncFiles() {
    this.reconcile();
    const updates = [];
    for (const file of this.files) {
      const draft = this.drafts.files.get(pathFor(file.uri))!;
      const plugin = file.view && LSPPlugin.get(file.view);
      const doc = file.view?.state.doc || Text.of(draft.text.split("\n"));
      if (file.doc.eq(doc)) { plugin?.clear(); continue; }
      const changes = plugin && plugin.syncedDoc.eq(file.doc) ? plugin.unsyncedChanges
        : ChangeSet.of({ from: 0, to: file.doc.length, insert: doc }, file.doc.length);
      updates.push({ file, prevDoc: file.doc, changes }); file.doc = doc; file.version++; plugin?.clear();
    }
    // TS-LS rechecks changed documents, not every dependent open buffer. A
    // versioned no-op requests fresh diagnostics for the visible dependent.
    if (updates.length) for (const file of this.files) {
      if (file.view && !updates.some(update => update.file === file)) {
        file.version++; updates.push({ file, prevDoc: file.doc, changes: ChangeSet.empty(file.doc.length) });
      }
    }
    return updates;
  }
  openFile(uri: string, _language: string, view: EditorView) {
    this.reconcile();
    const file = this.getFile(uri) as OpenFile | null;
    if (!file) return;
    file.view = view;
    // A newly visible editor needs fresh diagnostics; hidden drafts stayed open.
    // openFile runs inside CM's plugin constructor: querying that plugin here
    // would recursively construct it. Wait until the view has finished mounting.
    queueMicrotask(() => {
      if (file.view !== view) return;
      this.client.sync(); this.client.didClose(uri); this.client.didOpen(file);
      this.onView?.(uri, view);
    });
  }
  closeFile(uri: string, view: EditorView) {
    const file = this.getFile(uri) as OpenFile | null;
    if (file?.view === view) file.view = null;
    this.client.sync();
  }
}

export class ProjectLanguage {
  readonly lsp: LSPClient;
  readonly workspace: DraftLanguageWorkspace;
  readonly rename: ProjectRename;
  readonly quickFix: ProjectQuickFix;
  readonly hints: ProjectCodeHints;
  private socket: WebSocket;
  private disposed = false;
  private handlers = new Set<(message: string) => void>();
  private pendingViews = new Map<string, (view: EditorView | null) => void>();
  private navigation = 0;
  private referenceGeneration = 0;
  private referenceController?: AbortController;
  private referenceSource?: { view: EditorView; doc: Text; head: number; kind: NavigationKind };
  private formatRequest?: object;
  private problems = new Map<string, ProjectProblem[]>();
  get ready() { return !this.disposed && !!this.lsp.serverCapabilities; }
  get symbolsReady() { return this.ready && !!this.lsp.serverCapabilities?.documentSymbolProvider; }
  get quickFixReady() { return this.ready && !!this.lsp.serverCapabilities?.codeActionProvider
    && this.lsp.serverCapabilities?.experimental?.newmaQuickFix === true; }
  get formatReady() { return this.ready && !!this.lsp.serverCapabilities?.documentFormattingProvider
    && this.lsp.serverCapabilities?.experimental?.newmaDocumentFormatting === true && !this.formatRequest; }
  filePath(uri: string) { return pathFor(uri); }
  fileUri(path: string) { return uriFor(path); }
  currentProblems(path: string) { return (this.problems.get(path) || []).filter(item => item.text === this.drafts.files.get(path)?.text); }
  constructor(readonly api: ReturnType<typeof createLocalSessionClient>, readonly taskId: string, readonly targetId: string,
    readonly drafts: Workspace, readonly choose: (path: string) => void, readonly status: (text: string) => void,
    readonly showReferences: (results: ReferenceResults | undefined) => void = () => {},
    renameChanged: (state: RenameState | undefined) => void = () => {}, private readonly canEdit: () => boolean = () => false,
    private readonly problemsChanged: (problems: ProjectProblem[]) => void = () => {},
    quickFixChanged: (state: QuickFixState | undefined) => void = () => {}) {
    const diagnostics = serverDiagnostics();
    this.lsp = new LSPClient({ rootUri: ROOT, timeout: 20000, workspace: client => new DraftLanguageWorkspace(client, drafts),
      extensions: [diagnostics, lintGutter(), keymap.of([
        { key: "F12", run: view => { void this.definition(view); return true; }, preventDefault: true },
        { key: "Shift-F12", run: view => { void this.references(view); return true; }, preventDefault: true },
        { key: "F2", run: view => { void this.rename.begin(view); return true; }, preventDefault: true },
        { key: "Mod-Shift-m", run: openLintPanel, preventDefault: true },
      ])], notificationHandlers: {
        "textDocument/publishDiagnostics": (client, params) => {
          if (this.disposed) return true;
          const file = client.workspace.getFile(params.uri);
          // Only report buffers this editor opened, never an unrequested project scan.
          if (!file) return true;
          const path = pathFor(params.uri), draft = drafts.files.get(path);
          const text = file.getView()?.state.doc.toString() ?? draft?.text;
          if (!draft || text !== draft.text || file.doc.toString() !== text || draft.changedOnDisk) return true;
          const handled = diagnostics.notificationHandlers!["textDocument/publishDiagnostics"]!(client, params);
          this.problems.set(path, params.diagnostics.map((item: Pick<ProjectProblem, "range" | "severity" | "message" | "code" | "source">) => ({ path, text, range: item.range,
            severity: item.severity || 3, message: item.message, code: item.code, source: item.source })));
          this.publishProblems();
          if (handled) this.status(`异步诊断 · ${params.diagnostics.length} 项 · 含未保存草稿`);
          return true;
        }, "window/logMessage": () => true, "window/showMessage": () => true,
      }, unhandledNotification: () => {} });
    this.workspace = this.lsp.workspace as DraftLanguageWorkspace;
    this.rename = new ProjectRename(this, renameChanged, canEdit);
    this.quickFix = new ProjectQuickFix(this, quickFixChanged, canEdit);
    this.hints = new ProjectCodeHints(this);
    this.workspace.onView = (uri, view) => this.pendingViews.get(uri)?.(view);
    this.socket = api.languageSocket(taskId, targetId);
    status("正在连接代码分析…");
    this.socket.addEventListener("message", event => {
      if (this.disposed) return;
      const message = JSON.parse(event.data);
      if (message.type === "ready") {
        this.lsp.connect({ send: value => { if (!this.disposed && this.socket.readyState === 1) this.socket.send(value); },
          subscribe: handler => this.handlers.add(handler), unsubscribe: handler => this.handlers.delete(handler) });
        void this.lsp.initializing.then(() => { if (!this.disposed) status("代码分析就绪 · TypeScript / JavaScript"); })
          .catch(() => { if (!this.disposed) status("代码分析连接失败，可点击重连；草稿保留"); });
      } else if (message.type === "error") status(message.message);
      else for (const handler of this.handlers) handler(event.data);
    });
    this.socket.addEventListener("close", () => {
      if (!this.disposed) { status("代码分析已断开，可点击重连；草稿保留"); this.dispose(); }
    });
    this.socket.addEventListener("error", () => { if (!this.disposed) status("代码分析暂不可用，可点击重连"); });
  }
  extension(path: string): Extension { return languageFor(path) && !this.disposed ? [this.lsp.plugin(uriFor(path), languageFor(path)),
    this.hints.extension(),
    autocompletion({ override: [projectCompletionSource(this.lsp, view => !this.disposed
      && this.workspace.getFile(uriFor(path))?.getView() === view && this.drafts.selected === path, this.status)] })] : []; }
  changed(view: EditorView) {
    if (this.disposed) return;
    this.closeReferences();
    // TS-LS publishes unversioned diagnostics. Clear old marks while editing;
    // these are asynchronous hints, never a build/save gate or persistent result.
    view.dispatch(setDiagnostics(view.state, [])); this.status("分析中 · 未保存草稿");
    // Other open files can depend on this draft. Do not retain their old hints.
    this.problems.clear(); this.problemsChanged([]);
    this.rename.changed();
    this.quickFix.changed();
  }
  private publishProblems() {
    for (const [path, items] of this.problems) {
      const draft = this.drafts.files.get(path);
      if (!draft || draft.changedOnDisk || items.some(item => item.text !== draft.text)) this.problems.delete(path);
    }
    this.problemsChanged([...this.problems.values()].flat());
  }
  closeReferences(focus = false) {
    if (this.referenceController && !this.referenceController.signal.aborted && !this.disposed)
      this.status(`已停止等待${this.referenceSource?.kind === "definition" ? "定义" : "引用"}结果`);
    this.referenceGeneration++; this.navigation++; this.referenceController?.abort(); this.referenceController = undefined;
    this.referenceSource = undefined; this.showReferences(undefined);
    if (focus) this.workspace.getFile(uriFor(this.drafts.selected))?.getView()?.focus();
  }
  retryReferences() {
    const source = this.referenceSource;
    if (source && source.view.state.doc === source.doc && this.workspace.getFile(uriFor(this.drafts.selected))?.getView() === source.view) {
      if (source.kind === "definition") void this.definition(source.view, source.head);
      else void this.references(source.view, source.head);
    } else this.status(`${source?.kind === "definition" ? "定义" : "引用"}源已变化，请在代码中重新查找`);
  }
  async documentSymbols(view: EditorView): Promise<DocumentSymbols> {
    const plugin = LSPPlugin.get(view), document = view.state.doc;
    if (!plugin || !this.ready || !this.lsp.serverCapabilities?.documentSymbolProvider) throw new Error("当前代码分析不支持文件符号");
    this.lsp.sync();
    const result = await this.lsp.request<unknown, DocumentSymbols>("textDocument/documentSymbol", { textDocument: { uri: plugin.uri } });
    if (this.disposed || this.workspace.getFile(plugin.uri)?.getView() !== view || this.drafts.selected !== pathFor(plugin.uri)
      || view.state.doc !== document) throw new Error("文件或草稿已变化，请重新读取符号");
    return result;
  }
  async format(view: EditorView) {
    const plugin = LSPPlugin.get(view), document = view.state.doc;
    if (!plugin || !this.formatReady || !this.canEdit() || view.state.readOnly || this.drafts.operation) return;
    const path = pathFor(plugin.uri), draft = this.drafts.files.get(path), request = {};
    if (!draft || draft.saving || draft.changedOnDisk || draft.unconfirmed || !draft.disk.editable) {
      this.status("请先核验文件状态，再格式化草稿"); return;
    }
    const version = draft.disk.modified;
    const current = () => !this.disposed && this.formatRequest === request;
    this.formatRequest = request; this.lsp.sync(); this.status("正在格式化当前草稿…");
    try {
      // Match this editor's default two-space indent; no project scripts or formatter plugins run.
      const edits = await this.lsp.request<unknown, { range: Location["range"]; newText: string }[]>("textDocument/formatting", {
        textDocument: { uri: plugin.uri }, options: { tabSize: 2, insertSpaces: true } });
      if (!current()) return;
      if (!this.canEdit() || view.state.readOnly || this.drafts.operation || draft.saving || draft.changedOnDisk || draft.unconfirmed
        || !draft.disk.editable || draft.disk.modified !== version || this.workspace.getFile(plugin.uri)?.getView() !== view
        || this.drafts.selected !== path || view.state.doc !== document) {
        this.status("文件、草稿或编辑权限已变化，未应用格式化"); return;
      }
      const changes = edits.map(edit => ({ from: codeOffset(document, edit.range.start), to: codeOffset(document, edit.range.end), insert: edit.newText }))
        .sort((a, b) => a.from - b.from || a.to - b.to);
      for (let i = 0; i < changes.length; i++) {
        const edit = changes[i]!, previous = changes[i - 1];
        if (edit.to < edit.from || previous && (previous.to > edit.from || previous.from === edit.from && previous.to === edit.from))
          throw new Error("格式化范围冲突，未应用改动");
      }
      const formatted = ChangeSet.of(changes, document.length);
      if (formatted.empty) { this.status("当前文件无需格式化"); return; }
      view.dispatch({ changes: formatted, annotations: [Transaction.userEvent.of("input.format"), isolateHistory.of("full")] });
      this.status("已格式化当前草稿 · 可撤销，尚未保存");
    } catch (error) { if (current()) this.status(error instanceof Error ? error.message : "格式化暂不可用，请手动重试；草稿保留"); }
    finally { if (current()) this.formatRequest = undefined; }
  }
  async references(view: EditorView, head = view.state.selection.main.head) {
    await this.findLocations(view, head, "reference");
  }
  private async findLocations(view: EditorView, head: number, kind: NavigationKind, initial?: Locations, focus = true) {
    const plugin = LSPPlugin.get(view), generation = ++this.referenceGeneration;
    if (!plugin || this.disposed || !this.lsp.serverCapabilities) { this.status("代码分析尚未就绪"); return; }
    const label = kind === "definition" ? "定义" : "引用";
    this.referenceController?.abort();
    const controller = this.referenceController = new AbortController();
    this.referenceSource = { view, doc: view.state.doc, head, kind };
    this.navigation++; this.showReferences({ items: [], excluded: 0, truncated: false, loading: true, kind, focus }); this.lsp.sync();
    const snapshots = new Map([...this.drafts.files].map(([path, draft]) => [path, { text: draft.text, modified: draft.disk.modified }]));
    const current = () => !this.disposed && generation === this.referenceGeneration && this.workspace.getFile(plugin.uri)?.getView() === view
      && [...snapshots].every(([path, snapshot]) => this.drafts.files.get(path)?.text === snapshot.text);
    const fail = (error: string) => {
      this.showReferences({ items: [], excluded: 0, truncated: false, error, kind }); this.status(`${label}读取未完成 · 可在结果区重试`);
    };
    const timer = setTimeout(() => {
      if (!current()) return;
      this.referenceGeneration++; controller.abort();
      fail(`${label}读取超时，请手动重试；草稿保留。`);
    }, 20000);
    controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    this.status(`正在查找语义${label}…`);
    try {
      const result = initial || await this.lsp.request<unknown, Locations>("textDocument/references", {
        textDocument: { uri: plugin.uri }, position: plugin.toPosition(head), context: { includeDeclaration: true } });
      if (!current()) return;
      const documents = new Map(snapshots), inaccessible = new Set<string>();
      // Read each unopened file once, at most four at a time. Closing the panel
      // cancels these HTTP reads, not the language server's underlying work.
      const paths = [...new Set(result.locations.map(item => pathFor(item.uri)))].filter(path => !documents.has(path));
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, paths.length) }, async () => {
        while (current() && next < paths.length) {
          const path = paths[next++]!;
          try { documents.set(path, await this.api.projectDocument(this.taskId, this.targetId, path, controller.signal)); }
          catch { if (!controller.signal.aborted) inaccessible.add(path); }
        }
      }));
      if (!current()) return;
      let excluded = result.excluded;
      const items: Reference[] = [];
      for (const location of result.locations) {
        const path = pathFor(location.uri), document = documents.get(path);
        if (!document || inaccessible.has(path)) { excluded++; continue; }
        items.push({ location, path, text: document.text, modified: document.modified, kind,
          preview: document.text.split("\n")[location.range.start.line]?.trim().slice(0, 180) || "" });
      }
      this.showReferences({ items, excluded, truncated: result.truncated, kind });
      this.status(`找到 ${items.length} 处工程${label} · ${kind === "definition" ? "请选择目标" : "含声明和未保存草稿"}`);
    } catch (error) { if (current()) fail(error instanceof Error ? error.message : `${label}暂不可用，请手动重试`); }
    finally { clearTimeout(timer); if (this.referenceController === controller) this.referenceController = undefined; }
  }
  async openReference(item: Reference) {
    const generation = ++this.navigation, source = this.drafts.selected;
    const label = item.kind === "definition" ? "定义" : "引用";
    const origin = document.activeElement;
    const current = () => !this.disposed && generation === this.navigation && this.drafts.selected === source;
    try {
      let draft = this.drafts.files.get(item.path);
      if (draft && (draft.text !== item.text || draft.changedOnDisk)) throw new Error(`${label}草稿已变化，请重新查找`);
      const disk = await this.api.projectDocument(this.taskId, this.targetId, item.path);
      if (!current()) return;
      if (disk.modified !== item.modified) throw new Error(`${label}文件已变化，请重新查找`);
      if (!draft) {
        if (disk.text !== item.text) throw new Error(`${label}文件已变化，请重新查找`);
        draft = { disk, text: disk.text }; this.drafts.files.set(item.path, draft);
      }
      if (draft.text !== item.text || draft.changedOnDisk) throw new Error(`${label}草稿已变化，请重新查找`);
      let target = this.workspace.getFile(item.location.uri)?.getView();
      if (!target) target = await new Promise<EditorView | null>(resolve => {
        const timer = setTimeout(() => done(null), 5000);
        const done = (next: EditorView | null) => { clearTimeout(timer); this.pendingViews.delete(item.location.uri); resolve(next); };
        this.pendingViews.set(item.location.uri, done); this.choose(item.path);
      });
      if (!target || this.disposed || generation !== this.navigation || this.drafts.selected !== item.path) return;
      if (target.state.doc.toString() !== item.text) throw new Error(`${label}文件已变化，请重新查找`);
      const anchor = codeOffset(target.state.doc, item.location.range.start), head = codeOffset(target.state.doc, item.location.range.end);
      if (source === item.path) { rememberCodeLocation(this.drafts); this.drafts.listeners?.forEach(listener => listener(false)); }
      target.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
      if (document.activeElement === origin || !origin?.isConnected && document.activeElement === document.body) target.focus();
      this.status(`已定位${label} · ` + item.path);
    } catch (error) { if (!this.disposed && generation === this.navigation) this.status(error instanceof Error ? error.message : `${label}暂不可用`); }
  }
  async definition(view: EditorView, head = view.state.selection.main.head) {
    this.closeReferences();
    const plugin = LSPPlugin.get(view), generation = ++this.navigation;
    const origin = document.activeElement;
    if (!plugin || this.disposed || !this.lsp.serverCapabilities) { this.status("代码分析尚未就绪"); return; }
    const stillCurrent = () => !this.disposed && generation === this.navigation && this.workspace.getFile(plugin.uri)?.getView() === view;
    this.lsp.sync();
    try {
      await this.lsp.withMapping(async mapping => {
        const requestPosition = plugin.toPosition(head);
        const result = await this.lsp.request<unknown, Location[] | Location | null>("textDocument/definition", {
          textDocument: { uri: plugin.uri }, position: requestPosition });
        if (!stillCurrent()) return;
        const locations = [...new Map((Array.isArray(result) ? result : result ? [result] : [])
          .map(location => [JSON.stringify([location.uri, location.range]), location])).values()];
        if (locations.length > 1) {
          // Convert ranges for already-open drafts before taking preview snapshots.
          // The server answered against the documents at request time, not now.
          const choices = locations.slice(0, 200).map(location => {
            if (!mapping.getMapping(location.uri)) return location;
            const file = this.workspace.getFile(location.uri)!;
            const doc = file.getView()?.state.doc || Text.of(this.drafts.files.get(pathFor(location.uri))!.text.split("\n"));
            const mapped = (point: Location["range"]["start"]) => {
              const offset = mapping.mapPosition(location.uri, point), line = doc.lineAt(offset);
              return { line: line.number - 1, character: offset - line.from };
            };
            return { uri: location.uri, range: { start: mapped(location.range.start), end: mapped(location.range.end) } };
          });
          await this.findLocations(view, mapping.mapPosition(plugin.uri, requestPosition), "definition",
            { locations: choices, excluded: 0, truncated: locations.length > choices.length }, document.activeElement === origin);
          return;
        }
        const location = locations[0];
        if (!location) { this.status("此处未找到定义"); return; }
        let target = view;
        if (location.uri !== plugin.uri) {
          const path = pathFor(location.uri);
          if (!this.drafts.files.has(path)) {
            const disk = await this.api.projectDocument(this.taskId, this.targetId, path);
            if (!stillCurrent()) return;
            this.drafts.files.set(path, { disk, text: disk.text });
          }
          target = await new Promise<EditorView | null>(resolve => {
            const timer = setTimeout(() => done(null), 5000);
            const done = (next: EditorView | null) => { clearTimeout(timer); this.pendingViews.delete(location.uri); resolve(next); };
            this.pendingViews.set(location.uri, done); this.choose(path);
          }) as EditorView;
        }
        if (!target || this.disposed || generation !== this.navigation || this.drafts.selected !== pathFor(location.uri)) return;
        const position = mapping.getMapping(location.uri) ? mapping.mapPosition(location.uri, location.range.start)
          : plugin.fromPosition(location.range.start, target.state.doc);
        if (location.uri === plugin.uri) { rememberCodeLocation(this.drafts); this.drafts.listeners?.forEach(listener => listener(false)); }
        target.dispatch({ selection: { anchor: position }, effects: EditorView.scrollIntoView(position, { y: "center" }) });
        if (document.activeElement === origin || !origin?.isConnected && document.activeElement === document.body) target.focus();
        this.status("已定位定义 · " + pathFor(location.uri));
      });
    } catch (error) { if (stillCurrent()) this.status(error instanceof Error ? error.message : "定义暂不可用"); }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.navigation++;
    this.problems.clear(); this.problemsChanged([]);
    this.rename.close();
    this.quickFix.close();
    this.closeReferences();
    for (const done of this.pendingViews.values()) done(null);
    for (const file of this.workspace.files) { const view = file.getView(); if (view) { this.hints.close(view); view.dispatch(setDiagnostics(view.state, [])); } }
    this.lsp.disconnect(); this.handlers.clear(); this.socket.close();
  }
}
