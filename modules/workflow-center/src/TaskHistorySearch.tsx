import { useEffect, useRef, useState, type RefObject } from "react";
import { Search, X, ChevronUp, ChevronDown, RefreshCw } from "lucide-react";
import { LocalSessionError, type BoardTask, type TaskHistoryResult, type createLocalSessionClient } from "./local-session-client";
import { useTaskHistoryLocation } from "./use-task-history-location";
import type { EnsureHistoryRun } from "./task-run-history";

export function TaskHistorySearch({ task, client, inputRef, messagesRef, close, navigate, ensureRun, queryState, initialTarget, onInitialTargetConsumed }: {
  task: BoardTask; client: ReturnType<typeof createLocalSessionClient>;
  inputRef: RefObject<HTMLInputElement | null>; messagesRef: RefObject<HTMLDivElement | null>;
  close: () => void; navigate: () => void;
  ensureRun?: EnsureHistoryRun;
  queryState?: { value: string; change: (value: string) => void };
  initialTarget?: { runId: string; anchor: string }; onInitialTargetConsumed?: () => void;
}) {
  const [localQuery, setLocalQuery] = useState("");
  const query = queryState?.value ?? localQuery;
  const [composing, setComposing] = useState(false);
  const [resultsOpen, setResultsOpen] = useState(false);
  const [resultPage, setResultPage] = useState(0);
  const scope = client.draftScope?.();
  const [search, setSearch] = useState<{ client: typeof client; scope?: string; taskId: string; revision: number; query: string; result: TaskHistoryResult; index: number }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [restoreMissing, setRestoreMissing] = useState(false);
  const pendingTarget = useRef(initialTarget);
  useEffect(() => { if (initialTarget) onInitialTargetConsumed?.(); }, []);
  const [refresh, setRefresh] = useState(0);
  const checkpoint = useRef<{ client: typeof client; scope?: string; taskId: string; revision: number; query: string; cursor: string; result: TaskHistoryResult; seen: string[] } | undefined>(undefined);
  const resumeRequested = useRef(false);
  const needle = composing ? "" : query.trim();
  const current = search?.client === client && search.scope === scope && search.taskId === task.id && search.revision === task.revision && search.query === needle ? search : undefined;
  const matches = current?.result.matches || [];
  const hit = current && !pendingTarget.current ? matches[current.index] : undefined;
  const pageSize = 20;
  const page = Math.min(resultPage, Math.max(0, Math.ceil(matches.length / pageSize) - 1));
  function changeQuery(value: string) {
    pendingTarget.current = undefined; setRestoreMissing(false);
    checkpoint.current = undefined; resumeRequested.current = false;
    if (queryState) queryState.change(value); else setLocalQuery(value);
  }
  useEffect(() => { setResultPage(0); }, [needle, task.id, scope, client]);
  useEffect(() => {
    const controller = new AbortController();
    const saved = resumeRequested.current && checkpoint.current?.client === client && checkpoint.current.scope === scope && checkpoint.current.taskId === task.id
      && checkpoint.current.revision === task.revision && checkpoint.current.query === needle ? checkpoint.current : undefined;
    resumeRequested.current = false;
    if (!saved) checkpoint.current = undefined;
    setError(""); setLoading(!!needle);
    if (!needle) return;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      void (async () => {
        let cursor: string | undefined = saved?.cursor;
        let result: TaskHistoryResult = saved?.result || { matches: [], hasMore: false, scannedRuns: 0, totalRuns: 0, unavailableRuns: 0 };
        const seen = new Set(saved?.seen);
        try {
          do {
            deadline = setTimeout(() => {
              controller.abort(); setLoading(false); setError(result.scannedRuns ? "搜索超时，已保留部分结果；可继续或重新搜索" : "历史搜索超时，请重新搜索");
            }, 10000);
            const page = await client.searchTaskHistory(task.id, needle, controller.signal, cursor);
            clearTimeout(deadline);
            if (controller.signal.aborted) return;
            const found = [...result.matches, ...page.matches];
            result = { matches: found.slice(0, 100), hasMore: page.hasMore || found.length > 100 || (found.length >= 100 && !!page.nextCursor),
              scannedRuns: result.scannedRuns + page.scannedRuns, totalRuns: result.scannedRuns ? result.totalRuns : page.totalRuns,
              unavailableRuns: result.unavailableRuns + page.unavailableRuns, limitedChildRuns: (result.limitedChildRuns || 0) + (page.limitedChildRuns || 0) };
            const snapshot = result;
            const desired = pendingTarget.current;
            const restored = desired ? snapshot.matches.findIndex(value => value.runId === desired.runId && value.anchor === desired.anchor) : -1;
            if (restored >= 0) { pendingTarget.current = undefined; setRestoreMissing(false); }
            setSearch(previous => {
              const old = previous?.client === client && previous.scope === scope && previous.taskId === task.id && previous.revision === task.revision && previous.query === needle ? previous.result.matches[previous.index] : undefined;
              const index = restored >= 0 ? restored : old ? snapshot.matches.findIndex(value => value.runId === old.runId && value.anchor === old.anchor) : 0;
              return { client, scope, taskId: task.id, revision: task.revision, query: needle, result: snapshot, index: Math.max(0, index) };
            });
            const next = !result.hasMore ? page.nextCursor || undefined : undefined;
            if (!next && pendingTarget.current) { pendingTarget.current = undefined; setRestoreMissing(true); }
            if (next && seen.has(next)) { checkpoint.current = undefined; throw new Error("重复的历史位置"); }
            if (next) seen.add(next);
            checkpoint.current = next ? { client, scope, taskId: task.id, revision: task.revision, query: needle, cursor: next, result, seen: [...seen] } : undefined;
            cursor = next;
          } while (cursor);
        } catch (failure) {
          if (!controller.signal.aborted) {
            if (cursor && failure instanceof LocalSessionError && failure.status === 422) {
              checkpoint.current = undefined; setError("历史位置已变化，请重新搜索");
            } else setError(result.scannedRuns ? checkpoint.current ? "搜索中断，已保留部分结果；可继续或重新搜索" : "搜索中断，已保留部分结果；请重新搜索" : "历史搜索暂不可用，请稍后重试");
          }
        }
        finally { clearTimeout(deadline); if (!controller.signal.aborted) setLoading(false); }
      })();
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); clearTimeout(deadline); };
  }, [client, scope, task.id, task.revision, needle, refresh]);

  const { location, retry } = useTaskHistoryLocation({ hit: hit || undefined, needle, taskId: task.id, messagesRef, ensureRun, navigate });

  function step(delta: number) {
    if (!matches.length) return;
    pendingTarget.current = undefined; setRestoreMissing(false);
    const index = (current!.index + delta + matches.length) % matches.length;
    setSearch(previous => previous && { ...previous, index });
    setResultPage(Math.floor(index / pageSize));
  }
  function select(index: number) {
    pendingTarget.current = undefined; setRestoreMissing(false);
    setSearch(previous => previous && { ...previous, index });
    retry();
    inputRef.current?.focus({ preventScroll: true });
  }
  function snippet(match: TaskHistoryResult["matches"][number]) {
    return <span>{match.snippet.slice(0, match.matchStart)}<mark>{match.snippet.slice(match.matchStart, match.matchEnd)}</mark>{match.snippet.slice(match.matchEnd)}</span>;
  }
  return <div className="kb-history-search">
    <div className="kb-conversation-search"><Search size={14} /><input ref={inputRef} aria-label="搜索当前对话" placeholder="搜索全部已保存的执行历史" maxLength={200} value={query}
      onChange={event => changeQuery(event.target.value)} onCompositionStart={() => setComposing(true)}
      onCompositionEnd={event => { changeQuery(event.currentTarget.value); setComposing(false); }} onKeyDown={event => {
        if (event.key === "Enter" && !composing && !event.nativeEvent.isComposing && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && matches.length) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }} /><small role="status">{error || (pendingTarget.current ? "正在恢复搜索位置…" : matches.length ? `${current!.index + 1} / ${matches.length}${current!.result.hasMore ? "+" : ""} 条记录${loading ? " · 搜索中…" : ""}` : loading ? "搜索中…" : needle ? "未找到" : "需求 / 回复 / 工具 / 问题 / 差异")}</small>
      <button aria-label="上一个匹配" disabled={!matches.length} onClick={() => step(-1)}><ChevronUp size={14} /></button>
      <button aria-label="下一个匹配" disabled={!matches.length} onClick={() => step(1)}><ChevronDown size={14} /></button>
      {!!matches.length && <button aria-label={resultsOpen ? "收起搜索结果" : "展开搜索结果"} aria-expanded={resultsOpen} onClick={() => { setResultsOpen(!resultsOpen); setResultPage(Math.floor(current!.index / pageSize)); }}>结果列表</button>}
      {error && checkpoint.current && <button aria-label="继续搜索" title="从中断位置继续；不会重查已搜索的轮次" disabled={loading} onClick={() => { resumeRequested.current = true; setRefresh(value => value + 1); }}>继续搜索</button>}
      <button aria-label="重新搜索" disabled={!needle || loading} onClick={() => { checkpoint.current = undefined; resumeRequested.current = false; setRefresh(value => value + 1); }}><RefreshCw size={13} /></button>
      <button aria-label="关闭搜索" onClick={close}><X size={14} /></button></div>
    {hit && <button className="kb-history-preview" aria-label="定位搜索结果" onClick={() => retry()}>
      <small>{hit.label} · {new Date(hit.startedAt).toLocaleString()}</small>{snippet(hit)}
    </button>}
    {resultsOpen && !!matches.length && <div className="kb-history-results">
      <ol aria-label="历史搜索结果" start={page * pageSize + 1}>{matches.slice(page * pageSize, (page + 1) * pageSize).map((match, offset) => {
        const index = page * pageSize + offset;
        return <li key={JSON.stringify([match.runId, match.anchor])}><button type="button" className="kb-history-result" aria-label={`定位第 ${index + 1} 条搜索结果`}
          aria-current={current!.index === index ? "true" : undefined} onClick={() => select(index)}>
          <small>{index + 1} · {match.label} · {new Date(match.startedAt).toLocaleString()}</small>{snippet(match)}
        </button></li>;
      })}</ol>
      {matches.length > pageSize && <div className="kb-history-result-pages"><button aria-label="上一页搜索结果" disabled={!page} onClick={() => setResultPage(page - 1)}>上一页</button>
        <small>{page * pageSize + 1}–{Math.min((page + 1) * pageSize, matches.length)} / {matches.length}</small>
        <button aria-label="下一页搜索结果" disabled={(page + 1) * pageSize >= matches.length} onClick={() => setResultPage(page + 1)}>下一页</button></div>}
    </div>}
    {!!(location || restoreMissing || ((loading || error) && current) || current?.result.unavailableRuns || current?.result.limitedChildRuns || current?.result.hasMore) && <small className="kb-history-search-note" role="status">{[
      location, restoreMissing ? "先前的搜索位置已变化，请重新选择。" : "", current?.result.unavailableRuns ? `${current.result.unavailableRuns} 轮工具过程暂不可读，已搜索可用需求与回复` : "",
      current?.result.limitedChildRuns ? `${current.result.limitedChildRuns} 轮子任务回复仅覆盖记录窗口或截断片段，可能不完整` : "",
      (loading || error) && current ? `已搜索 ${current.result.scannedRuns} / ${current.result.totalRuns} 轮` : "",
      current?.result.hasMore ? "已达到或可能超过100项，请细化搜索词" : "",
    ].filter(Boolean).join(" · ")}</small>}
  </div>;
}
