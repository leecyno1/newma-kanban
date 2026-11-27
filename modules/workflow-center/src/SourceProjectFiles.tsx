import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { ProjectFileSearch } from "./ProjectFileSearch";
import { useFileReference } from "./FileReferences";

const ProjectContentSearch = lazy(() => import("./ProjectContentSearch").then(module => ({ default: module.ProjectContentSearch })));

/** Browse the original session's configured project without taking over its editor. */
export function SourceProjectFiles({ taskId, client, active = true, shortcut = "⌘/Ctrl+P" }: { taskId: string; client: ReturnType<typeof createLocalSessionClient>; active?: boolean; shortcut?: string }) {
  const details = useRef<HTMLDetailsElement>(null), previousFocus = useRef<HTMLElement | null>(null);
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [focus, setFocus] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [content, setContent] = useState(false), [contentMounted, setContentMounted] = useState(false);
  const canSearch = typeof client.searchSourceProjectContent === "function";
  const [scope, setScope] = useState<{ client: typeof client; taskId: string; targetId: string; targetLabel: string }>();
  const openFile = useFileReference();
  const load = useCallback(async (q: string, signal: AbortSignal) => {
    const result = await client.sourceProjectFiles(taskId, q, signal);
    if (!signal.aborted) setScope({ client, taskId, targetId: result.targetId, targetLabel: result.targetLabel });
    return result;
  }, [client, taskId]);
  const search = useCallback(async (q: string, caseSensitive: boolean, signal: AbortSignal) => {
    const result = await client.searchSourceProjectContent(taskId, q, caseSensitive, signal);
    if (!signal.aborted) setScope({ client, taskId, targetId: result.targetId, targetLabel: result.targetLabel });
    return result;
  }, [client, taskId]);
  const current = scope?.client === client && scope.taskId === taskId ? scope : undefined;
  useEffect(() => {
    const node = details.current!;
    if (!active) { node.open = false; setOpen(false); setFocus(0); return; }
    const show = (content: boolean) => {
      if (!node.contains(document.activeElement)) previousFocus.current = document.activeElement as HTMLElement | null;
      setContent(content); if (content) setContentMounted(true);
      node.open = true; setOpen(true); setFocus(value => value + 1);
    };
    const files = () => show(false), contentSearch = () => show(true);
    node.addEventListener("kb:project-files", files);
    if (canSearch) node.addEventListener("kb:project-search", contentSearch);
    return () => { node.removeEventListener("kb:project-files", files); node.removeEventListener("kb:project-search", contentSearch); };
  }, [active, canSearch]);
  function dismiss() {
    const prior = previousFocus.current;
    (prior?.isConnected && !prior.closest("details:not([open])") ? prior : details.current?.querySelector("summary"))?.focus({ preventScroll: true });
  }
  return <details ref={details} className="kb-project-editor" data-kb-source-files data-kb-source-search={canSearch ? "" : undefined} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary title={"快速打开文件 · " + shortcut}>工程文件 · 只读{current ? ` · ${current.targetLabel}` : ""}</summary>
    {open && active && <div className="kb-workspace-body">
      <div className="kb-content-search-controls"><small>来源工程 · 当前磁盘内容</small>
        {canSearch && <><button type="button" aria-pressed={!content} onClick={() => details.current?.dispatchEvent(new Event("kb:project-files"))}>按文件名</button>
          <button type="button" aria-pressed={content} title="搜索原工程内容 · ⌘⇧F" onClick={() => details.current?.dispatchEvent(new Event("kb:project-search"))}>搜索内容</button></>}
        {!content && <button type="button" onClick={() => setRefresh(value => value + 1)}>刷新文件列表</button>}</div>
      {!content &&
      <ProjectFileSearch load={load} refresh={refresh} focusRequest={focus} query={query} setQuery={setQuery}
      choose={(path, location) => {
        if (current) openFile?.(encodeURIComponent(path) + (location ? `:${location.line}:${location.column}` : ""), undefined, current.targetId);
      }} dismiss={dismiss} />}</div>}
    {contentMounted && <div className="kb-workspace-body" hidden={!open || !active || !content}>
      <Suspense fallback={<small role="status">加载工程搜索…</small>}><ProjectContentSearch taskId={taskId} targetId="source" client={client}
        load={search} active={open && active && content} focusRequest={focus} close={dismiss}
        choose={match => { if (current) openFile?.(encodeURIComponent(match.path) + `:${match.line}:${match.column}`, undefined, current.targetId); }} />
      </Suspense></div>}
  </details>;
}
