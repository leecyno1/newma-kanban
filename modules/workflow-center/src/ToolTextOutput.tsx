import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject, type UIEventHandler } from "react";
import { CopyText } from "./ConversationCopy";
import { QuoteReply } from "./PromptRecall";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { observeConversationSearchHighlight } from "./conversation-search-highlight";
import { scrollConversationRange } from "./conversation-scroll";

const activeHighlightName = "newma-tool-output-current";

/** A bounded text fragment, not an editor or a new log reader. Keep its pre stable. */
export const ToolTextOutput = memo(function ToolTextOutput({ text, label, heading = label, note, outputLabel = label, copyLabel = "复制" + label,
  outputRef, onScroll, onSearchChange, quoteContext }: {
  text: string; label: string; heading?: ReactNode; note?: ReactNode; outputLabel?: string; copyLabel?: string; quoteContext?: string;
  outputRef?: RefObject<HTMLPreElement | null>; onScroll?: UIEventHandler<HTMLPreElement>; onSearchChange?: (open: boolean) => void;
}) {
  const local = useRef<HTMLPreElement>(null), output = outputRef || local, input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false), [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]), [index, setIndex] = useState(0);
  const reveal = useRef(false), focusSearch = useRef(false), ime = useImeKeyboardGuard();
  const searchChange = useRef(onSearchChange); searchChange.current = onSearchChange;
  const current = ranges[index];
  useEffect(() => {
    if (!open) return;
    searchChange.current?.(true);
    return () => searchChange.current?.(false);
  }, [open]);
  useEffect(() => {
    if (!open || !output.current || !query.trim()) { setRanges(previous => previous.length ? [] : previous); return; }
    return observeConversationSearchHighlight(output.current, query, matches => {
      setRanges(matches); setIndex(previous => Math.min(previous, Math.max(0, matches.length - 1)));
      if (reveal.current && matches[0] && output.current) scrollConversationRange(output.current, matches[0]);
      reveal.current = false;
    }, 1000);
  }, [open, query, text, output]);
  useEffect(() => {
    if (!current || typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
    const registry = CSS.highlights, highlight = registry.get(activeHighlightName) || new Highlight();
    highlight.priority = 1; highlight.add(current); registry.set(activeHighlightName, highlight);
    return () => { highlight.delete(current); if (!highlight.size && registry.get(activeHighlightName) === highlight) registry.delete(activeHighlightName); };
  }, [current]);
  useLayoutEffect(() => {
    if (open && focusSearch.current) {
      focusSearch.current = false; input.current?.focus({ preventScroll: true }); input.current?.select();
    }
  }, [open]);
  function changeOpen(value: boolean) {
    if (value === open) { if (value) { input.current?.focus({ preventScroll: true }); input.current?.select(); } return; }
    // A retained search must not refocus or select its text when Activity resumes.
    focusSearch.current = value;
    setOpen(value);
    if (!value) output.current?.focus({ preventScroll: true });
  }
  function navigate(previous = false) {
    if (!ranges.length || !output.current) return;
    const next = (index + (previous ? -1 : 1) + ranges.length) % ranges.length;
    setIndex(next); scrollConversationRange(output.current, ranges[next]!);
  }
  return <section className="kb-tool-text" {...ime.bind} onKeyDown={event => {
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    if (event.key.toLowerCase() === "f" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) changeOpen(true);
    } else if (open && event.key === "Escape" && isPlainKey(event)) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) changeOpen(false);
    } else if (open && !event.altKey && !event.ctrlKey && !event.metaKey
      && (event.key === "F3" || event.key === "Enter" && event.target === input.current)) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) navigate(event.shiftKey);
    }
  }}>
    <div className="kb-tool-text-bar"><small>{heading}{note}</small><span>
      <button type="button" aria-label={"查找" + label} title="查找当前已加载片段 · ⌘/Ctrl+F" aria-expanded={open} onClick={() => changeOpen(true)}>查找</button>
      <CopyText text={text} label={copyLabel} /><QuoteReply text={text} label={"引用" + label} selectionRoot={output} />
    </span></div>
    {open && <div className="kb-tool-text-search" role="search" aria-label={label + "片段查找"}>
      <input ref={input} value={query} maxLength={512} aria-label={"查找" + label + "当前片段"} placeholder="仅查找当前片段"
        onChange={event => { reveal.current = true; setIndex(0); setQuery(event.target.value); }} />
      <small role="status" aria-label={label + "匹配数"}>{!query.trim() ? "当前片段" : ranges.length ? `${index + 1} / ${ranges.length >= 1000 ? "≥1000" : ranges.length}` : "无匹配"}</small>
      <button type="button" aria-label={label + "上一处匹配"} title="上一处 · Shift+Enter" disabled={!ranges.length} onClick={() => navigate(true)}>↑</button>
      <button type="button" aria-label={label + "下一处匹配"} title="下一处 · Enter" disabled={!ranges.length} onClick={() => navigate()}>↓</button>
      <button type="button" aria-label={"关闭" + label + "查找"} title="关闭查找 · Esc" onClick={() => changeOpen(false)}>×</button>
    </div>}
    <pre ref={output} aria-label={outputLabel} data-reply-quote data-reply-quote-context={quoteContext} tabIndex={0} onScroll={onScroll}>{text}</pre>
  </section>;
});
