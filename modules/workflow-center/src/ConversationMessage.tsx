import { lazy, memo, useCallback, useDeferredValue, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CopyText } from "./ConversationCopy";
import { ConversationBody, watchConversationViewport } from "./ConversationBody";
import { QuoteReply, ReusePrompt } from "./PromptRecall";
import { useConversationSearchHighlight } from "./conversation-search-highlight";
import { loadConversationMarkdown, loadStreamingMarkdown, preparedConversationMarkdown, preparedStreamingMarkdown } from "./conversation-renderers";
import { useOutlinePrompt } from "./ConversationOutline";

const RichText = lazy(() => loadConversationMarkdown().then(module => ({ default: module.ConversationMarkdown })));
const StreamingText = lazy(loadStreamingMarkdown);

// Choose once per body. Prepared code need not suspend, and a body that already
// used lazy loading must not change component identity on its next token.
function PreparedText({ text }: { text: string }) {
  const [Renderer] = useState(() => preparedConversationMarkdown() || RichText);
  return <Renderer text={text} />;
}
function PreparedStream({ text, streaming }: { text: string; streaming: boolean }) {
  const [Renderer] = useState(() => preparedStreamingMarkdown() || StreamingText);
  // Let typing/navigation commit before parsing the next live Markdown frame.
  // Completion bypasses the deferred value so the final answer is never stale.
  const deferredText = useDeferredValue(text);
  return <Renderer text={streaming ? deferredText : text} streaming={streaming} />;
}

export const StreamingConversationMarkdown = memo(function StreamingConversationMarkdown({ text, streaming, immediate = streaming, active = true }: { text: string; streaming: boolean; immediate?: boolean; active?: boolean }) {
  // History starts with the lighter renderer. Once a live reply starts, retain
  // its streaming tree through completion so code blocks and selections stay stable.
  const hasStreamed = useRef(streaming);
  if (!active) return null;
  if (streaming) hasStreamed.current = true;
  return <ConversationBody immediate={immediate} fallback={<p className="kb-markdown-fallback">{text}</p>}>
    {hasStreamed.current ? <PreparedStream text={text} streaming={streaming} /> : <PreparedText text={text} />}
  </ConversationBody>;
}, (previous, next) => {
  // A hidden reply keeps its last rendered body while receipt observation
  // continues outside. Native-first cards do not mount a Markdown renderer.
  // Resuming compares with the last presented props, not a stale text cache.
  return next.active === false || previous.active === next.active && previous.text === next.text
    && previous.streaming === next.streaming && previous.immediate === next.immediate;
});

// Parse only when the message changes, not on every composer keystroke or heartbeat.
export const ConversationMarkdown = memo(function ConversationMarkdown({ text, immediate = false }: { text: string; immediate?: boolean }) {
  return <ConversationBody immediate={immediate} fallback={<p className="kb-markdown-fallback">{text}</p>}><PreparedText text={text} /></ConversationBody>;
});

/** Preserve text/anchors for search, but do not mount thousands of offscreen action controls. */
function MessageHeader({ label, text, role, revealed, actions, truncated }: { label: string; text: string; role: string; revealed: boolean; actions?: ReactNode; truncated?: boolean }) {
  return <header><small>{label}</small>
    {truncated && <small role="status">正文仅显示片段</small>}
    {revealed && !!text && <><CopyText text={text} label={truncated ? "复制已显示片段" : "复制消息"} buttonText={truncated ? "复制片段" : "复制"} />{role === "user" ? !truncated && <ReusePrompt text={text} /> : <QuoteReply text={text} label={truncated ? "引用已显示片段" : "引用回复"} />}</>}{actions}
  </header>;
}

/** One viewport subscription per message serves both its actions and tool controls. */
function useMessageControls(defer: boolean, windowed: boolean) {
  const article = useRef<HTMLElement>(null);
  const [revealed, setRevealed] = useState(!defer || typeof IntersectionObserver === "undefined");
  const [height, setHeight] = useState(0);
  const visible = useRef(revealed); visible.current = revealed;
  const reveal = useCallback(() => setRevealed(true), []);
  const leave = useCallback((measuredHeight: number) => {
    const node = article.current;
    if (!visible.current || !node) return;
    const selection = node.ownerDocument.getSelection();
    // Explicit readers and user interaction own their state, even offscreen.
    if (node.contains(node.ownerDocument.activeElement) || node.querySelector('details[open], [aria-expanded="true"]')
      || selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(node)) return;
    setHeight(measuredHeight);
    setRevealed(false);
  }, []);
  useLayoutEffect(() => {
    if (!defer) { reveal(); return; }
    if (!windowed && revealed || !article.current) return;
    const element = article.current, root = element.closest(".kb-messages");
    if (!root || typeof IntersectionObserver === "undefined") { reveal(); return; }
    return watchConversationViewport(element, root, reveal, windowed ? leave : undefined);
  }, [defer, revealed, reveal, windowed, leave]);
  return { article, reveal, visible: !defer || revealed, height };
}

export const ConversationMessage = memo(function ConversationMessage({ role, text, label, index, messageKey, match, active, searchQuery = "", immediate, streaming = false, deferLayout = false, windowed = false, actions, children, leading, truncated = false }: {
  role: string; text: string; label: string; index: number; messageKey?: string; match?: boolean; active?: boolean; immediate?: boolean;
  searchQuery?: string; streaming?: boolean; deferLayout?: boolean; windowed?: boolean; actions?: ReactNode; children?: ReactNode | ((controlsVisible: boolean) => ReactNode); leading?: ReactNode | ((controlsVisible: boolean) => ReactNode); truncated?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  const controls = useMessageControls(deferLayout && !active && !streaming, windowed);
  useOutlinePrompt(controls.article, role === "user" && !truncated ? text : undefined);
  const plain = windowed && !controls.visible;
  // Full text stays in the source model for search/export. Keep only a height
  // anchor offscreen; expanded readers, selections and active hits stay mounted.
  useConversationSearchHighlight(body, !plain && match ? searchQuery : "");
  return <article ref={controls.article} onPointerEnter={controls.reveal} onFocusCapture={controls.reveal}
    style={plain ? { height: controls.height || 140, overflow: "hidden" } : undefined}
    data-kb-windowed={plain ? "placeholder" : windowed ? "rich" : undefined}
    data-message-index={index} data-kb-message-key={messageKey} data-kb-defer-layout={deferLayout && !active && !streaming ? "true" : undefined} data-kb-user-prompt={role === "user" && !truncated ? "true" : undefined} tabIndex={role === "user" ? -1 : undefined} className={`kb-message ${role === "user" ? "user" : "assistant"}${match ? " kb-search-match" : ""}${active ? " kb-search-current" : ""}`}>
    {plain ? `${label} · 历史消息` : <><MessageHeader label={label} text={text} role={role} revealed={controls.visible} actions={actions} truncated={truncated} />
    {typeof leading === "function" ? leading(controls.visible) : leading}
    {(!!text || !children) && <div ref={body}>{role === "user" ? <p>{text}</p>
      : <StreamingConversationMarkdown text={text} streaming={streaming} immediate={immediate || active || windowed} />}</div>}
    {typeof children === "function" ? children(controls.visible) : children}</>}
  </article>;
});
