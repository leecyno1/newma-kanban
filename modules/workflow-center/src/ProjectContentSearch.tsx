import { lazy, Suspense, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectTextMatch, ProjectTextResults, createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollWithin } from "./conversation-scroll";
import type { Workspace } from "./project-editor-drafts";
import { mergeProjectContentSearch } from "./project-content-search";

const ProjectReplacePanel = lazy(() => import("./ProjectReplacePanel").then(module => ({ default: module.ProjectReplacePanel })));

export function ProjectContentSearch({ taskId, targetId, client, choose, close, workspace, revision = 0, editable = false, load, active = true, focusRequest = 0, autoFocus = true }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>;
  choose: (match: ProjectTextMatch) => void; close: () => void; workspace?: Workspace; revision?: number; editable?: boolean;
  load?: (query: string, caseSensitive: boolean, signal: AbortSignal) => Promise<ProjectTextResults>;
  active?: boolean; focusRequest?: number; autoFocus?: boolean;
}) {
  const [query, setQuery] = useState(""), [caseSensitive, setCaseSensitive] = useState(false);
  const [includeDrafts, setIncludeDrafts] = useState(true);
  const [replace, setReplace] = useState(false);
  const [reply, setReply] = useState<ProjectTextResults & { request: object }>();
  const [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const request = useMemo(() => ({ client, taskId, targetId, query, caseSensitive, refresh, load }), [client, taskId, targetId, query, caseSensitive, refresh, load]);
  const parameters = useMemo(() => ({ query, caseSensitive, workspace, taskId, targetId, includeDrafts, drafts: includeDrafts
    ? [...(workspace?.files.values() || [])].filter(file => file.disk.targetId === targetId && (file.text !== file.disk.text || file.changedOnDisk))
      .map(file => ({ path: file.disk.path, text: file.text })) : [] }), [query, caseSensitive, includeDrafts, workspace, revision, taskId, targetId]);
  // Defer buffer scans behind input updates; a buffer change never refetches disk.
  const deferred = useDeferredValue(parameters);
  const ready = deferred.query === query && deferred.caseSensitive === caseSensitive && deferred.workspace === workspace
    && deferred.taskId === taskId && deferred.targetId === targetId && deferred.includeDrafts === includeDrafts;
  const result = useMemo(() => query && ready ? mergeProjectContentSearch(reply?.request === request ? reply : undefined, deferred.drafts, query, caseSensitive)
    : undefined, [query, caseSensitive, deferred, ready, reply, request]);
  const draftHits = result?.matches.filter(match => match.source === "draft").length || 0;
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const ime = useImeKeyboardGuard(taskId + ":" + targetId);
  useEffect(() => { if (active && focusRequest) input.current?.focus({ preventScroll: true }); }, [active, focusRequest]);
  function focusResult(button?: HTMLButtonElement) {
    if (!button) return;
    button.focus({ preventScroll: true }); scrollWithin(results.current, button);
  }
  useEffect(() => {
    setReply(undefined); setError(""); setLoading(active && !!query);
    if (!active || !query) return;
    const controller = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      deadline = setTimeout(() => {
        controller.abort(); setLoading(false); setError("搜索请求超时，可刷新重试；不会自动重查。");
      }, 15000);
      void (load ? load(query, caseSensitive, controller.signal) : client.searchProjectContent(taskId, targetId, query, caseSensitive, controller.signal)).then(value => {
        if (!controller.signal.aborted) setReply({ ...value, request });
      }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "工程搜索暂不可用"); })
        .finally(() => { clearTimeout(deadline); if (!controller.signal.aborted) setLoading(false); });
    }, 220);
    return () => { clearTimeout(timer); clearTimeout(deadline); controller.abort(); };
  }, [request, active]);
  return <section {...ime.bind} className="kb-content-search" aria-label="工程全文搜索" onKeyDown={event => {
    if (event.defaultPrevented || ime.isComposingKey(event) || !isPlainKey(event)) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) { if (replace) { setReplace(false); input.current?.focus(); } else close(); } }
  }}>
    <div className="kb-content-search-controls"><input ref={input} autoFocus={active && autoFocus} aria-label="搜索工程内容" placeholder="搜索工程内容（按字面匹配）…" maxLength={200} value={query}
      onChange={event => setQuery(event.target.value)} onKeyDown={event => {
        if (event.defaultPrevented || ime.isComposingKey(event) || !isPlainKey(event)) return;
        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
          const buttons = results.current?.querySelectorAll<HTMLButtonElement>("button");
          const button = event.key === "ArrowDown" ? buttons?.[0] : buttons?.[buttons.length - 1];
          if (button) { event.preventDefault(); event.stopPropagation(); focusResult(button); }
        }
        if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (!event.repeat && query) setRefresh(i => i + 1); }
      }} /><button type="button" aria-pressed={caseSensitive} title="区分大小写" onClick={() => setCaseSensitive(value => !value)}>Aa</button>
      {workspace && <button type="button" aria-label="包含未保存草稿" aria-pressed={includeDrafts} title="当前工程的未保存内容优先；不保存文件或发送给 Agent" onClick={() => setIncludeDrafts(value => !value)}>草稿</button>}
      {workspace && <button type="button" aria-pressed={replace} onClick={() => setReplace(value => !value)}>替换</button>}
      <button type="button" aria-label="刷新工程搜索" disabled={!query || loading} onClick={() => setRefresh(i => i + 1)}>刷新</button></div>
    {replace && workspace && <Suspense fallback={<small role="status">加载替换工具…</small>}><ProjectReplacePanel key={taskId + ":" + targetId}
      taskId={taskId} targetId={targetId} client={client} workspace={workspace} query={query} caseSensitive={caseSensitive} result={result}
      complete={includeDrafts && !loading && !error && reply?.request === request && deferred === parameters && !!result && !result.stopped}
      editable={editable} revision={revision} close={() => { setReplace(false); input.current?.focus(); }} /></Suspense>}
    <small role="status">{loading || deferred !== parameters ? "搜索中…" : error || (result ? `${result.matches.length}${result.stopped ? "+" : ""} 个匹配行${result.stopped === "limit" ? " · 达到100行上限，请细化搜索词" : result.stopped === "timeout" ? " · 搜索超时，仅显示已找到部分" : ""}` : includeDrafts && workspace ? "优先搜索当前工程未保存草稿；其他文件读取磁盘" : "搜索磁盘中未忽略的文本/代码文件（≤2MB），不包含未保存草稿")}{draftHits > 0 && ` · ${draftHits} 行来自未保存草稿`}</small>
    <div className="kb-content-search-results" ref={results} onKeyDown={event => {
      if (event.defaultPrevented || ime.isComposingKey(event)) return;
      if (event.key === "Enter" && (!isPlainKey(event) || event.repeat)) { event.preventDefault(); event.stopPropagation(); return; }
      if (!isPlainKey(event) || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      if (index < 0) return;
      event.preventDefault(); event.stopPropagation();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
      if (next < 0) input.current?.focus({ preventScroll: true });
      else focusResult(buttons[Math.min(buttons.length - 1, next)]);
    }}>{result?.matches.map(match => <button type="button" key={match.path + ":" + match.line} onClick={() => choose(match)} title={`${match.path}:${match.line}:${match.column}`}>
      <span>{match.path}<small>:{match.line}{match.source === "draft" && " · 草稿"}</small></span><code>{match.preview.slice(0, match.matchStart)}<mark>{match.preview.slice(match.matchStart, match.matchEnd)}</mark>{match.preview.slice(match.matchEnd)}</code>
    </button>)}</div>
  </section>;
}
