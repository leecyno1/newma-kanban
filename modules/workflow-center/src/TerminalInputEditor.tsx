import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { scopedComposerRecords } from "./conversation-cache";
import { composerStorage } from "./composer-storage";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useQuestionDraftWarning } from "./question-draft-warning";
import { terminalNavigationKey } from "./terminal-keys";
import { MAX_TERMINAL_INPUT_BYTES, terminalPasteBytes } from "./terminal-paste";
import { appendCodeQuote, type CodeQuote } from "./code-quote";
import { appendTerminalQuote, type TerminalQuote } from "./terminal-quote";
import { scrollConversationTarget } from "./conversation-scroll";
import { copyComposerPosition, useComposerPosition } from "./composer-position";
import { useComposerSizing } from "./composer-sizing";
import { ComposerExpandButton, useComposerExpansion } from "./ComposerExpansion";
import { terminalDraftCommands, terminalNativeCommands, type TerminalNativeCommand } from "./terminal-native-commands";
import { insertProjectMention, projectMention } from "./project-mention";
import { usePromptRecall } from "./PromptRecall";
import { PromptHistorySearch } from "./PromptHistorySearch";

type Draft = { text: string; filled?: boolean };
type Position = { start: number; end: number; direction: "forward" | "backward" | "none"; top: number };
type Edit = { value: Draft; position: Position };
type Record = { value: Draft; note?: string; listeners: Set<() => void>; undo: Edit[]; redo: Edit[]; position: Position;
  group?: { kind: string; at: number; end: number } };
const drafts = scopedComposerRecords<Record>();
const endPosition = (text: string): Position => ({ start: text.length, end: text.length, direction: "none", top: 0 });
const draftPosition = (input: HTMLTextAreaElement): Position => ({ start: input.selectionStart, end: input.selectionEnd,
  direction: input.selectionDirection, top: input.scrollTop });

export type TerminalCodeQuoteRequest = ({ selection: CodeQuote; project: string } | { feedback: string }) & { error?: string };
export type TerminalFileSearch = (query: string, signal: AbortSignal) => Promise<{ files: string[]; hasMore: boolean }>;

export function terminalInputIdentity(taskId: string, targetId: string, terminal: { id: string; agent?: { tool: string; nativeId: string } }) {
  return JSON.stringify([JSON.stringify([taskId, targetId, terminal.id]), terminal.agent?.tool, terminal.agent?.nativeId]);
}

function inputDraft(client: object, identity: string) {
  const storage = composerStorage(client, "terminal", identity), records = drafts(client);
  if (!records.has(identity)) {
    const saved = storage.read<Draft>();
    const text = typeof saved.value?.text === "string" ? saved.value.text : "";
    records.set(identity, { value: { text, filled: saved.value?.filled === true }, position: endPosition(text), undo: [], redo: [],
      note: saved.error, listeners: new Set() });
  }
  const record = records.get(identity)!;
  const write = (value: Draft) => {
    record.value = value; record.note = storage.save(value.text ? value : undefined);
    record.listeners.forEach(listener => listener());
  };
  function save(value: Draft, position = value.text === record.value.text ? record.position : endPosition(value.text), kind?: string) {
    if (value.text !== record.value.text) {
      const group = record.group, now = Date.now();
      const merge = kind && group?.kind === kind && (kind === "composition"
        || now - group.at < 800 && record.position.start === record.position.end && record.position.start === group.end);
      if (!merge) {
        record.undo.push({ value: record.value, position: record.position });
        if (record.undo.length > 50) record.undo.shift();
      }
      record.redo = [];
      record.group = kind ? { kind, at: now, end: position.end } : undefined;
    }
    record.position = position; write(value);
  }
  function restore(redo: boolean, position: Position) {
    const from = redo ? record.redo : record.undo, to = redo ? record.undo : record.redo;
    const edit = from.pop();
    if (!edit) return;
    to.push({ value: record.value, position }); record.group = undefined; record.position = edit.position;
    write(edit.value);
    return edit;
  }
  return { storage, record, save, restore };
}

/** Keep the source copy; a target's existing draft or undo history is never overwritten. */
export function carryTerminalDraft(client: object, from: string, to: string) {
  if (from === to) return "";
  const source = inputDraft(client, from), destination = inputDraft(client, to);
  if (!source.record.value.text && !source.record.undo.length && !source.record.redo.length) return "";
  if (destination.record.value.text || destination.record.undo.length || destination.record.redo.length || destination.record.note)
    return "目标卡片已有草稿或恢复记录，两边均保留；原草稿可在此复制，目标草稿未覆盖。";
  const record = destination.record;
  record.value = { ...source.record.value }; record.position = { ...source.record.position };
  record.undo = source.record.undo.map(edit => ({ value: { ...edit.value }, position: { ...edit.position } }));
  record.redo = source.record.redo.map(edit => ({ value: { ...edit.value }, position: { ...edit.position } }));
  record.group = undefined; record.note = destination.storage.save(record.value.text ? record.value : undefined);
  copyComposerPosition(client, "terminal:" + from, "terminal:" + to);
  record.listeners.forEach(listener => listener());
  return record.note || "";
}

/** Explicit recovery copy when a followed card already has its own draft. */
export function terminalDraftText(client: object, identity: string) {
  return inputDraft(client, identity).record.value.text;
}

function appendDraftQuote(client: object, identity: string, append: (text: string) => { text: string } | { error: string }, keepPosition = false) {
  const { record, save } = inputDraft(client, identity);
  if (record.value.filled) return "原草稿已请求填入 CLI，请先清空或编辑草稿，再加入引用。";
  const next = append(record.value.text);
  if ("error" in next) return next.error;
  if (terminalPasteBytes(next.text, true) > MAX_TERMINAL_INPUT_BYTES) return "加入后超过单次32KB上限，请缩小选区或精简草稿；未截断、未加入。";
  save({ text: next.text }, keepPosition ? { ...record.position } : undefined);
}

/** Stage attachment references with the requirement, without replacing the selection or writing to the PTY. */
export function appendTerminalAttachmentReferences(client: object, identity: string, text: string) {
  return appendDraftQuote(client, identity, draft => ({ text: draft + (draft ? "\n\n" : "") + text }), true);
}

/** Add an explicit editor snapshot to this CLI's draft, never to its PTY. */
export function appendTerminalCodeQuote(client: object, identity: string, selection: CodeQuote, project: string) {
  return appendDraftQuote(client, identity, draft => appendCodeQuote(draft, selection, project));
}

/** Diff comments use the same retained draft and byte budget; no terminal input. */
export function appendTerminalDiffFeedback(client: object, identity: string, feedback: string) {
  return appendDraftQuote(client, identity, draft => ({ text: draft + (draft ? "\n\n" : "") + feedback }));
}

/** Read only the user's selected terminal text, not the entire output history. */
export function appendTerminalOutputQuote(client: object, identity: string, selection: TerminalQuote) {
  return appendDraftQuote(client, identity, draft => appendTerminalQuote(draft, selection));
}

/** Edits text only. Execution and acknowledgements remain with the original PTY. */
export function TerminalInputEditor({ client, identity, tool, files, history, open, active, visible = true, fill, close, fileNavigation = false, contentNavigation = false, changesNavigation = false, focusRequest }: {
  client: object; identity: string; open: boolean; active: boolean;
  tool?: string;
  files?: TerminalFileSearch;
  history?: string[];
  visible?: boolean;
  fill: (text: string) => string | undefined; close: () => void;
  fileNavigation?: boolean; contentNavigation?: boolean; changesNavigation?: boolean;
  focusRequest?: { origin: Element | null };
}) {
  const { storage, record, save, restore } = inputDraft(client, identity);
  const draft = useSyncExternalStore(listener => {
    record.listeners.add(listener); return () => { record.listeners.delete(listener); };
  }, () => record.value);
  useQuestionDraftWarning(!!draft.text && (!storage.enabled || !!record.note));
  const [feedback, setFeedback] = useState("");
  const [historySearch, setHistorySearch] = useState<string>();
  const searching = historySearch === identity && open && visible;
  const input = useRef<HTMLTextAreaElement>(null), ime = useImeKeyboardGuard(identity);
  const expansion = useComposerExpansion(input, identity, open && visible);
  useComposerSizing(input, draft.text, identity, open && visible && !expansion.expanded);
  const editHistory = useRef<(redo: boolean) => void>(() => {});
  const recall = usePromptRecall({ scope: identity, value: draft.text, history, enabled: open && visible,
    setValue: text => { save({ text }); setFeedback(""); }, focus: () => input.current?.focus({ preventScroll: true }) });
  const list = useRef<HTMLDivElement>(null), listId = useId();
  const [focused, setFocused] = useState(false), [composing, setComposing] = useState(false);
  const [selection, setSelection] = useState({ start: 0, end: 0 });
  const [dismissed, setDismissed] = useState("");
  const [selected, setSelected] = useState({ key: "", index: 0 });
  const [fileResult, setFileResult] = useState<{ key: string; paths: string[]; more: boolean; error: string }>();
  const [fileAttempt, setFileAttempt] = useState(0);
  const startFileSearch = useRef<(() => void) | undefined>(undefined);
  const fileChoice = useRef<{ key: string; text: string; start: number; end: number } | undefined>(undefined);
  const [waitingForFile, setWaitingForFile] = useState(false);
  function cancelFileChoice() { fileChoice.current = undefined; setWaitingForFile(false); }
  const caret = useRef<{ text: string; position: Position }>(undefined);
  const completion = useMemo(() => open && visible && focused && !composing && !searching
    ? terminalDraftCommands(draft.text, selection.start, selection.end, tool) : undefined,
  [draft.text, selection.start, selection.end, tool, open, visible, focused, composing, searching]);
  const mention = open && visible && focused && !composing && !searching && files ? projectMention(draft.text, selection.start, selection.end) : undefined;
  const menuKey = completion || mention ? JSON.stringify([identity, tool, completion ? "/" : "@", draft.text, selection.start, selection.end]) : "";
  const menuOpen = !!menuKey && menuKey !== dismissed;
  useEffect(() => {
    if (!open || !visible || historySearch !== identity) setHistorySearch(undefined);
  }, [open, visible, identity, historySearch]);
  const paths = menuOpen && mention && fileResult?.key === menuKey ? fileResult.paths : [];
  const optionCount = completion?.commands.length || paths.length;
  const index = selected.key === menuKey ? Math.min(selected.index, Math.max(0, optionCount - 1)) : 0;
  useEffect(() => {
    cancelFileChoice();
    if (!menuOpen || !mention || !files) return;
    const controller = new AbortController();
    let started = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      if (started || controller.signal.aborted) return;
      started = true; clearTimeout(timer);
      setFileResult(undefined);
      deadline = setTimeout(() => {
        controller.abort(); setFileResult({ key: menuKey, paths: [], more: false, error: "文件查找超时，可手动重试。" });
      }, 15000);
      void files(mention.query, controller.signal).then(result => {
        if (!controller.signal.aborted) setFileResult({ key: menuKey, paths: result.files, more: result.hasMore, error: "" });
      }).catch(error => {
        if (!controller.signal.aborted) setFileResult({ key: menuKey, paths: [], more: false, error: error instanceof Error ? error.message : "文件列表暂不可读" });
      }).finally(() => clearTimeout(deadline));
    };
    const timer = setTimeout(start, 160);
    startFileSearch.current = start;
    return () => {
      clearTimeout(timer); clearTimeout(deadline); controller.abort();
      if (startFileSearch.current === start) startFileSearch.current = undefined;
      if (fileChoice.current?.key === menuKey) fileChoice.current = undefined;
    };
  }, [menuOpen, menuKey, files, fileAttempt]);
  useLayoutEffect(() => {
    const position = caret.current?.text === draft.text ? caret.current.position : record.position;
    const element = input.current;
    if (element && (element.selectionStart !== position.start || element.selectionEnd !== position.end || element.selectionDirection !== position.direction))
      element.setSelectionRange(position.start, position.end, position.direction);
    if (element && element.scrollTop !== position.top) element.scrollTop = position.top;
    if (caret.current?.text === draft.text) caret.current = undefined;
  }, [draft.text]);
  useLayoutEffect(() => {
    if (!menuOpen || document.activeElement !== input.current) return;
    const container = list.current, option = container?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!container || !option) return;
    const top = container.getBoundingClientRect().top + container.clientTop, bounds = option.getBoundingClientRect();
    if (bounds.top < top) container.scrollTop += bounds.top - top;
    else if (bounds.bottom > top + container.clientHeight) container.scrollTop += bounds.bottom - top - container.clientHeight;
  }, [menuOpen, menuKey, index]);
  const wasOpen = useRef(false);
  const visited = useRef(false);
  if (open) visited.current = true;
  useComposerPosition(input, visited.current ? { owner: client, key: "terminal:" + identity } : undefined);
  const requestedFocus = useRef(focusRequest);
  useLayoutEffect(() => {
    const element = input.current;
    if (!element || !open || !visible) return;
    const beforeInput = (event: InputEvent) => {
      if (!event.cancelable || event.isComposing || ime.isComposing() || !["historyUndo", "historyRedo"].includes(event.inputType)) return;
      event.preventDefault(); event.stopPropagation(); editHistory.current(event.inputType === "historyRedo");
    };
    // Native Edit-menu undo is not consistently exposed by React's beforeInput.
    element.addEventListener("beforeinput", beforeInput);
    return () => element.removeEventListener("beforeinput", beforeInput);
  }, [client, identity, open, visible]);
  useLayoutEffect(() => {
    // Showing a retained pane must not steal focus from another conversation.
    const requested = focusRequest && focusRequest !== requestedFocus.current && document.activeElement === focusRequest.origin;
    if (open && visible && (!wasOpen.current || requested)) {
      input.current?.focus({ preventScroll: true });
      if (requested) { setFeedback(""); scrollConversationTarget(input.current); }
    }
    requestedFocus.current = focusRequest;
    wasOpen.current = open;
  }, [open, visible, focusRequest]);
  const tooLarge = useMemo(() => terminalPasteBytes(draft.text, false) > MAX_TERMINAL_INPUT_BYTES, [draft.text]);
  function insert() {
    if (!open || !visible || !active || !draft.text.trim() || tooLarge || draft.filled) return;
    const error = fill(draft.text);
    if (error) { setFeedback(error); return; }
    save({ ...draft, filled: true }); setFeedback("");
  }
  function track(element: HTMLTextAreaElement) {
    if (fileChoice.current && (element.selectionStart !== fileChoice.current.start || element.selectionEnd !== fileChoice.current.end)) cancelFileChoice();
    const position = draftPosition(element);
    if (position.start !== record.position.start || position.end !== record.position.end) record.group = undefined;
    record.position = position;
    setSelection(old => old.start === element.selectionStart && old.end === element.selectionEnd ? old
      : { start: element.selectionStart, end: element.selectionEnd });
  }
  function restoreEdit(redo: boolean) {
    if (!open || !visible || !input.current) return;
    const edit = restore(redo, draftPosition(input.current));
    if (!edit) return;
    caret.current = { text: edit.value.text, position: edit.position };
    setSelection({ start: edit.position.start, end: edit.position.end });
    setFeedback("仅恢复草稿编辑，不会回退 CLI 中已填入的内容或重发。"); input.current.focus({ preventScroll: true });
  }
  editHistory.current = restoreEdit;
  function choose(command: TerminalNativeCommand) {
    if (!menuOpen || !completion || !open || !visible || document.activeElement !== input.current) return;
    const suffix = draft.text.slice(completion.end);
    const separator = !suffix && command.text !== "/" ? " " : "";
    const text = command.text + separator + suffix;
    const cursor = command.text.length + (separator || suffix.startsWith(" ") ? 1 : 0);
    const position = { ...record.position, start: cursor, end: cursor, direction: "none" as const };
    caret.current = { text, position }; setSelection({ start: cursor, end: cursor });
    setDismissed(menuKey); save({ text }, position); setFeedback("");
  }
  function chooseFile(path: string) {
    if (!menuOpen || !mention || !paths.includes(path) || document.activeElement !== input.current) return;
    cancelFileChoice();
    const inserted = insertProjectMention(draft.text, mention, path);
    const position = { ...record.position, start: inserted.cursor, end: inserted.cursor, direction: "none" as const };
    caret.current = { text: inserted.text, position }; setSelection({ start: inserted.cursor, end: inserted.cursor });
    setDismissed(menuKey); save({ text: inserted.text }, position); setFeedback("");
  }
  useLayoutEffect(() => {
    const pending = fileChoice.current, element = input.current;
    if (!pending || fileResult?.key !== pending.key) return;
    cancelFileChoice();
    if (menuOpen && menuKey === pending.key && !fileResult.error && fileResult.paths[0] && !document.hidden && !composing
      && document.activeElement === element && element?.value === pending.text
      && element.selectionStart === pending.start && element.selectionEnd === pending.end) chooseFile(fileResult.paths[0]);
  }, [fileResult, menuOpen, menuKey, waitingForFile]);
  function searchHistory() {
    if (!open || !visible || !history?.length || ime.isComposing()) return;
    if (searching) { input.current?.parentElement?.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus({ preventScroll: true }); return; }
    cancelFileChoice(); setDismissed(menuKey); setHistorySearch(identity);
  }
  function closeHistorySearch() {
    setHistorySearch(undefined); input.current?.focus({ preventScroll: true });
  }
  if (!visited.current) return null;
  const shown = open && visible;
  return <div {...ime.bind} hidden={!shown} inert={!shown} style={shown ? undefined : { display: "none" }}
    className="kb-terminal-confirm" data-kb-child-layer role="group" aria-label="原生输入编辑" onKeyDown={event => {
    if (!shown) return;
    if (!ime.isComposingKey(event) && terminalNavigationKey(event, fileNavigation, contentNavigation, changesNavigation)) return;
    event.stopPropagation();
    if (ime.isComposingKey(event)) return;
    if (event.key === "Escape" && isPlainKey(event)) {
      event.preventDefault(); if (!event.repeat) { if (searching) closeHistorySearch(); else if (expansion.expanded) expansion.collapse(); else close(); }
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault(); if (!event.repeat && !searching) insert();
    }
  }}>
    <span>Enter 换行 · ⌘/Ctrl+Enter 仅填入，不发送。{history?.length ? "空草稿 ↑ 浏览已加载需求，文末 ↓ 返回。" : ""}先确认 CLI 位于输入框；不清空已有输入。</span>
    <div className="kb-mention-input kb-compose-input" style={{ flexBasis: "100%" }}>
      <ComposerExpandButton {...expansion} />
      <textarea ref={input} aria-label="原生 CLI 输入草稿" rows={3} value={draft.text} data-kb-compose-expanded={expansion.expanded || undefined}
        title="⌘/Ctrl+Z 撤销编辑 · ⌘/Ctrl+Shift+Z 或 Ctrl+Y 重做。仅修改草稿，不回退 CLI。"
        placeholder={files ? "补充需求，/ 选择命令，@ 查找工程文件" : terminalNativeCommands(tool).length ? "补充需求，或输入 / 选择 CLI 命令" : undefined}
        aria-autocomplete={terminalNativeCommands(tool).length || files ? "list" : undefined}
        aria-haspopup={terminalNativeCommands(tool).length || files ? "listbox" : undefined} aria-expanded={menuOpen}
        aria-controls={menuOpen ? listId : undefined} aria-activedescendant={menuOpen && optionCount ? `${listId}-${index}` : undefined}
        onFocus={event => { setFocused(true); track(event.currentTarget); }} onBlur={() => { cancelFileChoice(); setFocused(false); setComposing(false); }}
        onSelect={event => track(event.currentTarget)}
        onCompositionStart={() => { cancelFileChoice(); record.group = undefined; setComposing(true); }} onCompositionEnd={event => {
          if (event.currentTarget.value !== record.value.text)
            save({ text: event.currentTarget.value }, draftPosition(event.currentTarget), "composition");
          record.group = undefined; setComposing(false); track(event.currentTarget);
        }}
        onScroll={event => { record.position = draftPosition(event.currentTarget); }}
        onChange={event => {
          cancelFileChoice();
          const type = (event.nativeEvent as InputEvent).inputType;
          const kind = composing ? "composition"
            : !type || ["insertText", "deleteContentBackward", "deleteContentForward"].includes(type) ? type || "insertText" : undefined;
          save({ text: event.target.value }, draftPosition(event.currentTarget), kind);
          track(event.currentTarget); setFeedback(""); setDismissed("");
        }}
        onKeyDown={event => {
          if (ime.isComposingKey(event)) return;
          if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "r" && history?.length) {
            event.preventDefault(); event.stopPropagation(); if (!event.repeat) searchHistory(); return;
          }
          if (!event.altKey && (event.metaKey !== event.ctrlKey) && (event.key.toLowerCase() === "z"
            || event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === "y")) {
            cancelFileChoice(); event.preventDefault(); event.stopPropagation(); restoreEdit(event.shiftKey || event.key.toLowerCase() === "y"); return;
          }
          if (!menuOpen) { recall.keyDown(event); return; }
          if (event.key === "Escape" && isPlainKey(event)) {
            event.preventDefault(); event.stopPropagation(); if (!event.repeat) { cancelFileChoice(); setDismissed(menuKey); } return;
          }
          if (isPlainKey(event) && ["ArrowDown", "ArrowUp"].includes(event.key)) {
            cancelFileChoice();
            event.preventDefault(); event.stopPropagation();
            setSelected({ key: menuKey, index: optionCount ? (index + (event.key === "ArrowDown" ? 1 : -1) + optionCount) % optionCount : 0 }); return;
          }
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
            event.preventDefault(); event.stopPropagation(); return;
          }
          if (isPlainKey(event) && ["Enter", "Tab"].includes(event.key)) {
            if (!optionCount && event.key === "Tab") return;
            event.preventDefault(); event.stopPropagation();
            if (!event.repeat) {
              if (completion) choose(completion.commands[index]!);
              else if (paths[index]) chooseFile(paths[index]!);
              else if (mention && event.key === "Enter" && fileResult?.key !== menuKey) {
                fileChoice.current = { key: menuKey, text: draft.text, start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd };
                setWaitingForFile(true); startFileSearch.current?.();
              }
            }
          }
        }} />
      {searching && <PromptHistorySearch key={identity} history={history || []} choose={recall.reuse} close={closeHistorySearch} />}
      {menuOpen && <section className="kb-mention-menu" aria-label={mention ? "原生工程文件补全" : "原生命令补全"}>
        <div className="kb-mention-hint"><span>{mention ? "工程文件路径" : "CLI 命令"}</span><small>↑↓ 选择 · Enter / Tab 写入草稿 · Esc 关闭</small></div>
        <div ref={list} id={listId} role="listbox" aria-label={mention ? "原生 CLI 工程文件建议" : "原生 CLI 命令建议"}
          aria-busy={!!mention && fileResult?.key !== menuKey}>
          {completion?.commands.map((command, i) => <button type="button" role="option" id={`${listId}-${i}`} key={command.text}
            tabIndex={-1} aria-selected={i === index} title={command.note} onMouseDown={event => event.preventDefault()} onClick={() => choose(command)}
          >{command.text} · {command.label}</button>)}
          {paths.map((path, i) => <button type="button" role="option" id={`${listId}-${i}`} key={path} tabIndex={-1}
            aria-selected={i === index} title={path} onMouseDown={event => event.preventDefault()} onClick={() => chooseFile(path)}>{path}</button>)}
          {mention && (fileResult?.key !== menuKey ? <small role="status">{waitingForFile ? "找到后写入草稿 · Esc 取消…" : "查找中…"}</small> : fileResult.error ? <small role="alert">{fileResult.error}</small>
            : !paths.length ? <small>没有匹配的文本/代码文件</small> : fileResult.more && <small>输入更多路径缩小范围</small>)}
        </div>
        {mention && fileResult?.key === menuKey && fileResult.error && <button type="button" onMouseDown={event => event.preventDefault()}
          onClick={() => setFileAttempt(value => value + 1)}>重试文件查找</button>}
        <small>{mention ? "仅写入文件路径，不读取正文或发送；实际文件引用由原 CLI 处理。" : "仅编辑本地草稿，不执行、不发送；可用功能以当前 CLI 版本为准。"}</small>
      </section>}
    </div>
    {recall.notice}
    {tooLarge && <small role="status">超过单次32KB上限，请缩小范围；未截断、未填入。</small>}
    <button type="button" disabled={!active || !draft.text.trim() || tooLarge || draft.filled} onClick={insert}>填入 CLI</button>
    <button type="button" aria-label="撤销编辑" disabled={!record.undo.length} title="⌘/Ctrl+Z；只恢复草稿，不回退 CLI" onClick={() => restoreEdit(false)}>↶</button>
    <button type="button" aria-label="重做编辑" disabled={!record.redo.length} title="⌘/Ctrl+Shift+Z 或 Ctrl+Y" onClick={() => restoreEdit(true)}>↷</button>
    {!!history?.length && <button type="button" aria-expanded={searching} title="Ctrl+R，仅在草稿内搜索已加载需求"
      onClick={searching ? closeHistorySearch : searchHistory}>搜索历史需求</button>}
    <button type="button" disabled={!draft.text} onClick={() => { save({ text: "" }); setFeedback(""); input.current?.focus(); }}>清空草稿</button>
    <button type="button" data-kb-child-layer-close onClick={close}>收起</button>
    <small role="status">{record.note || feedback || (draft.filled
      ? "已请求填入，请核验 CLI；没有追加回车。草稿保留，不会自动重发。"
      : storage.enabled ? "草稿保留于本标签页，刷新可恢复；不会自动填入。" : "草稿仅在当前连接内保留，刷新前请复制。")}</small>
  </div>;
}
