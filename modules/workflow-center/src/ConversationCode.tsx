import { memo, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { CopyText } from "./ConversationCopy";
import type { CodeToken } from "./code-highlight";
import { PrepareTerminalCommand } from "./TerminalCommand";
import { ReferenceRun } from "./FileReferences";

const HIGHLIGHT_LIMIT = 32_000;
type Highlighted = { language: string; text: string; tokens: CodeToken[] };

export const ConversationCode = memo(function ConversationCode({ text, language }: { text: string; language: string }) {
  const id = useId();
  const pre = useRef<HTMLPreElement>(null);
  const [expanded, setExpanded] = useState(false), [wrap, setWrap] = useState(false);
  const [highlighted, setHighlighted] = useState<Highlighted>();
  const prepareTerminal = useContext(PrepareTerminalCommand), runId = useContext(ReferenceRun);
  const [terminalNotice, setTerminalNotice] = useState<{ source: string; error?: string }>();
  const name = language.trim().toLowerCase();
  const lines = useMemo(() => Math.max(1, text.split("\n").length - Number(text.endsWith("\n"))), [text]);
  useEffect(() => {
    if (!name || name === "text" || text.length > HIGHLIGHT_LIMIT) return;
    let cancelled = false;
    let pending: Highlighted | undefined;
    const apply = () => {
      if (cancelled || !pending) return;
      const selection = document.getSelection();
      // Replacing text nodes while copying would discard the reader's selection.
      if (selection && !selection.isCollapsed && (pre.current?.contains(selection.anchorNode) || pre.current?.contains(selection.focusNode))) {
        document.addEventListener("selectionchange", apply); return;
      }
      setHighlighted(pending); pending = undefined;
      document.removeEventListener("selectionchange", apply);
    };
    // Plain text is immediate. Coalesce token bursts rather than parsing on every delta.
    const timer = setTimeout(() => {
      void import("./code-highlight").then(module => module.codeHighlighter(name)).then(highlight => {
        if (!cancelled && highlight) { pending = { language: name, text, tokens: highlight(text) }; apply(); }
      }).catch(() => { /* Optional colour must never hide the code or block a reply. */ });
    }, 80);
    return () => { cancelled = true; clearTimeout(timer); document.removeEventListener("selectionchange", apply); };
  }, [text, name]);
  const body = useMemo(() => {
    // The size limit stops new parsing, not already-rendered tokens. Dropping
    // their DOM as a live block crosses the limit would erase a reader's selection.
    if (!highlighted || highlighted.language !== name || !text.startsWith(highlighted.text)) return text;
    const parts: ReactNode[] = [];
    let offset = 0;
    for (const token of highlighted.tokens) {
      if (token.from > offset) parts.push(text.slice(offset, token.from));
      parts.push(<span key={token.from} className={token.classes}>{text.slice(token.from, token.to)}</span>);
      offset = token.to;
    }
    if (offset < text.length) parts.push(text.slice(offset));
    return parts;
  }, [text, name, highlighted]);
  return <div className="kb-code-block" data-expanded={expanded || undefined} data-wrap={wrap || undefined}>
    <div><span>{language || "text"} · {lines} 行</span><span className="kb-code-actions">
      <button type="button" data-kb-reading-action aria-label="代码自动换行" aria-pressed={wrap} onClick={() => setWrap(value => !value)}>换行</button>
      {lines > 24 && <button type="button" data-kb-reading-action aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(value => !value)}>{expanded ? "收起代码" : "展开代码"}</button>}
      <CopyText text={text.replace(/\n$/, "")} label="复制代码" />
      {prepareTerminal && ["sh", "bash", "zsh", "shell"].includes(name) && <button type="button" data-kb-reading-action
        title="打开当前工程终端预览，不自动启动或执行" onClick={event => {
          const error = prepareTerminal(text.replace(/\n$/, ""), runId, event.currentTarget);
          setTerminalNotice({ source: text, error });
        }}>送到终端</button>}
    </span></div>
    {terminalNotice?.source === text && <small role="status" className={terminalNotice.error ? "kb-inline-error" : "kb-history-note"}>{terminalNotice.error || "已打开终端预览，尚未传入。"}</small>}
    <pre ref={pre} id={id} tabIndex={0} aria-label={`${language || "text"} 代码`}><code className={language ? `language-${language}` : undefined}>{body}</code></pre>
  </div>;
});
