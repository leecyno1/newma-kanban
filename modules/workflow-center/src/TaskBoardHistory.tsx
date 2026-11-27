import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { LocalSessionError, type BoardHistoryResult, type createLocalSessionClient } from "./local-session-client";
import { TOOL_NAMES } from "./task-board-model";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import type { HistoryLocation } from "./task-conversation-route";

const empty = (): BoardHistoryResult => ({ matches: [], scannedRuns: 0, totalRuns: 0, unavailableRuns: 0, hasMore: false });

/** Read-only discovery. Opening a result uses the board's existing local/newma navigation. */
export function TaskBoardHistory({ client, open, close }: {
  client: ReturnType<typeof createLocalSessionClient>; open: (taskId: string, location: HistoryLocation) => void; close: () => void;
}) {
  const [query, setQuery] = useState(""), [composing, setComposing] = useState(false);
  const [organized, setOrganized] = useState(false), [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false), [error, setError] = useState(""), [revision, setRevision] = useState(0);
  const scope = client.draftScope?.(), needle = composing ? "" : query.trim();
  const ime = useImeKeyboardGuard(scope);
  const identity = JSON.stringify([scope, needle, organized]);
  const [search, setSearch] = useState<{ owner: typeof client; identity: string; result: BoardHistoryResult }>();
  const input = useRef<HTMLInputElement>(null), surface = useRef<HTMLElement>(null), active = useRef<AbortController | null>(null);
  const origin = useRef<HTMLElement | null>(null);
  const checkpoint = useRef<{ owner: typeof client; identity: string; cursor?: string; result: BoardHistoryResult; seen: string[] } | undefined>(undefined);
  const resume = useRef(false);
  const current = search?.owner === client && search.identity === identity ? search.result : undefined;
  const matches = current?.matches || [];
  const pageSize = 20, currentPage = Math.min(page, Math.max(0, Math.ceil(matches.length / pageSize) - 1));

  useLayoutEffect(() => { origin.current = document.activeElement as HTMLElement; input.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => { setPage(0); }, [identity, client]);
  useEffect(() => {
    const controller = new AbortController(); active.current = controller;
    const saved = resume.current && checkpoint.current?.owner === client && checkpoint.current.identity === identity ? checkpoint.current : undefined;
    resume.current = false;
    if (!saved) checkpoint.current = undefined;
    setError(""); setLoading(!!needle);
    if (!needle) return () => controller.abort();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      void (async () => {
        let result = saved?.result || empty(), cursor = saved?.cursor;
        const seen = new Set(saved?.seen);
        try {
          do {
            checkpoint.current = { owner: client, identity, cursor, result, seen: [...seen] };
            deadline = setTimeout(() => {
              if (controller.signal.aborted) return;
              controller.abort(); setLoading(false); setError("搜索超时，已保留结果；可继续搜索");
            }, 10000);
            const nextPage = await client.searchBoardHistory(needle, organized, controller.signal, cursor);
            clearTimeout(deadline);
            if (controller.signal.aborted || client.draftScope?.() !== scope) return;
            const found = [...result.matches, ...nextPage.matches];
            result = { matches: found.slice(0, 100), scannedRuns: result.scannedRuns + nextPage.scannedRuns,
              totalRuns: nextPage.totalRuns, unavailableRuns: result.unavailableRuns + nextPage.unavailableRuns,
              limitedChildRuns: (result.limitedChildRuns || 0) + (nextPage.limitedChildRuns || 0),
              hasMore: nextPage.hasMore || found.length > 100 || found.length >= 100 && !!nextPage.nextCursor };
            setSearch({ owner: client, identity, result });
            cursor = result.hasMore ? undefined : nextPage.nextCursor || undefined;
            if (cursor && seen.has(cursor)) throw new Error("重复的搜索位置");
            if (cursor) seen.add(cursor);
          } while (cursor);
          checkpoint.current = undefined;
        } catch (reason) {
          if (!controller.signal.aborted && client.draftScope?.() === scope) {
            if (reason instanceof LocalSessionError && reason.status === 422) {
              checkpoint.current = undefined; setError("搜索位置已变化，请重新搜索");
            } else setError("搜索中断，已保留结果；可继续搜索");
          }
        } finally { clearTimeout(deadline); if (!controller.signal.aborted) setLoading(false); }
      })();
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(deadline); };
  }, [client, identity, needle, organized, scope, revision]);

  function restart(continuing = false) { resume.current = continuing; setRevision(value => value + 1); }
  function dismiss() { if (origin.current?.isConnected) origin.current.focus({ preventScroll: true }); close(); }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || ime.isComposingKey(event) || !isPlainKey(event)) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) dismiss(); }
    else if (event.key === "ArrowDown" && event.target === input.current && matches.length) {
      event.preventDefault(); surface.current?.querySelector<HTMLButtonElement>(".kb-history-result")?.focus({ preventScroll: true });
    }
  }
  return <section {...ime.bind} ref={surface} className="kb-board-history" aria-label="跨任务对话搜索" onKeyDown={keyDown}>
    <div className="kb-board-history-tools"><Search size={14} />
      <input ref={input} aria-label="搜索全部已保存对话" value={query} maxLength={200} autoComplete="off"
        placeholder="查找以前聊过的内容…"
        onCompositionStart={() => setComposing(true)} onCompositionEnd={event => { setQuery(event.currentTarget.value); setComposing(false); }}
        onChange={event => setQuery(event.target.value)} />
      <button type="button" aria-pressed={organized} onClick={() => setOrganized(value => !value)}>含归档／回收站</button>
      {loading ? <button type="button" onClick={() => { active.current?.abort(); setLoading(false); setError("已暂停搜索"); }}>停止搜索</button>
        : checkpoint.current && error ? <button type="button" onClick={() => restart(true)}>继续搜索</button>
        : needle ? <button type="button" onClick={() => restart()}>重新搜索</button> : null}
      <button type="button" aria-label="关闭跨任务搜索" onClick={dismiss}><X size={14} /></button>
    </div>
    <div className="kb-board-history-status" role="status">
      {needle ? current ? `${matches.length} 条结果 · ${new Set(matches.map(match => match.task.id)).size} 个任务 · 已搜索 ${current.scannedRuns} / ${current.totalRuns} 轮`
        : loading ? "正在搜索已保存对话…" : "等待搜索" : "仅搜索看板已保存的需求、回复和工具记录；不扫描接入前的原生会话。"}
      {loading && current && " · 搜索中…"}{error && ` · ${error}`}
      {!!current?.unavailableRuns && ` · ${current.unavailableRuns} 轮工具记录暂不可读`}
      {!!current?.limitedChildRuns && ` · ${current.limitedChildRuns} 轮子任务记录不完整`}
      {current?.hasMore && " · 已达100项，请细化搜索词"}
      {!loading && current && !matches.length && !error && " · 未找到匹配内容"}
    </div>
    {!!matches.length && <div className="kb-history-results">
      <ol aria-label="跨任务搜索结果" start={currentPage * pageSize + 1}>{matches.slice(currentPage * pageSize, (currentPage + 1) * pageSize).map(match =>
        <li key={JSON.stringify([match.task.id, match.runId, match.anchor])}><button type="button" className="kb-history-result"
          aria-label={`打开任务：${match.task.title}`} onClick={() => { if (client.draftScope?.() === scope) open(match.task.id, { runId: match.runId, anchor: match.anchor }); }}>
          <strong>{match.task.title}</strong>
          <small>{match.task.project || "未分组"} · {TOOL_NAMES[match.task.tool] || match.task.tool} · {match.task.disposition === "archive" ? "已归档 · " : match.task.disposition === "trash" ? "回收站 · " : ""}{match.label} · {new Date(match.startedAt).toLocaleString()}</small>
          <span>{match.snippet.slice(0, match.matchStart)}<mark>{match.snippet.slice(match.matchStart, match.matchEnd)}</mark>{match.snippet.slice(match.matchEnd)}</span>
        </button></li>)}</ol>
      {matches.length > pageSize && <div className="kb-history-result-pages">
        <button type="button" aria-label="上一页跨任务结果" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</button>
        <small>{currentPage * pageSize + 1}–{Math.min((currentPage + 1) * pageSize, matches.length)} / {matches.length}</small>
        <button type="button" aria-label="下一页跨任务结果" disabled={(currentPage + 1) * pageSize >= matches.length} onClick={() => setPage(currentPage + 1)}>下一页</button>
      </div>}
    </div>}
  </section>;
}
