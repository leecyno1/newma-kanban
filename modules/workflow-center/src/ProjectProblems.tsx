import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectProblem } from "./project-language";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";

const problemKey = (item: ProjectProblem) => JSON.stringify([item.path, item.range, item.message, item.code]);

/** Asynchronous hints for opened buffers, not a whole-project build result. */
export function ProjectProblems({ problems, choose, quote }: { problems: ProjectProblem[]; choose: (problem: ProjectProblem) => void;
  quote?: (problem: ProjectProblem) => string | undefined }) {
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [level, setLevel] = useState("all"), [selected, setSelected] = useState<string>();
  const [notice, setNotice] = useState<{ problem: ProjectProblem; text: string; error: boolean }>();
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), id = useId(), ime = useImeKeyboardGuard();
  const matches = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return problems.filter(item => (level === "all" || (level === "error" ? item.severity === 1 : item.severity === 2))
      && terms.every(term => `${item.path} ${item.message} ${item.code ?? ""} ${item.source || ""}`.toLocaleLowerCase().includes(term)))
      .sort((a, b) => a.severity - b.severity || a.path.localeCompare(b.path) || a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
  }, [problems, level, query]);
  const active = Math.max(0, matches.findIndex(item => problemKey(item) === selected));
  function quoteSelected() {
    const problem = matches[active];
    if (!quote || !problem) return;
    const error = quote(problem);
    setNotice({ problem, text: error || "已加入当前需求草稿；未发送。", error: !!error });
  }
  useLayoutEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>(`[data-problem-index="${active}"]`);
    if (!box || !row || !box.contains(document.activeElement) && document.activeElement !== input.current) return;
    const bounds = row.getBoundingClientRect(), top = box.getBoundingClientRect().top + box.clientTop;
    if (bounds.top < top) box.scrollTop += bounds.top - top;
    else if (bounds.bottom > top + box.clientHeight) box.scrollTop += bounds.bottom - top - box.clientHeight;
  }, [active, matches]);
  return <details className="kb-code-references kb-code-problems" onToggle={event => setOpen(event.currentTarget.open)} {...ime.bind}>
    <summary>代码问题 · {problems.length}</summary>
    {open && <div onKeyDown={event => {
      if (ime.isComposingKey(event)) return;
      event.stopPropagation();
      if (event.target === input.current && event.key === "Enter" && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && quote) {
        event.preventDefault(); if (!event.repeat) quoteSelected(); return;
      }
      if (!isPlainKey(event)) return;
      if (event.key === "Escape") { event.preventDefault(); if (!event.repeat) (event.currentTarget.parentElement as HTMLDetailsElement).querySelector("summary")?.focus({ preventScroll: true }); }
      else if (event.target === input.current && matches.length && ["ArrowUp", "ArrowDown"].includes(event.key)) {
        event.preventDefault(); setSelected(problemKey(matches[(active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length]!));
      } else if (event.target === input.current && event.key === "Enter") {
        event.preventDefault(); if (!event.repeat && matches[active]) choose(matches[active]!);
      }
    }}>
      <header className="kb-changes-toolbar"><input ref={input} role="combobox" aria-label="筛选代码问题" aria-autocomplete="list"
        aria-expanded="true" aria-controls={id} aria-activedescendant={matches[active] ? `${id}-${active}` : undefined}
        placeholder="文件、问题或诊断编号…" maxLength={200} value={query} onChange={event => { setQuery(event.target.value); setSelected(undefined); }} />
        <select aria-label="问题级别" value={level} onChange={event => { setLevel(event.target.value); setSelected(undefined); }}>
          <option value="all">全部级别</option><option value="error">仅错误</option><option value="warning">仅警告</option></select>
        {quote && <button type="button" disabled={!matches.length} title="Alt+Enter · 将诊断和附近代码加入草稿，不发送"
          onClick={quoteSelected}>引用所选问题</button>}</header>
      <div ref={list} id={id} role="listbox" aria-label="已打开文件的问题" className="kb-code-reference-list">
        {matches.map((item, index) => <button key={problemKey(item)} type="button" role="option" id={`${id}-${index}`} tabIndex={-1}
          data-problem-index={index} data-severity={item.severity} aria-selected={index === active}
          onMouseDown={event => event.preventDefault()} onClick={() => choose(item)} title={item.message}>
          <span>{item.path}:{item.range.start.line + 1}:{item.range.start.character + 1}</span>
          <code>{item.severity === 1 ? "错误" : item.severity === 2 ? "警告" : "提示"} · {item.message}{item.code !== undefined ? ` (${item.source || ""}${item.code})` : ""}</code>
        </button>)}
      </div>
      {!matches.length && <small role="status">{problems.length ? "没有匹配的问题" : "尚无当前诊断；不代表工程没有错误。"}</small>}
      {notice && notice.problem === matches[active] && <small role={notice.error ? "alert" : "status"}>{notice.text}</small>}
      <small>仅已打开的 TypeScript / JavaScript 文件 · 异步提示，含未保存草稿；不是构建结果 · ↑↓ 选择，Enter 定位{quote ? "，Alt+Enter 引用问题" : ""}</small>
    </div>}
  </details>;
}
