import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CopyText } from "./ConversationCopy";
import { diffRows, parseDiff, type DiffLine } from "./diff-model";
import { findDiffMatches, type DiffMatch, type DiffSearchRequest } from "./diff-search";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";
import { scrollConversationRange } from "./conversation-scroll";
import type { CodeDiffProps, DiffReview } from "./CodeDiff";

const ROW_HEIGHT = 22;
function sign(line?: DiffLine) { return line?.kind === "add" ? "+" : line?.kind === "delete" ? "−" : ""; }

export const CodeDiffView = memo(function CodeDiffView({ diff, reveal, feedback, onFeedbackEditingChange, initialReview, onReviewChange, copyLabel = "复制文件差异", revealLine, hunkContext, openNewLine }: CodeDiffProps) {
  const parsed = useMemo(() => parseDiff(diff, hunkContext), [diff, hunkContext]);
  const [split, setSplit] = useState(false);
  const [top, setTop] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null), pendingScroll = useRef(false);
  const pendingReveal = useRef<DiffSearchRequest>(undefined), ime = useImeKeyboardGuard();
  const [review, setReview] = useState<DiffReview | undefined>(initialReview);
  const focusReview = useRef(!initialReview);
  const [reviewError, setReviewError] = useState("");
  const editing = useRef(!!initialReview), editingChange = useRef(onFeedbackEditingChange);
  editingChange.current = onFeedbackEditingChange;
  function saveReview(value: DiffReview | undefined) { onReviewChange?.(value); setReview(value); }
  function setEditing(value: boolean) { if (editing.current !== value) { editing.current = value; editingChange.current?.(value); } }
  useLayoutEffect(() => () => { if (editing.current) editingChange.current?.(false); }, []);
  function selectLine(line: DiffLine, side: "old" | "new", extend: boolean) {
    const number = side === "old" ? line.oldLine : line.newLine;
    if (number === undefined) return;
    const anchor = extend && review?.side === side && review.diff === diff ? review.anchor : number;
    const lines = parsed.lines.flatMap(item => {
      const position = side === "old" ? item.oldLine : item.newLine;
      return position !== undefined && position >= Math.min(anchor, number) && position <= Math.max(anchor, number)
        ? [{ number: position, text: item.text }] : [];
    });
    focusReview.current = true;
    saveReview({ side, lines, diff, anchor, end: number, comment: review?.comment || "" }); setEditing(true); setReviewError("");
  }
  function extendReview(step: number) {
    if (!review || review.diff !== diff) return;
    const numberOf = (line: DiffLine) => review.side === "old" ? line.oldLine : line.newLine;
    const current = parsed.lines.findIndex(line => numberOf(line) === review.end);
    if (current < 0) return;
    for (let i = current + step; i >= 0 && i < parsed.lines.length; i += step) {
      const line = parsed.lines[i]!;
      if (numberOf(line) === undefined) continue;
      selectLine(line, review.side, true);
      const row = rows.findIndex(value => value.source === line || value.left === line || value.right === line);
      if (row >= 0 && box.current && box.current.clientHeight) {
        const top = row * ROW_HEIGHT, viewport = box.current;
        if (top < viewport.scrollTop || top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight) {
          viewport.scrollTop = Math.max(0, top - viewport.clientHeight / 2);
          setTop(viewport.scrollTop);
        }
      }
      return;
    }
  }
  function lineNumber(line: DiffLine | undefined, side: "old" | "new") {
    const number = side === "old" ? line?.oldLine : line?.newLine;
    if (!feedback || parsed.unsupported || number === undefined || !line) return number;
    const selected = review?.diff === diff && review.side === side && number >= Math.min(review.anchor, review.end) && number <= Math.max(review.anchor, review.end);
    return <button type="button" className="kb-diff-line-select" aria-label={`选择修改${side === "old" ? "前" : "后"}第 ${number} 行`}
      aria-pressed={!!selected} title="点击选行 · Shift+点击扩选 · 只加入草稿"
      onClick={event => selectLine(line, side, event.shiftKey)}>{number}</button>;
  }
  function closeReview() { saveReview(undefined); setEditing(false); setReviewError(""); box.current?.focus({ preventScroll: true }); }
  function addReview() {
    if (!review || !feedback) return;
    const error = feedback({ side: review.side, lines: review.lines, comment: review.comment });
    if (error) setReviewError(error); else { saveReview(undefined); setEditing(false); setReviewError(""); }
  }
  const [search, setSearch] = useState({ mode: "closed" as "closed" | "local" | "history", query: "", index: 0, revision: 0 });
  const result = useMemo(() => findDiffMatches(parsed.lines, search.mode === "closed" ? "" : search.query), [parsed, search.mode, search.query]);
  const selected = result.matches[Math.min(search.index, result.matches.length - 1)];
  const matchesByLine = useMemo(() => {
    const values = new Map<DiffLine, DiffMatch[]>();
    for (const match of result.matches) { const line = values.get(match.line) || []; line.push(match); values.set(match.line, line); }
    return values;
  }, [result]);
  const rows = useMemo(() => diffRows(parsed.lines, split), [parsed, split]);
  useLayoutEffect(() => {
    if (revealLine === undefined || !Number.isSafeInteger(revealLine) || revealLine < 0) return;
    const line = parsed.lines[revealLine];
    if (!line) return;
    const row = rows.findIndex(value => value.source === line || value.left === line || value.right === line);
    if (row < 0) return;
    const offset = Math.max(0, row - 3) * ROW_HEIGHT;
    if (box.current) box.current.scrollTop = offset;
    setTop(offset);
  }, [parsed, rows, revealLine]);
  const hunks = useMemo(() => rows.flatMap((row, index) => row.kind === "hunk" ? [index] : []), [rows]);
  const length = useMemo(() => parsed.lines.reduce((longest, line) => Math.max(longest, Math.min(10_000, line.text.length)), 20), [parsed]);
  const start = Math.min(Math.max(0, rows.length - 1), Math.max(0, Math.floor(top / ROW_HEIGHT) - 8));
  const end = Math.min(rows.length, start + 36);
  const currentHunk = Math.max(0, hunks.filter(index => index * ROW_HEIGHT <= top + ROW_HEIGHT).length - 1);
  const canLocate = !!openNewLine && !parsed.unsupported && parsed.numbered;
  const hunkLine = useMemo(() => {
    if (!canLocate) return;
    let context: number | undefined;
    for (let i = hunks[currentHunk] ?? 0; i < (hunks[currentHunk + 1] ?? rows.length); i++) {
      const line = rows[i]!.right;
      if (line?.newLine === undefined) continue;
      if (line.kind === "add") return line.newLine;
      context ??= line.newLine;
    }
    return context;
  }, [rows, hunks, currentHunk, canLocate]);
  const locationLine = review?.diff === diff && review.side === "new" ? review.end : selected?.line.newLine ?? hunkLine;
  function openCode(line?: DiffLine) { if (canLocate && line?.newLine !== undefined) openNewLine!(line.newLine); }
  function jump(step: number) {
    const index = hunks[Math.max(0, Math.min(hunks.length - 1, currentHunk + step))];
    if (index === undefined) return;
    const offset = index * ROW_HEIGHT;
    if (box.current) { box.current.scrollTop = offset; box.current.focus({ preventScroll: true }); }
    setTop(offset);
  }
  useLayoutEffect(() => {
    if (!reveal || reveal.signal?.aborted) return;
    pendingReveal.current = reveal;
    setSearch(old => ({ mode: "history", query: reveal.query, index: 0, revision: old.revision + 1 }));
    const abort = () => {
      pendingReveal.current = undefined; pendingScroll.current = false;
      setSearch(old => old.mode === "history" ? { ...old, mode: "closed" } : old);
    };
    reveal.signal?.addEventListener("abort", abort, { once: true });
    return () => reveal.signal?.removeEventListener("abort", abort);
  }, [reveal]);
  useLayoutEffect(() => { if (search.mode === "local") input.current?.focus({ preventScroll: true }); }, [search.mode]);
  useLayoutEffect(() => {
    if (!selected) return;
    const row = rows.findIndex(value => value.source === selected.line || value.left === selected.line || value.right === selected.line);
    if (row < 0) return;
    pendingScroll.current = true;
    const offset = Math.max(0, row - 3) * ROW_HEIGHT;
    if (box.current) box.current.scrollTop = offset;
    setTop(box.current?.scrollTop ?? offset);
  }, [selected, rows, search.revision]);
  useLayoutEffect(() => {
    if (!pendingScroll.current || !selected || !box.current) return;
    const mark = box.current.querySelector<HTMLElement>(`[data-diff-match="${selected.index}"]`);
    if (!mark) return;
    const range = document.createRange(); range.selectNodeContents(mark);
    scrollConversationRange(box.current, range); pendingScroll.current = false;
    const request = pendingReveal.current;
    if (request && search.mode === "history" && search.query === request.query) {
      pendingReveal.current = undefined;
      if (!request.signal?.aborted) request.complete();
    }
  });
  function view(value: boolean) { setSplit(value); if (!selected) { setTop(0); if (box.current) box.current.scrollTop = 0; } }
  function showSearch() { setSearch(old => ({ ...old, mode: "local" })); input.current?.focus({ preventScroll: true }); }
  function closeSearch() { setSearch(old => ({ ...old, mode: "closed" })); pendingReveal.current = undefined; box.current?.focus({ preventScroll: true }); }
  useConversationLayerDismiss(root, search.mode === "local" || !!feedback && !!review, () => {
    if (ime.isComposing()) return true;
    if (feedback && review && document.activeElement?.closest(".kb-diff-feedback")) closeReview();
    else if (search.mode === "local") closeSearch();
    else closeReview();
    return true;
  });
  function nextMatch(delta: number) {
    if (result.matches.length) setSearch(old => ({ ...old, index: ((selected?.index || 0) + delta + result.matches.length) % result.matches.length, revision: old.revision + 1 }));
  }
  function text(line?: DiffLine) {
    if (!line) return " ";
    const matches = matchesByLine.get(line);
    if (!matches?.length) return line.text || " ";
    const pieces: ReactNode[] = []; let offset = 0;
    for (const match of matches) {
      pieces.push(line.text.slice(offset, match.start), <mark key={match.index} data-diff-match={match.index} data-current={match === selected}>{line.text.slice(match.start, match.end)}</mark>);
      offset = match.end;
    }
    pieces.push(line.text.slice(offset)); return pieces;
  }
  return <section ref={root} {...ime.bind} className="kb-code-diff" aria-label="代码差异" onKeyDown={event => {
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    const command = event.ctrlKey !== event.metaKey;
    if (command && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) showSearch();
    } else if (search.mode === "local" && !event.altKey && ((command && event.key.toLowerCase() === "g") || (!event.ctrlKey && !event.metaKey && event.key === "F3")
      || (!event.ctrlKey && !event.metaKey && event.key === "Enter" && event.target === input.current))) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) nextMatch(event.shiftKey ? -1 : 1);
    } else if (search.mode === "local" && event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      event.preventDefault(); event.stopPropagation(); closeSearch();
    }
  }}>
    <div className="kb-diff-toolbar"><div role="group" aria-label="差异视图"><button type="button" aria-pressed={!split} onClick={() => view(false)}>统一</button>
      <button type="button" aria-pressed={split} onClick={() => view(true)}>并排</button></div>
      <span className="kb-diff-count"><span data-diff="add">+{parsed.additions}</span><span data-diff="delete">−{parsed.deletions}</span></span>
      <div className="kb-diff-nav"><button type="button" aria-label="上一处改动" title="Alt+↑" disabled={!hunks.length || currentHunk === 0} onClick={() => jump(-1)}>↑</button>
        <span>{hunks.length ? currentHunk + 1 + "/" + hunks.length : "片段"}</span>
        <button type="button" aria-label="下一处改动" title="Alt+↓" disabled={!hunks.length || currentHunk === hunks.length - 1} onClick={() => jump(1)}>↓</button></div>
      {canLocate && locationLine !== undefined && <button type="button" title="定位选中的新行或当前改动 · F12 · 双击修改后代码可定位该行；外部修改后行号可能偏移"
        onClick={() => openNewLine!(locationLine)}>定位代码</button>}
      <button type="button" title="搜索当前补丁 · ⌘/Ctrl+F" onClick={showSearch}>搜索差异</button><CopyText text={diff} label={copyLabel} /></div>
    {search.mode === "local" && <div className="kb-diff-search" role="search" aria-label="差异内搜索">
      <input ref={input} aria-label="搜索当前差异" placeholder="搜索已加载补丁" maxLength={200} value={search.query}
        onChange={event => setSearch(old => ({ ...old, query: event.target.value, index: 0 }))} />
      <small role="status" aria-label="差异搜索匹配数">{!search.query.trim() ? "不区分大小写" : selected ? `${selected.index + 1} / ${result.matches.length}${result.hasMore ? "+" : ""} 处` : "无匹配"}</small>
      <button type="button" aria-label="上一处差异匹配" title="Shift+Enter" disabled={!selected} onClick={() => nextMatch(-1)}>↑</button>
      <button type="button" aria-label="下一处差异匹配" title="Enter" disabled={!selected} onClick={() => nextMatch(1)}>↓</button>
      <button type="button" aria-label="关闭差异搜索" title="Esc" onClick={closeSearch}>×</button>
      {result.hasMore && <small>仅定位前1000处，请细化关键词</small>}
    </div>}
    {parsed.unsupported ? <small className="kb-diff-note">合并冲突补丁按原文显示，不推断行号。</small>
      : !parsed.numbered && !!diff && <small className="kb-diff-note">原始片段未提供行号；不代表完整文件。</small>}
    <div ref={box} className="kb-diff-viewport" tabIndex={0} aria-label="差异代码，Alt加方向键跳转改动" onScroll={e => {
      const value = e.currentTarget.scrollTop; setTop(old => Math.floor(old / ROW_HEIGHT) === Math.floor(value / ROW_HEIGHT) ? old : value);
    }} onKeyDown={e => {
      if (e.defaultPrevented || ime.isComposingKey(e)) return;
      if (canLocate && locationLine !== undefined && e.key === "F12" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault(); e.stopPropagation(); if (!e.repeat) openNewLine!(locationLine);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && ["ArrowUp", "ArrowDown"].includes(e.key)) {
        e.preventDefault(); e.stopPropagation(); jump(e.key === "ArrowDown" ? 1 : -1);
      }
    }}>
      <table className={split ? "kb-diff-split" : "kb-diff-unified"} aria-label={split ? "并排代码差异" : "统一代码差异"}
        aria-rowcount={rows.length + 1} style={{ width: Math.max(split ? 660 : 440, (length * 7 + 70) * (split ? 2 : 1)) }}>
        <colgroup>{split ? <><col style={{ width: 42 }} /><col style={{ width: 18 }} /><col /><col style={{ width: 42 }} /><col style={{ width: 18 }} /><col /></>
          : <><col style={{ width: 42 }} /><col style={{ width: 42 }} /><col style={{ width: 18 }} /><col /></>}</colgroup>
        <thead><tr>{split ? <><th colSpan={3}>修改前</th><th colSpan={3}>修改后</th></> : <><th>旧</th><th>新</th><th aria-label="类型" /><th>代码</th></>}</tr></thead>
        <tbody>
          {start > 0 && <tr aria-hidden="true"><td colSpan={split ? 6 : 4} style={{ height: start * ROW_HEIGHT }} /></tr>}
          {rows.slice(start, end).map((row, offset) => <tr className="kb-diff-row" key={start + offset} aria-rowindex={start + offset + 2} data-kind={row.kind}>
            {row.text !== undefined ? <td className="kb-diff-meta" colSpan={split ? 6 : 4}>{text(row.source)}</td>
              : split ? <><td className="kb-diff-number" data-kind={row.left?.kind}>{lineNumber(row.left, "old")}</td><td className="kb-diff-sign" data-kind={row.left?.kind}>{sign(row.left)}</td><td className="kb-diff-code" data-kind={row.left?.kind}><code>{text(row.left)}</code></td>
                <td className="kb-diff-number" data-kind={row.right?.kind}>{lineNumber(row.right, "new")}</td><td className="kb-diff-sign" data-kind={row.right?.kind}>{sign(row.right)}</td><td className="kb-diff-code" data-kind={row.right?.kind} onDoubleClick={() => openCode(row.right)}><code>{text(row.right)}</code></td></>
              : <><td className="kb-diff-number">{lineNumber(row.left, "old")}</td><td className="kb-diff-number">{lineNumber(row.right, "new")}</td><td className="kb-diff-sign">{sign(row.left)}</td><td className="kb-diff-code" onDoubleClick={() => openCode(row.right)}><code>{text(row.left)}</code></td></>}
          </tr>)}
          {end < rows.length && <tr aria-hidden="true"><td colSpan={split ? 6 : 4} style={{ height: (rows.length - end) * ROW_HEIGHT }} /></tr>}
        </tbody>
      </table>
    </div>
    {feedback && review && <div className="kb-diff-feedback" role="group" aria-label="差异反馈" onKeyDown={event => {
      if (ime.isComposingKey(event)) { event.stopPropagation(); return; }
      if (event.target instanceof HTMLTextAreaElement && event.altKey && event.shiftKey && !event.metaKey && !event.ctrlKey && ["ArrowUp", "ArrowDown"].includes(event.key)) {
        event.preventDefault(); event.stopPropagation(); extendReview(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Escape" && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        event.preventDefault(); event.stopPropagation(); closeReview();
      } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault(); event.stopPropagation(); if (!event.repeat) addReview();
      }
    }}>
      <small>{review.side === "old" ? "修改前" : "修改后"} · 第 {Math.min(review.anchor, review.end)}–{Math.max(review.anchor, review.end)} 行 · 引用 {review.lines.length} 行
        {review.diff !== diff ? " · 补丁已更新，保留选中时快照；重新点行号可更新引用" : " · Shift+点击或 Alt+Shift+↑/↓ 扩选"}</small>
      <textarea aria-label="差异修改意见" autoFocus={focusReview.current} rows={2} maxLength={4000} value={review.comment} placeholder="补充修改意见（可选）…"
        onChange={event => { saveReview({ ...review, comment: event.target.value }); setReviewError(""); }} />
      <div><button type="button" onClick={addReview}>加入对话草稿</button><button type="button" data-kb-diff-feedback-close onClick={closeReview}>取消反馈</button><small>⌘/Ctrl+Enter 加入 · 不自动发送或改文件</small></div>
      {onReviewChange && <small>意见暂存于当前页面内存；刷新或关闭标签前请加入对话草稿，浏览器会尝试提示。</small>}
      {reviewError && <small role="alert" className="kb-inline-error">{reviewError}</small>}
    </div>}
    {!diff && <small className="kb-diff-note">无可展示的文本差异。</small>}
  </section>;
});
