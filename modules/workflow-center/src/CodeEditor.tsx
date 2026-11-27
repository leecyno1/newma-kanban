import { useEffect, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState, StateEffect, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { closeSearchPanel, getSearchQuery, openSearchPanel, search, searchPanelOpen, setSearchQuery } from "@codemirror/search";
import { closeCompletion, startCompletion } from "@codemirror/autocomplete";
import { closeLintPanel } from "@codemirror/lint";
import type { FileDraft, Workspace } from "./project-editor-drafts";
import { mapCodeLocations, rememberCodeLocation, type CodeLocation } from "./project-editor-navigation";
import type { ProjectTextMatch } from "./local-session-client";
import type { DocumentSymbol, ProjectLanguage } from "./project-language";
import { codeOffset } from "./code-position";
import { CodeSymbols } from "./CodeSymbols";
import { selectedCode, type CodeQuote } from "./code-quote";
import { batchNavigationMapped, registerDraftEditor } from "./draft-editors";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

export async function codeLanguage(path: string): Promise<Extension> {
  const extension = path.split(".").pop()?.toLowerCase();
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs"].includes(extension || "")) return (await import("@codemirror/lang-javascript")).javascript({ typescript: extension === "ts" || extension === "tsx", jsx: extension === "jsx" || extension === "tsx" });
  if (extension === "py") return (await import("@codemirror/lang-python")).python();
  if (extension === "json") return (await import("@codemirror/lang-json")).json();
  if (extension === "md") return (await import("@codemirror/lang-markdown")).markdown();
  if (extension === "html") return (await import("@codemirror/lang-html")).html();
  if (["css", "scss", "less"].includes(extension || "")) return (await import("@codemirror/lang-css")).css();
  return [];
}

export const codeEditorTheme = EditorView.theme({
  "&": { height: "360px", fontSize: "12px", color: "var(--vibe-text)", backgroundColor: "var(--vibe-surface)" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--vibe-font-mono)", lineHeight: "1.5" },
  ".cm-gutters": { color: "var(--vibe-text-muted)", backgroundColor: "var(--vibe-surface-raised)", borderColor: "var(--vibe-border)" },
  ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--vibe-surface-raised)" },
  ".cm-cursor": { borderLeftColor: "var(--vibe-text)" },
  "&.cm-focused": { outline: "none" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--vibe-accent-surface)" },
  ".cm-panels": { color: "var(--vibe-text)", backgroundColor: "var(--vibe-surface)", borderColor: "var(--vibe-border)" },
  ".cm-tooltip": { color: "var(--vibe-text)", backgroundColor: "var(--vibe-surface)", border: "1px solid var(--vibe-border)", boxShadow: "none" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { color: "var(--vibe-text)", backgroundColor: "var(--vibe-accent-surface)" },
  ".cm-project-code-hint": { maxWidth: "min(560px, 85vw)", maxHeight: "260px", overflow: "auto", padding: "8px", fontSize: "12px", lineHeight: "1.45" },
  ".cm-project-hint-head": { display: "flex", alignItems: "center", gap: "6px", marginBottom: "5px", fontFamily: "var(--vibe-font-sans)" },
  ".cm-project-hint-head button": { color: "var(--vibe-text-muted)", background: "transparent", border: "1px solid var(--vibe-border)", borderRadius: "3px", padding: "0 5px", cursor: "pointer" },
  ".cm-project-hint-head button:last-child": { marginLeft: "auto" },
  ".cm-project-hint-doc, .cm-project-hint-signature": { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
  ".cm-project-hint-doc + .cm-project-hint-doc, .cm-project-hint-signature + .cm-project-hint-doc": { marginTop: "6px" },
  ".cm-lsp-active-parameter": { color: "var(--vibe-accent)", textDecoration: "underline" },
});

export interface EditorFocusRequest { origin: Element | null; returnToReference?: () => boolean }

function cursorPosition(state: EditorState) {
  const line = state.doc.lineAt(state.selection.main.head);
  const selected = state.selection.ranges.reduce((total, range) => total + range.to - range.from, 0);
  return `${line.number}:${state.selection.main.head - line.from + 1} · 共 ${state.doc.lines} 行${selected ? ` · 已选 ${selected}` : ""}${state.selection.ranges.length > 1 ? ` · ${state.selection.ranges.length} 处光标` : ""}`;
}

export default function CodeEditor({ draft, readonly, reveal, update, save, intelligence, focusRequest, workspace, location, located, quote, onEscape }: {
  draft: FileDraft; readonly: boolean; reveal?: ProjectTextMatch; update: () => void; save: () => void; intelligence?: ProjectLanguage; focusRequest?: EditorFocusRequest; workspace?: Workspace; location?: CodeLocation; located?: () => void;
  quote?: (selection: CodeQuote) => string | undefined;
  onEscape?: () => void;
}) {
  const container = useRef<HTMLDivElement>(null), editor = useRef<EditorView>(undefined);
  const [hasSelection, setHasSelection] = useState(false), [quoteNote, setQuoteNote] = useState("");
  const [symbolView, setSymbolView] = useState<EditorView>();
  const [position, setPosition] = useState(""), [jumpOpen, setJumpOpen] = useState(false);
  const [jumpValue, setJumpValue] = useState(""), [jumpError, setJumpError] = useState("");
  const jumpInput = useRef<HTMLInputElement>(null), jumpComposing = useRef(false);
  useEffect(() => { if (jumpOpen) { jumpInput.current?.focus(); jumpInput.current?.select(); } }, [jumpOpen]);
  const current = useRef({ update, save, intelligence }); current.current = { update, save, intelligence };
  const writable = useRef(new Compartment());
  const semantic = useRef(new Compartment());
  const wrapping = useRef(new Compartment());
  const [lineWrapping, setLineWrapping] = useState(!!draft.lineWrapping);
  function dismissEditorLayer() {
    const view = editor.current;
    if (!view) return false;
    if (view.composing) return true;
    if (closeCompletion(view) || closeSearchPanel(view) || closeLintPanel(view) || intelligence?.hints.close(view)) { view.focus(); return true; }
    if (onEscape) { onEscape(); return true; }
    return false;
  }
  useConversationLayerDismiss(container, true, dismissEditorLayer);
  useEffect(() => {
    if (!container.current) return;
    const syntax = new Compartment();
    setLineWrapping(!!draft.lineWrapping);
    const extensions = [basicSetup, search(), codeEditorTheme, syntax.of([]), semantic.current.of([]), wrapping.current.of(draft.lineWrapping ? EditorView.lineWrapping : []), writable.current.of([EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)]),
      // Read-only content is not contenteditable, but must still receive search/navigation keys.
      EditorView.contentAttributes.of({ "aria-label": `文件内容 ${draft.disk.path}`, spellcheck: "false", tabindex: "0" }),
      keymap.of([{ key: "Mod-s", run: () => { current.current.save(); return true; } },
        { key: "Ctrl-h", mac: "Mod-Alt-f", scope: "editor search-panel", run: view => {
          if (view.composing) return false;
          openSearchPanel(view);
          if (!view.state.readOnly) view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]')?.focus();
          return true;
        } }, indentWithTab]),
      EditorView.updateListener.of(event => {
        draft.state = event.state;
        if (event.selectionSet || event.docChanged) {
          setHasSelection(event.state.selection.ranges.some(range => !range.empty)); setQuoteNote("");
          setPosition(cursorPosition(event.state));
        }
        if (event.docChanged) { setSymbolView(undefined); if (workspace && !event.transactions.some(transaction => transaction.annotation(batchNavigationMapped))) mapCodeLocations(workspace, draft.disk.path, event.changes);
          draft.text = event.state.doc.toString(); draft.saved = false; current.current.update();
          queueMicrotask(() => { if (editor.current === event.view) current.current.intelligence?.changed(event.view); }); }
      })];
    // Reconfigure listeners on remount, preserving this document's undo/selection.
    const state = draft.state ? draft.state.update({ effects: StateEffect.reconfigure.of(extensions) }).state
      : EditorState.create({ doc: draft.text, extensions, selection: draft.selection ? {
        anchor: Math.max(0, Math.min(draft.text.length, draft.selection.anchor || 0)),
        head: Math.max(0, Math.min(draft.text.length, draft.selection.head || 0)),
      } : undefined });
    const view = new EditorView({ state, parent: container.current, scrollTo: draft.state ? draft.scroll : undefined }); editor.current = view;
    const unregister = registerDraftEditor(draft, view);
    setHasSelection(state.selection.ranges.some(range => !range.empty)); setQuoteNote("");
    setPosition(cursorPosition(state)); setJumpOpen(false); setJumpError("");
    let active = true;
    void codeLanguage(draft.disk.path).then(support => { if (active) view.dispatch({ effects: syntax.reconfigure(support) }); }).catch(() => { /* Plain text remains fully editable. */ });
    return () => { active = false; unregister(); draft.state = view.state; draft.scroll = view.scrollSnapshot(); view.destroy(); editor.current = undefined; };
  }, [draft]);
  useEffect(() => {
    const view = editor.current;
    if (!view || view.state.readOnly === readonly) return;
    const panel = view.dom.querySelector<HTMLElement>(".cm-search");
    const active = view.dom.ownerDocument.activeElement as HTMLElement | null;
    const panelFocus = !!panel && !!active && panel.contains(active);
    const name = panelFocus ? active?.getAttribute("name") : undefined;
    const selection = panelFocus && active instanceof HTMLInputElement
      ? [active.selectionStart, active.selectionEnd] as const : undefined;
    const open = searchPanelOpen(view.state), query = open ? getSearchQuery(view.state) : undefined;
    if (open) closeSearchPanel(view);
    view.dispatch({ effects: writable.current.reconfigure([EditorState.readOnly.of(readonly), EditorView.editable.of(!readonly)]) });
    if (open && query) {
      openSearchPanel(view);
      view.dispatch({ effects: setSearchQuery.of(query) });
      const target = panelFocus
        ? view.dom.querySelector<HTMLElement>(`.cm-search [name="${name === "replace" && readonly ? "search" : name}"]`)
        : active;
      if (target?.isConnected) {
        target.focus({ preventScroll: true });
        if (selection && target instanceof HTMLInputElement && selection[0] !== null && selection[1] !== null)
          target.setSelectionRange(selection[0], selection[1]);
      }
    }
  }, [readonly]);
  const mayFocus = () => !focusRequest || document.activeElement === focusRequest.origin
    || !focusRequest.origin?.isConnected && document.activeElement === document.body;
  useEffect(() => { if (focusRequest && mayFocus()) editor.current?.focus(); }, [focusRequest]);
  useEffect(() => { editor.current?.dispatch({ effects: semantic.current.reconfigure(intelligence?.extension(draft.disk.path) || []) }); }, [draft, intelligence]);
  useEffect(() => {
    const view = editor.current;
    if (!view || !location || location.path !== draft.disk.path) return;
    const anchor = Math.max(0, Math.min(view.state.doc.length, location.anchor));
    const head = Math.max(0, Math.min(view.state.doc.length, location.head));
    // History buttons retain focus so Enter can traverse repeatedly. Moving
    // the code viewport must not pull focus from the toolbar or composer.
    view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
    located?.();
  }, [draft, location]);
  useEffect(() => {
    const view = editor.current;
    if (!view || !reveal) return;
    const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, reveal.line)));
    const anchor = line.from + Math.min(line.length, Math.max(0, reveal.column - 1));
    const matches = view.state.doc.sliceString(anchor, anchor + reveal.matchText.length) === reveal.matchText;
    const navigate = mayFocus() || view.hasFocus;
    view.dispatch({ selection: { anchor: matches ? anchor : line.from, head: matches ? anchor + reveal.matchText.length : line.from },
      effects: navigate ? EditorView.scrollIntoView(anchor, { y: "center" }) : [] });
    if (navigate) view.focus();
  }, [draft, reveal, focusRequest]);
  function quoteSelection() {
    if (!quote || !editor.current) return;
    const selection = selectedCode(editor.current.state, draft.disk.path, draft.text !== draft.disk.text);
    if (!selection) return;
    const error = quote(selection);
    setQuoteNote(error || "已加入对话草稿，尚未发送。");
  }
  function openSymbols() { if (editor.current && intelligence?.symbolsReady) setSymbolView(editor.current); }
  function toggleWrapping() {
    const view = editor.current;
    if (!view || view.composing) return;
    const enabled = !draft.lineWrapping;
    view.dispatch({ effects: [wrapping.current.reconfigure(enabled ? EditorView.lineWrapping : []), view.scrollSnapshot()] });
    draft.lineWrapping = enabled; setLineWrapping(enabled);
  }
  function openJump() {
    const view = editor.current;
    if (!view || view.composing) return;
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    setJumpValue(`${line.number}:${view.state.selection.main.head - line.from + 1}`);
    setJumpError(""); setJumpOpen(true);
    jumpInput.current?.focus(); jumpInput.current?.select();
  }
  function closeJump() { setJumpOpen(false); setJumpError(""); editor.current?.focus(); }
  function jump() {
    const view = editor.current;
    if (!view || jumpComposing.current) return;
    const match = /^([+-]?\d+)?(?::(\d+))?$/.exec(jumpValue.trim());
    if (!match || !match[1] && !match[2]) { setJumpError("请输入行号或行号:列号，例如 12:3、+5、:8。"); jumpInput.current?.focus(); return; }
    const currentLine = view.state.doc.lineAt(view.state.selection.main.head);
    const requested = match[1] ? Number(match[1]) + (/^[+-]/.test(match[1]) ? currentLine.number : 0) : currentLine.number;
    const line = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, requested)));
    const head = line.from + Math.max(0, Math.min(line.length, Number(match[2] || 1) - 1));
    if (workspace && (head !== view.state.selection.main.head || !view.state.selection.main.empty)) {
      rememberCodeLocation(workspace); workspace.listeners?.forEach(listener => listener(false));
    }
    view.dispatch({ selection: { anchor: head }, effects: EditorView.scrollIntoView(head, { y: "center" }) });
    closeJump();
  }
  function selectSymbol(symbol: DocumentSymbol) {
    const view = editor.current;
    if (!view || view !== symbolView) return "编辑器已变化，请重新读取符号";
    try {
      const anchor = codeOffset(view.state.doc, symbol.range.start), head = codeOffset(view.state.doc, symbol.range.end);
      if (workspace) { rememberCodeLocation(workspace); workspace.listeners?.forEach(listener => listener(false)); }
      view.dispatch({ selection: { anchor, head }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
      setSymbolView(undefined); view.focus();
    } catch (error) { return error instanceof Error ? error.message : "代码位置已变化，请重新读取符号"; }
  }
  return <>{quote && <div className="kb-changes-toolbar">
    <button type="button" disabled={!hasSelection} title="⌘/Ctrl+Enter · 仅加入草稿，不保存或发送" onClick={quoteSelection}>引用所选代码</button>
    <small role="status">{quoteNote || "选中代码后 ⌘/Ctrl+Enter 加入对话草稿"}</small>
  </div>}{intelligence && /\.(tsx?|jsx?|mts|cts|mjs|cjs)$/i.test(draft.disk.path) && <div className="kb-changes-toolbar">
    <button type="button" disabled={!intelligence.ready} onClick={() => { if (editor.current) void intelligence.definition(editor.current); }}>转到定义 F12</button>
    <button type="button" disabled={!intelligence.ready} onClick={() => { if (editor.current) void intelligence.references(editor.current); }}>查找引用 ⇧F12</button>
    <button type="button" disabled={!intelligence.symbolsReady} title="当前文件 · ⌘/Ctrl+Shift+O" onClick={openSymbols}>文件符号</button>
    <button type="button" disabled={!intelligence.hints.typeReady} title="鼠标悬停代码也可查看 · 含未保存草稿" onClick={() => { if (editor.current) { editor.current.focus(); void intelligence.hints.showType(editor.current); } }}>类型说明</button>
    <button type="button" disabled={!intelligence.hints.parametersReady} title="⌘/Ctrl+Shift+Space · 输入括号、逗号时自动提示" onClick={() => { if (editor.current) { editor.current.focus(); void intelligence.hints.showParameters(editor.current); } }}>参数提示</button>
    <button type="button" disabled={readonly || !intelligence.ready} onClick={() => { if (editor.current) { editor.current.focus(); startCompletion(editor.current); } }}>代码补全</button>
    <button type="button" disabled={readonly || !intelligence.ready} onClick={() => { if (editor.current) void intelligence.rename.begin(editor.current); }}>重命名符号 F2</button>
    <button type="button" disabled={readonly || !intelligence.quickFixReady} title="⌘/Ctrl+. · 在错误处预览修复，仅更新草稿" onClick={() => { if (editor.current) void intelligence.quickFix.begin(editor.current); }}>快速修复</button>
    <button type="button" disabled={readonly || !intelligence.formatReady} title="Shift+Alt+F · TypeScript 原生格式 · 2 空格 · 仅更新草稿，不保存" onClick={() => { if (editor.current) void intelligence.format(editor.current); }}>格式化文件</button>
    <small>⌘/Ctrl+Shift+M 查看诊断 · 异步提示不替代项目构建</small></div>}
    {symbolView && intelligence && <CodeSymbols view={symbolView} language={intelligence} select={selectSymbol}
      close={() => { setSymbolView(undefined); editor.current?.focus(); }} />}
    <div ref={container} className="kb-code-editor" onKeyDownCapture={event => {
      if (event.metaKey !== event.ctrlKey && event.shiftKey && !event.altKey && event.code === "Space"
        && event.target instanceof Element && event.target.closest(".cm-content")) {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat && editor.current) void intelligence?.hints.showParameters(editor.current);
        }
        return;
      }
      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || editor.current?.composing) { event.stopPropagation(); return; }
        if (event.repeat || event.target instanceof Element && event.target.closest(".cm-panel-lint")) {
          event.preventDefault(); event.stopPropagation();
          if (!event.repeat && editor.current) { closeLintPanel(editor.current); editor.current.focus(); }
          return;
        }
      }
      if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
        && (event.key.toLowerCase() === "z" || event.code === "KeyZ")
        && event.target instanceof Element && event.target.closest(".cm-content")) {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat) toggleWrapping();
        }
        return;
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "g"
        && event.target instanceof Element && event.target.closest(".cm-content")) {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat) openJump();
        }
        return;
      }
      if (event.metaKey !== event.ctrlKey && !event.altKey && !event.shiftKey && event.key === "."
        && event.target instanceof Element && event.target.closest(".cm-content")) {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat && editor.current) void intelligence?.quickFix.begin(editor.current);
        }
        return;
      }
      if (event.shiftKey && event.altKey && !event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "f") {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat && editor.current) void intelligence?.format(editor.current);
        }
        return;
      }
      if (event.metaKey !== event.ctrlKey && event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") {
        event.stopPropagation();
        if (!event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
          event.preventDefault(); if (!event.repeat) openSymbols();
        }
        return;
      }
      const replaceShortcut = !event.shiftKey && (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === "h"
        || event.metaKey && !event.ctrlKey && event.altKey && event.key.toLowerCase() === "f");
      if (replaceShortcut && (event.nativeEvent.isComposing || event.keyCode === 229 || editor.current?.composing)) {
        event.stopPropagation(); return;
      }
      if (!quote || !hasSelection || event.nativeEvent.isComposing || event.keyCode === 229 || editor.current?.composing) return;
      if (event.key === "Enter" && event.metaKey !== event.ctrlKey && !event.shiftKey && !event.altKey) {
        event.preventDefault(); event.stopPropagation(); if (!event.repeat) quoteSelection();
      }
    }} onKeyDown={event => {
    const command = event.metaKey || event.ctrlKey;
    if (event.key === "Escape" && !command && !event.altKey && !event.shiftKey
      && !event.nativeEvent.isComposing && event.keyCode !== 229 && !editor.current?.composing) {
      // CodeMirror gets first refusal; an unhandled Escape must not trigger
      // the browser's native dialog cancel after bubbling has been stopped.
      event.stopPropagation();
      if (!event.defaultPrevented) { event.preventDefault(); if (!event.repeat) dismissEditorLayer(); }
      return;
    }
    // Editor search/save/undo stay local; Esc first exits the editor's own search panel.
    if (event.key === "Escape" || event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "h"
      || command && ["f", "g", "s", "z", "y", "m"].includes(event.key.toLowerCase()) && !(event.shiftKey && event.key.toLowerCase() === "f") || ["F2", "F3", "F12"].includes(event.key)) event.stopPropagation();
  }} />
    <div className="kb-changes-toolbar kb-code-position">
      <button type="button" aria-label="转到行和列" title="Ctrl+G · 行号和列号从1开始；相对行号 +5/-5；不保存文件" onClick={openJump}>{position}</button>
      <button type="button" aria-pressed={lineWrapping} title="Alt+Z · 仅改变当前文件显示，不保存文件"
        onMouseDown={event => event.preventDefault()} onClick={toggleWrapping}>自动折行</button>
      <small>{readonly ? "只读" : "编辑草稿"} · Ctrl+G 转到行</small>
    </div>
    {jumpOpen && <form className="kb-code-jump" aria-label="转到代码位置" onSubmit={event => { event.preventDefault(); jump(); }}
      onCompositionStart={() => { jumpComposing.current = true; }} onCompositionEnd={() => { jumpComposing.current = false; }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229 || jumpComposing.current) { if (event.key === "Enter") event.preventDefault(); return; }
        if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
          event.preventDefault(); if (!event.repeat) closeJump();
        } else if (event.key === "Enter" && (event.repeat || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) event.preventDefault();
      }}>
      <label>行:列 <input ref={jumpInput} aria-label="目标行和列" autoComplete="off" maxLength={40} value={jumpValue}
        onChange={event => { setJumpValue(event.target.value); setJumpError(""); }} placeholder="12:3 或 +5" /></label>
      <button type="submit">转到</button><button type="button" onClick={closeJump}>取消</button>
      {jumpError && <small className="kb-inline-error" role="alert">{jumpError}</small>}
    </form>}
  </>;
}
