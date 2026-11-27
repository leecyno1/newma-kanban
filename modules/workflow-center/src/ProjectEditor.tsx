import { lazy, Suspense, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { editorWorkspace, receiveDocument, type FileDraft } from "./project-editor-drafts";
import { saveAllDrafts, saveDraft, verifyDraftSave } from "./project-editor-save";
import { ProjectSaveAll } from "./ProjectSaveAll";
import { ProjectFileActions } from "./ProjectFileActions";
import { ProjectContentSearch } from "./ProjectContentSearch";
import { ProjectFileSearch } from "./ProjectFileSearch";
import { ProjectDirectory } from "./ProjectDirectory";
import { ProjectEditorTabs } from "./ProjectEditorTabs";
import { ProjectReferences } from "./ProjectReferences";
import { ProjectProblems } from "./ProjectProblems";
import { closeEditorTabs, editorTabPaths, forgetEditorTab, openEditorTab } from "./project-editor-tabs";
import { rememberCodeLocation, travelCodeLocation, type CodeLocation } from "./project-editor-navigation";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { scrollConversationTarget } from "./conversation-scroll";
import type { EditorFocusRequest } from "./CodeEditor";
import { CodeEditorSurface } from "./CodeEditorSurface";
import type { ProjectDocument, ProjectTextMatch } from "./local-session-client";
import type { ProjectLanguage, ReferenceResults, ProjectProblem } from "./project-language";
import type { RenameState } from "./project-rename";
import type { QuickFixState } from "./project-quick-fix";
import type { CodeQuote } from "./code-quote";
import { cacheMergePlan, createMergePlan, mergePlanCurrent, pendingMergePlan } from "./project-editor-merge";
import { useProjectDiskSync } from "./use-project-disk-sync";

const ProjectRenamePanel = lazy(() => import("./ProjectRenamePanel").then(module => ({ default: module.ProjectRenamePanel })));
const ProjectQuickFixPanel = lazy(() => import("./ProjectQuickFixPanel").then(module => ({ default: module.ProjectQuickFixPanel })));
const ProjectMergePanel = lazy(() => import("./ProjectMergePanel").then(module => ({ default: module.ProjectMergePanel })));
export function ProjectEditor({ taskId, targetId, client, requestedPath, initialView, disabled, editable = false, languageEnabled = false, fileOperations = true, source = false, quote, onFileOperation }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>; requestedPath?: { path: string; line?: number; column?: number; focusRequest?: EditorFocusRequest }; disabled: boolean; editable?: boolean; languageEnabled?: boolean;
  quote?: (selection: CodeQuote) => string | undefined;
  fileOperations?: boolean;
  source?: boolean;
  initialView?: { open: boolean; mode: "files" | "search" | "summary"; origin: Element | null; focus: boolean };
  onFileOperation?: (document: ProjectDocument) => void;
}) {
  // Keep drafts/unload checks under the real connection. File and analysis
  // requests use source-scoped routes; this cannot change the CLI connection.
  const filesClient = useMemo(() => source ? { ...client,
    projectFiles: (_id: string, _target: string, q: string, signal?: AbortSignal) => client.sourceProjectFiles(taskId, q, signal, targetId),
    projectDirectory: (_id: string, _target: string, directory: string, offset: number, signal?: AbortSignal) => client.sourceProjectDirectory(taskId, targetId, directory, offset, signal),
    searchProjectContent: (_id: string, _target: string, q: string, caseSensitive: boolean, signal?: AbortSignal) => client.searchSourceProjectContent(taskId, q, caseSensitive, signal, targetId),
    projectDocument: (_id: string, _target: string, path: string, signal?: AbortSignal) => client.sourceProjectDocument(taskId, targetId, path, signal),
    watchProjectDocument: client.watchSourceProjectDocument,
    saveProjectDocument: (_id: string, document: ProjectDocument, text: string) => client.saveSourceProjectDocument(taskId, document, text),
    createProjectDocument: (_id: string, _target: string, path: string) => client.createSourceProjectDocument(taskId, targetId, path),
    renameProjectDocument: (_id: string, document: ProjectDocument, destination: string) => client.renameSourceProjectDocument(taskId, document, destination),
    languageSocket: (_id: string, _target: string) => client.languageSocket(taskId, targetId, true),
  } : client, [client, source, taskId, targetId]);
  const workspace = editorWorkspace(client, taskId, targetId);
  const panelId = useId();
  const loadFiles = useCallback((query: string, signal: AbortSignal) => filesClient.projectFiles(taskId, targetId, query, signal), [filesClient, taskId, targetId]);
  const loadDirectory = useCallback((directory: string, offset: number, signal: AbortSignal) => filesClient.projectDirectory(taskId, targetId, directory, offset, signal), [filesClient, taskId, targetId]);
  const [initial] = useState(() => ({ ...initialView, focus: !!initialView?.focus && (document.activeElement === initialView.origin
    || !!initialView.origin && !initialView.origin.isConnected && document.activeElement === document.body) }));
  const [open, setOpen] = useState(!!initial.open), [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState(initial.mode === "search"), [reveal, setReveal] = useState<ProjectTextMatch>();
  const [directoryMode, setDirectoryMode] = useState(false);
  const [searchAutoFocus, setSearchAutoFocus] = useState(initial.mode !== "search" || initial.focus);
  const [fileKeys, setFileKeys] = useState(false);
  const [composing, setComposing] = useState(false);
  const [location, setLocation] = useState<CodeLocation>();
  const located = useCallback(() => setLocation(undefined), []);
  const [fileFocus, setFileFocus] = useState(initial.mode === "files" && initial.focus ? 1 : 0), [codeFocus, setCodeFocus] = useState<EditorFocusRequest>();
  const previousFocus = useRef<HTMLElement | null>(initial.origin instanceof HTMLElement ? initial.origin : null);
  const [selected, setSelected] = useState(workspace.selected), [refresh, setRefresh] = useState(0);
  const [listingRefresh, setListingRefresh] = useState(0);
  const [error, setError] = useState(""), [loading, setLoading] = useState(false), [discard, setDiscard] = useState(false);
  const [returnNote, setReturnNote] = useState("");
  const returnToReference = requestedPath?.focusRequest?.returnToReference;
  useEffect(() => setReturnNote(""), [requestedPath]);
  function returnToReply() {
    setReturnNote(returnToReference?.() ? "" : "原回复不在当前已加载记录中，可用对话目录定位。");
  }
  const [readStopped, setReadStopped] = useState(false);
  const cancelFileRead = useRef<((note: string) => void) | undefined>(undefined);
  const [editorRevision, render] = useState(0);
  const [intelligence, setIntelligence] = useState<ProjectLanguage>(), [languageStatus, setLanguageStatus] = useState("");
  const [languageAttempt, setLanguageAttempt] = useState(0);
  const [references, setReferences] = useState<ReferenceResults>();
  const [problems, setProblems] = useState<ProjectProblem[]>([]);
  useEffect(() => {
    if (references?.loading || references?.error) intelligence?.closeReferences();
  }, [selected]);
  const [rename, setRename] = useState<RenameState>();
  const [quickFix, setQuickFix] = useState<QuickFixState>();
  const details = useRef<HTMLDetailsElement>(null), mounted = useRef(true), composingTarget = useRef<EventTarget | null>(null);
  const redraw = () => { workspace.persist?.(); if (mounted.current) render(i => i + 1); };
  const draft = workspace.files.get(selected);
  const merge = pendingMergePlan(draft);
  const mergeActive = !!merge;
  const dirty = draft && draft.text !== draft.disk.text;
  const filePending = workspace.operation?.status === "submitting";
  const batchPending = !!workspace.saveBatch?.running;
  const diskSyncNote = useProjectDiskSync({ client, filesClient, taskId, targetId, workspace, open, path: selected,
    busy: loading || readStopped || composing || !!draft?.saving || filePending || batchPending, readVersion: refresh });
  const canEdit = useRef(false); canEdit.current = editable && !disabled && !filePending && !batchPending;
  const saveScope = useRef({ workspace, allowed: false }); saveScope.current = { workspace, allowed: editable && !disabled };
  const searchButton = useRef<HTMLButtonElement>(null);
  const initialFocusApplied = useRef(false);
  useLayoutEffect(() => {
    if (details.current) details.current.open = open;
    if (!initialFocusApplied.current && initial.mode === "summary" && initial.focus)
      details.current?.querySelector("summary")?.focus({ preventScroll: true });
    initialFocusApplied.current = true;
  }, [open]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => () => workspace.persist?.(true), [workspace]);
  useEffect(() => { setFileKeys(false); composingTarget.current = null; setComposing(false); }, [workspace, selected, open]);
  useEffect(() => {
    const node = details.current!;
    const showSearch = () => { node.open = true; setOpen(true); setSearchAutoFocus(true); setSearchMode(true); node.querySelector<HTMLInputElement>('[aria-label="搜索工程内容"]')?.focus({ preventScroll: true }); };
    const showFiles = () => {
      if (document.activeElement?.getAttribute("aria-label") !== "查找要打开的文件") previousFocus.current = document.activeElement as HTMLElement | null;
      node.open = true; setOpen(true); setSearchMode(false); setDirectoryMode(false); setFileFocus(value => value + 1);
    };
    node.addEventListener("kb:project-search", showSearch);
    node.addEventListener("kb:project-files", showFiles);
    return () => { node.removeEventListener("kb:project-search", showSearch); node.removeEventListener("kb:project-files", showFiles); };
  }, []);
  useEffect(() => {
    const listeners = workspace.listeners ||= new Set();
    const changed = (reload = true) => { setSelected(workspace.selected); if (reload) { setRefresh(i => i + 1); setListingRefresh(i => i + 1); } redraw(); };
    listeners.add(changed); return () => { listeners.delete(changed); };
  }, [workspace]);
  useEffect(() => {
    if (!requestedPath) return;
    if (requestedPath.path !== workspace.selected || requestedPath.line) rememberCodeLocation(workspace);
    setLocation(undefined);
    const focus = requestedPath.focusRequest || { origin: document.activeElement };
    setCodeFocus(focus);
    setOpen(true); details.current!.open = true; setSelected(requestedPath.path); setSearchMode(false); openEditorTab(workspace, requestedPath.path);
    setReveal(requestedPath.line ? { path: requestedPath.path, line: requestedPath.line, column: requestedPath.column || 1, matchText: "", preview: "", matchStart: 0, matchEnd: 0 } : undefined);
    if (document.activeElement === focus.origin || !focus.origin?.isConnected && document.activeElement === document.body)
      scrollConversationTarget(details.current);
    setRefresh(i => i + 1);
  }, [requestedPath, workspace]);
  useEffect(() => {
    setDiscard(false); setError("");
    if (!open || !selected) { setLoading(false); return; }
    const controller = new AbortController(); setLoading(true); setReadStopped(false);
    const stop = (note: string) => {
      if (controller.signal.aborted) return;
      controller.abort(); clearTimeout(timer);
      if (cancelFileRead.current === stop) cancelFileRead.current = undefined;
      setLoading(false); setReadStopped(true); setError(note);
    };
    cancelFileRead.current = stop;
    const timer = setTimeout(() => stop("文件读取超时，请手动重试。"), 15000);
    const previous = workspace.files.get(selected), modified = previous?.disk.modified, pendingSave = previous?.unconfirmed;
    void filesClient.projectDocument(taskId, targetId, selected, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      const current = workspace.files.get(selected);
      if (current === previous && current?.disk.modified === modified && current?.unconfirmed === pendingSave && !(current && verifyDraftSave(workspace, current, value))) workspace.files.set(selected, receiveDocument(current, value));
      setLoading(false); redraw();
    }).catch(e => { if (!controller.signal.aborted) { setError(e instanceof Error ? e.message : "文件暂不可读"); setLoading(false); setReadStopped(true); } })
      .finally(() => { clearTimeout(timer); if (cancelFileRead.current === stop) cancelFileRead.current = undefined; });
    return () => { clearTimeout(timer); controller.abort(); if (cancelFileRead.current === stop) cancelFileRead.current = undefined; };
  }, [open, selected, refresh, filesClient, taskId, targetId, workspace]);
  useEffect(() => {
    if (!open || !selected) return;
    const focus = () => { if (!loading && !readStopped) { setRefresh(i => i + 1); setListingRefresh(i => i + 1); } };
    window.addEventListener("focus", focus); return () => window.removeEventListener("focus", focus);
  }, [open, selected, loading, readStopped]);
  async function save(item: FileDraft) {
    if (!canEdit.current || workspace.saveBatch?.running || loading || mergeActive) return;
    await saveDraft({ client: filesClient, taskId, targetId, workspace }, item);
  }
  function saveAll() {
    if (loading || mergeActive) return;
    void saveAllDrafts({ client: filesClient, taskId, targetId, workspace }, () => mounted.current && saveScope.current.workspace === workspace && saveScope.current.allowed);
  }
  function finishMerge(applied: boolean) {
    if (!merge) return;
    if (!applied) { setError("草稿、磁盘或编辑状态已变化，未应用合并结果；请保留结果并重新比较。"); return; }
    cacheMergePlan(merge.draft); redraw();
  }
  function choose(path: string, match?: ProjectTextMatch) {
    if (path !== workspace.selected || match) rememberCodeLocation(workspace);
    openEditorTab(workspace, path); setSelected(path); setReveal(match); setLocation(undefined); setCodeFocus(undefined); setRefresh(i => i + 1);
  }
  function travel(step: -1 | 1) {
    if (loading) return;
    const next = travelCodeLocation(workspace, step);
    if (!next) { redraw(); return; }
    setCodeFocus(undefined);
    // History locations already have a buffer. Navigate immediately; only a
    // different file needs the usual background disk-version check.
    openEditorTab(workspace, next.path); setSelected(next.path); setReveal(undefined); setLocation(next);
  }
  function closeTabs(paths: string[]) {
    closeEditorTabs(workspace, paths);
    if (workspace.selected !== selected) { setSelected(workspace.selected); setReveal(undefined); setLocation(undefined); setCodeFocus(undefined); }
    redraw();
  }
  const chooseRef = useRef(choose); chooseRef.current = choose;
  const hasCode = [...workspace.files.keys()].some(path => /\.(tsx?|jsx?|mts|cts|mjs|cjs)$/i.test(path));
  useEffect(() => {
    setIntelligence(undefined);
    if (!open || !languageEnabled || !hasCode) return;
    let cancelled = false, service: ProjectLanguage | undefined;
    void import("./project-language").then(({ ProjectLanguage }) => {
      if (cancelled) return;
      service = new ProjectLanguage(filesClient, taskId, targetId, workspace, path => chooseRef.current(path), setLanguageStatus, setReferences, setRename, () => canEdit.current, setProblems, setQuickFix);
      setIntelligence(service);
    }).catch(() => { if (!cancelled) setLanguageStatus("代码分析组件未加载，可点击重连"); });
    return () => { cancelled = true; service?.dispose(); };
  }, [open, languageEnabled, hasCode, languageAttempt, filesClient, taskId, targetId, workspace]);
  function fileChanged(value: ProjectDocument, previousPath?: string) {
    const previous = previousPath ? workspace.files.get(previousPath) : undefined;
    if (previousPath) { workspace.files.delete(previousPath); forgetEditorTab(workspace, previousPath); }
    workspace.files.set(value.path, receiveDocument(previous ? { ...previous, disk: { ...previous.disk, path: value.path }, saved: false }
      : workspace.files.get(value.path), value));
    openEditorTab(workspace, value.path);
    onFileOperation?.(value);
  }
  return <details ref={details} className="kb-project-editor" data-kb-project-editor onToggle={event => setOpen(event.currentTarget.open)}
    onCompositionStartCapture={event => { composingTarget.current = event.target; setComposing(true); setFileKeys(false); }}
    onCompositionEndCapture={event => { if (composingTarget.current === event.target) { composingTarget.current = null; setComposing(false); } }}
    onBlurCapture={event => {
      if (composingTarget.current === event.target) { composingTarget.current = null; setComposing(false); }
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFileKeys(false);
    }} onKeyDownCapture={event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || composingTarget.current === event.target || event.keyCode === 229) return;
    const command = event.metaKey !== event.ctrlKey && !event.altKey;
    const inFile = event.target instanceof Element && !!event.target.closest(".kb-code-editor, .kb-editor-tabbar");
    const paths = editorTabPaths(workspace), key = event.key.toLowerCase();
    const recent = workspace.recentlyClosed?.at(-1);
    const canPrefix = inFile || !!recent && event.target instanceof Element && !!event.target.closest(".kb-file-search");
    if (open && canPrefix && command && !event.shiftKey && key === "k") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) setFileKeys(value => !value); return;
    }
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    if (fileKeys) setFileKeys(false);
    if (fileKeys && open && plain && ["arrowleft", "arrowright", "w", "t", "escape"].includes(key)) {
      event.preventDefault(); event.stopPropagation();
      if (event.repeat || key === "escape") return;
      const focus = { origin: document.activeElement };
      if (key === "w") {
        if (!inFile || !workspace.selected) return;
        closeTabs([workspace.selected]);
        if (!workspace.selected) { setSearchMode(false); setDirectoryMode(false); setFileFocus(value => value + 1); return; }
      } else if (key === "t") { if (!recent) return; choose(recent); }
      else { if (!inFile || paths.length < 2) return; choose(paths[(paths.indexOf(workspace.selected) + (key === "arrowleft" ? paths.length - 1 : 1)) % paths.length]!); }
      setCodeFocus(focus);
      return;
    }
    if (event.metaKey !== event.ctrlKey && event.shiftKey && !event.altKey && !event.nativeEvent.isComposing
      && composingTarget.current !== event.target && event.keyCode !== 229 && event.key.toLowerCase() === "s") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) saveAll();
    }
  }}>
    <summary title="快速打开文件 · ⌘/Ctrl+P">工程文件{[...workspace.files.values()].some(item => item.text !== item.disk.text) ? " · 有未保存草稿" : ""}</summary>
    {open && <div className="kb-workspace-body">
      {returnToReference && <div className="kb-changes-toolbar"><button type="button" onClick={returnToReply} title="返回引用出处 · 代码区按 Esc；不关闭文件或丢弃草稿">返回引用出处</button>
        {returnNote && <small role="status">{returnNote}</small>}</div>}
      <div className="kb-content-search-controls"><span className="kb-code-navigation" role="group" aria-label="代码位置导航">
        <button type="button" aria-label="返回上一代码位置" title="返回上一代码位置" aria-disabled={!workspace.navigation?.back.length || loading} onClick={() => travel(-1)}><ArrowLeft size={13} /></button>
        <button type="button" aria-label="前往下一代码位置" title="前往下一代码位置" aria-disabled={!workspace.navigation?.forward.length || loading} onClick={() => travel(1)}><ArrowRight size={13} /></button>
      </span><button type="button" aria-pressed={!searchMode && !directoryMode} title="⌘/Ctrl+P" onClick={() => { setSearchMode(false); setDirectoryMode(false); setFileFocus(value => value + 1); }}>文件名</button>
        {typeof filesClient.projectDirectory === "function" && <button type="button" aria-pressed={!searchMode && directoryMode} onClick={() => { setSearchMode(false); setDirectoryMode(true); }}>目录</button>}
        <button type="button" ref={searchButton} aria-pressed={searchMode} onClick={() => { setSearchAutoFocus(true); setSearchMode(true); }} title="⌘/Ctrl+Shift+F">全文搜索</button></div>
      {searchMode ? <ProjectContentSearch autoFocus={searchAutoFocus} taskId={taskId} targetId={targetId} client={filesClient} workspace={workspace} revision={editorRevision} editable={canEdit.current && !loading && !mergeActive} choose={match => { choose(match.path, { ...match }); setCodeFocus({ origin: document.activeElement }); }}
        close={() => { setSearchMode(false); searchButton.current?.focus(); }} />
        : directoryMode ? <ProjectDirectory key={taskId + ":" + targetId} load={loadDirectory} refresh={listingRefresh} selected={selected}
          choose={path => { choose(path); setCodeFocus({ origin: document.activeElement }); }} dismiss={() => { setDirectoryMode(false); setFileFocus(value => value + 1); }} />
        : <ProjectFileSearch key={taskId + ":" + targetId} load={loadFiles} refresh={listingRefresh} focusRequest={fileFocus} query={query} setQuery={setQuery}
          choose={(path, location) => { choose(path, location); setCodeFocus({ origin: document.activeElement }); }}
          dismiss={() => { const prior = previousFocus.current; (prior?.isConnected && !prior.closest("details:not([open])") ? prior : details.current?.querySelector("summary"))?.focus({ preventScroll: true }); }} />}
      {fileOperations && <ProjectFileActions taskId={taskId} targetId={targetId} client={filesClient} workspace={workspace} draft={draft} editable={editable}
        disabled={disabled || loading || batchPending || mergeActive || !!draft?.unconfirmed} redraw={redraw} changed={fileChanged} />}
      <ProjectEditorTabs workspace={workspace} panelId={panelId} choose={choose} close={closeTabs}
        focusSearch={() => { setSearchMode(false); setDirectoryMode(false); setFileFocus(value => value + 1); }} />
      <small role={fileKeys ? "status" : undefined}>{fileKeys ? "文件快捷键：←/→ 切换 · W 收起标签 · T 恢复标签 · Esc 取消" : "工程区先按 ⌘/Ctrl+K，再按 ←/→ 切文件、W 收起、T 恢复；草稿保留"}</small>
      <ProjectSaveAll workspace={workspace} disabled={!editable || disabled || loading || mergeActive || !!workspace.operation || [...workspace.files.values()].some(item => item.saving)} save={saveAll} choose={choose} />
      {intelligence && <ProjectProblems problems={problems.filter(problem => {
        const file = workspace.files.get(problem.path); return file && file.text === problem.text && !file.changedOnDisk;
      })} choose={problem => {
        const file = workspace.files.get(problem.path);
        if (!file || file.text !== problem.text || file.changedOnDisk) { setLanguageStatus("问题对应的草稿已变化，请等待新的诊断"); return; }
        choose(problem.path, { path: problem.path, line: problem.range.start.line + 1, column: problem.range.start.character + 1,
          matchText: "", preview: "", matchStart: 0, matchEnd: 0, source: "diagnostic" });
        setCodeFocus({ origin: document.activeElement });
      }} quote={quote ? problem => {
        const file = workspace.files.get(problem.path);
        if (!file || file.text !== problem.text || file.changedOnDisk) return "问题对应的草稿已变化，请等待新的诊断；未加入。";
        const lines = file.text.split("\n"), line = problem.range.start.line;
        if (line >= lines.length) return "诊断位置已无法匹配当前草稿，请等待新的诊断；未加入。";
        const from = Math.max(0, line - 1), end = Math.min(lines.length, line + 3);
        return quote({ path: problem.path, unsaved: file.text !== file.disk.text,
          diagnostic: { message: problem.message, severity: problem.severity, source: problem.source, code: problem.code,
            line: line + 1, column: problem.range.start.character + 1 },
          excerpts: [{ text: lines.slice(from, end).join("\n"), startLine: from + 1, endLine: end }] });
      } : undefined} />}
      {error && <div className="kb-changes-toolbar"><small role="alert" className="kb-inline-error">{error}；已有草稿不会丢失。</small>
        {readStopped && <button type="button" onClick={() => setRefresh(i => i + 1)}>重试读取</button>}</div>}
      {loading && <div className="kb-changes-toolbar"><small role="status">核对磁盘版本…</small>
        <button type="button" onClick={() => cancelFileRead.current?.("已取消文件读取；可以手动重试。")}>取消读取</button></div>}
      {workspace.storageNote && <small role="status">{workspace.storageNote}</small>}
      {diskSyncNote && <small role="status">{diskSyncNote}</small>}
      {selected && <section id={panelId} role="tabpanel" aria-labelledby={`${panelId}-tab-${editorTabPaths(workspace).indexOf(selected)}`}>
      {draft && <section aria-label="文件编辑器"><div className="kb-changes-toolbar"><strong>{draft.disk.path}{dirty ? " · 未保存" : ""}</strong>
        <button type="button" disabled={loading || draft.saving} onClick={() => setRefresh(i => i + 1)}>读取磁盘版本</button>
        <button type="button" className="kb-primary" disabled={!editable || disabled || filePending || batchPending || loading || mergeActive || !dirty || draft.restored || !draft.disk.editable || !!draft.changedOnDisk || draft.saving || !!draft.unconfirmed} onClick={() => void save(draft)}>{draft.saving ? "保存中…" : "保存文件"}</button></div>
        <small>{draft.disk.newline.toUpperCase()} · UTF-8{draft.disk.bom ? " BOM" : ""} · ⌘/Ctrl+S 保存 · ⌘/Ctrl+F 查找 · ⌘⌥F / Ctrl+H 替换</small>
        {languageEnabled && hasCode && <div className="kb-changes-toolbar"><small role="status">{languageStatus || "准备代码分析…"}</small>
          <button type="button" onClick={() => setLanguageAttempt(i => i + 1)}>重连代码分析</button></div>}
        {languageEnabled && !/\.(tsx?|jsx?|mts|cts|mjs|cjs)$/i.test(selected) && <small>此类型暂仅支持语法高亮，不提供语义诊断。</small>}
        {draft.disk.note && <small>{draft.disk.note}</small>}
        {reveal?.path === selected && <small>{reveal.source === "diagnostic" ? "诊断" : reveal.source === "navigation" ? "文件" : reveal.source === "draft" ? "草稿搜索" : reveal.matchText ? "搜索" : "引用"}定位第 {reveal.line} 行{reveal.source === "draft" ? " · 未保存内容" : dirty || draft.changedOnDisk ? " · 当前草稿/磁盘已变化，行号仅供参考" : ""}</small>}
        {disabled && <small>本卡执行中或结果待确认，暂不能保存文件。</small>}
        {draft.error && <small className="kb-inline-error" role="alert">{draft.error}</small>}
        {draft.unconfirmed && <small role="status">保存回执未确认，请先点击“读取磁盘版本”核验；不会重复发送。</small>}
        {draft.changedOnDisk && !mergeActive && <div className="kb-editor-conflict" role="alert"><strong>磁盘内容已变化，未覆盖你的草稿。</strong>
          <button type="button" disabled={loading || draft.saving || batchPending || !!draft.unconfirmed} onClick={() => { cacheMergePlan(draft, createMergePlan(draft)); redraw(); }}>逐块比较并合并</button>
          <details><summary>查看磁盘版本</summary><pre>{draft.changedOnDisk.text}</pre></details>
          <button type="button" disabled={draft.saving || batchPending} onClick={() => { draft.disk = draft.changedOnDisk!; draft.changedOnDisk = undefined; draft.error = ""; redraw(); }}>已手动合并，以磁盘新版本为基线</button>
          <button type="button" disabled={draft.saving || batchPending} onClick={() => setDiscard(true)}>放弃草稿，采用磁盘版本</button>
          {discard && <button type="button" disabled={draft.saving || batchPending} onClick={() => { const disk = draft.changedOnDisk!; workspace.files.set(selected, { disk, text: disk.text }); setDiscard(false); redraw(); }}>确认放弃此文件草稿</button>}
        </div>}
        {mergeActive && merge ? <Suspense fallback={<small role="status">加载合并编辑器…</small>}><ProjectMergePanel plan={merge} workspace={workspace}
          readonly={!canEdit.current || loading || !draft.disk.editable || !draft.changedOnDisk?.editable || !!draft.saving || !!draft.unconfirmed}
          stale={!mergePlanCurrent(workspace, merge)} apply={finishMerge} close={() => { cacheMergePlan(merge.draft); redraw(); }} /></Suspense>
          : <CodeEditorSurface key={selected} draft={draft} readonly={!editable || disabled || filePending || !!draft.restored || !draft.disk.editable || !!draft.saving}
          intelligence={intelligence} focusRequest={codeFocus} workspace={workspace} location={location} located={located} quote={quote}
          reveal={!loading && reveal?.path === selected ? reveal : undefined} update={redraw} save={() => void save(draft)}
          onEscape={returnToReference ? returnToReply : undefined} />}
        {draft.saved && !dirty && <small role="status">已保存，并已从磁盘回读核验。</small>}
      </section>}
      </section>}
      {rename && intelligence && <Suspense fallback={<small role="status">加载重命名预览…</small>}><ProjectRenamePanel
        key={rename.oldName} state={rename} controller={intelligence.rename} disabled={!canEdit.current} choose={choose} /></Suspense>}
      {quickFix && intelligence && <Suspense fallback={<small role="status">加载快速修复…</small>}><ProjectQuickFixPanel
        state={quickFix} controller={intelligence.quickFix} disabled={!canEdit.current} choose={choose} /></Suspense>}
      {references && intelligence && <ProjectReferences results={references} language={intelligence} />}
      <small>仅所选工程的文本文件；保存到磁盘仍需明确操作，不启动 Agent、不暂存或提交。未保存内容保留于当前标签页；刷新后核对磁盘，关闭标签页不保证恢复。</small>
    </div>}
  </details>;
}
