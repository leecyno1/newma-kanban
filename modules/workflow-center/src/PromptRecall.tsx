import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { PromptHistorySearch, type EarlierPrompts } from "./PromptHistorySearch";

type Handler = (text: string) => void;
const RecallContext = createContext<{ enabled: boolean; reuse: Handler; register: (handler: Handler) => () => void } | null>(null);

// A stable handler avoids rerendering historical messages on every keystroke.
function RecallProvider({ children }: { children: ReactNode }) {
  const handler = useRef<Handler | undefined>(undefined);
  const [enabled, setEnabled] = useState(false);
  const register = useCallback((next: Handler) => {
    handler.current = next; setEnabled(true);
    return () => { if (handler.current === next) { handler.current = undefined; setEnabled(false); } };
  }, []);
  const reuse = useCallback((text: string) => handler.current?.(text), []);
  const value = useMemo(() => ({ enabled, reuse, register }), [enabled, reuse, register]);
  return <RecallContext.Provider value={value}>{children}</RecallContext.Provider>;
}

export function PromptRecallScope({ children }: { children: ReactNode }) {
  const parent = useContext(RecallContext);
  return parent ? children : <RecallProvider>{children}</RecallProvider>;
}

export function ReusePrompt({ text }: { text: string }) {
  const recall = useContext(RecallContext);
  return recall?.enabled && text.trim() ? <button type="button" className="kb-copy kb-reuse-prompt"
    title="放入输入区后修改；只复用文字，不撤销历史、不自动发送" onClick={() => recall.reuse(text)}>复用需求</button> : null;
}

const quotedReply = (text: string, body?: Element | null) => {
  const context = body?.getAttribute("data-reply-quote-context");
  return (context ? context + "\n\n" + text : text).replace(/\r\n?/g, "\n").split("\n").map(line => "> " + line).join("\n") + "\n\n";
};

function selectedReply(root: HTMLElement | null) {
  const selection = window.getSelection();
  if (!root || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const body = start?.closest<HTMLElement>(".kb-conversation-body, [data-reply-quote]");
  if (!body || !root.contains(body) || !body.contains(range.endContainer)
    || !body.hasAttribute("data-reply-quote") && !body.closest(".kb-message")?.classList.contains("assistant")) return;
  return { body, selection };
}

/** Read only the selection endpoints, not the streamed message tree. */
export function useReplyQuoteShortcut(root: RefObject<HTMLElement | null>, scope?: string) {
  const recall = useContext(RecallContext);
  useEffect(() => {
    if (!scope || !recall?.enabled) return;
    // A task switch cannot inherit a selection made in the previous task.
    let selectedBody: HTMLElement | undefined;
    const selectionChanged = () => { selectedBody = selectedReply(root.current)?.body; };
    const keyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Enter" || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || event.isComposing || event.keyCode === 229
        || event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], .kb-code-editor, .kb-terminal-screen')) return;
      const selected = selectedReply(root.current);
      if (!selected || selected.body !== selectedBody) return;
      const text = selected.selection.toString().trim();
      if (!text) return;
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) recall.reuse(quotedReply(text, selected.body));
    };
    document.addEventListener("selectionchange", selectionChanged);
    document.addEventListener("keydown", keyDown);
    return () => { document.removeEventListener("selectionchange", selectionChanged); document.removeEventListener("keydown", keyDown); };
  }, [root, scope, recall?.enabled, recall?.reuse]);
}

export function QuoteReply({ text, label = "引用回复", selectionRoot }: { text: string; label?: string; selectionRoot?: RefObject<HTMLElement | null> }) {
  const recall = useContext(RecallContext);
  return recall?.enabled && text.trim() ? <button type="button" className="kb-copy" aria-label={label}
    title="引用选中文字；未选中时引用整条回复。选区追问 Alt+Enter，不自动发送"
    onPointerDown={event => event.preventDefault()} onClick={event => {
      const body = selectionRoot ? selectionRoot.current : event.currentTarget.closest(".kb-message")?.querySelector(".kb-conversation-body");
      const selection = window.getSelection();
      const range = selection?.rangeCount === 1 ? selection.getRangeAt(0) : undefined;
      const selected = range && body?.contains(range.startContainer) && body.contains(range.endContainer)
        ? selection?.toString().trim() : "";
      recall.reuse(quotedReply(selected || text, body));
    }}>{label}</button> : null;
}

export function usePromptRecall({ scope, value, setValue, focus, enabled, history, searchableHistory = false, earlierPrompts }: {
  scope: string; value: string; setValue: Handler; focus: () => void; enabled: boolean; history?: string[]; searchableHistory?: boolean; earlierPrompts?: EarlierPrompts | EarlierPrompts[];
}) {
  const register = useContext(RecallContext)?.register;
  const latest = useRef({ scope, value, setValue, focus, enabled });
  latest.current = { scope, value, setValue, focus, enabled };
  const [change, setChange] = useState<{ scope: string; before: string; after: string }>();
  const [navigation, setNavigation] = useState<{ scope: string; items: string[]; index: number; value: string }>();
  const [error, setError] = useState<{ scope: string; message: string }>();
  const [searchScope, setSearchScope] = useState<string>();
  useEffect(() => { if (!enabled || searchScope !== scope) setSearchScope(undefined); }, [enabled, scope, searchScope]);
  const focusPending = useRef(false);
  const reuse = useCallback((text: string) => {
    const current = latest.current;
    if (!current.enabled || !text.trim()) return false;
    const next = current.value ? current.value + "\n\n" + text : text;
    if (next.length > 16000) { setError({ scope: current.scope, message: "加入后超过输入上限，请先精简草稿；原内容未改变。" }); return false; }
    current.setValue(next);
    setNavigation(undefined); setChange({ scope: current.scope, before: current.value, after: next }); setError(undefined); focusPending.current = true;
    return true;
  }, []);
  useLayoutEffect(() => enabled ? register?.(reuse) : undefined, [register, reuse, scope, enabled]);
  useLayoutEffect(() => {
    if (focusPending.current) { focusPending.current = false; latest.current.focus(); }
  });
  const undoable = enabled && change?.scope === scope && change.after === value;
  function undo() {
    if (!undoable) return;
    setValue(change.before); setNavigation(undefined); setChange(undefined); setError(undefined); focusPending.current = true;
  }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (searchableHistory && enabled && !event.defaultPrevented && !event.nativeEvent.isComposing && event.keyCode !== 229
      && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "r") {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) setSearchScope(scope);
      return;
    }
    if (!enabled || event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || event.keyCode === 229
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const input = event.currentTarget;
    const active = navigation?.scope === scope && navigation.value === value ? navigation : undefined;
    const atFirstLine = input.selectionStart === input.selectionEnd && !value.slice(0, input.selectionStart).includes("\n");
    if (event.key === "ArrowUp" && atFirstLine && (active || !value)) {
      const items = active?.items || history?.filter(item => item.trim()) || [];
      const index = active ? active.index + 1 : 0;
      if (index >= items.length) return;
      const next = items[index]!;
      event.preventDefault(); event.stopPropagation();
      if (next.length > 16000) { setError({ scope, message: "历史需求超过输入上限，请从原消息复制并精简后再粘贴。" }); return; }
      setValue(next); setNavigation({ scope, items, index, value: next });
      setChange({ scope, before: "", after: next }); setError(undefined);
    } else if (event.key === "ArrowDown" && active && input.selectionStart === value.length && input.selectionEnd === value.length) {
      event.preventDefault(); event.stopPropagation();
      const index = active.index - 1, next = index < 0 ? "" : active.items[index]!;
      setValue(next); setNavigation(index < 0 ? undefined : { ...active, index, value: next });
      setChange(index < 0 ? undefined : { scope, before: "", after: next }); setError(undefined);
    } else if (event.key === "ArrowDown" && undoable && input.selectionStart === value.length && input.selectionEnd === value.length) {
      event.preventDefault(); event.stopPropagation(); undo();
    }
  }
  return { reuse, keyDown,
    searchButton: searchableHistory && enabled ? <button type="button" data-kb-prompt-history-trigger aria-label="搜索历史需求" title="Ctrl+R · 搜索并复用已加载的需求，不发送"
      aria-expanded={searchScope === scope} onClick={() => setSearchScope(searchScope === scope ? undefined : scope)}>历史需求</button> : null,
    search: searchableHistory && enabled && searchScope === scope ? <div className="kb-prompt-history-anchor">
      <PromptHistorySearch key={scope} history={history || []} older={earlierPrompts} choose={reuse} close={() => { setSearchScope(undefined); focusPending.current = true; }} />
      {error?.scope === scope && <small role="alert" className="kb-inline-error">{error.message}</small>}
    </div> : null,
    notice: error?.scope === scope ? <small role="status" className="kb-inline-error">{error.message}</small>
    : undoable ? <div className="kb-composer-bottom" role="status"><small>已加入文字 · 原历史与附件不变 · 修改后由你发送</small><button type="button" onClick={undo}>撤销加入</button></div> : null };
}
