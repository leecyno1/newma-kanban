import { useEffect, useRef, useState } from "react";
import type { ProjectChangeDiff, ProjectChangeList, ProjectChangeStatus, createLocalSessionClient } from "./local-session-client";
import { CodeDiff } from "./CodeDiff";
import { ProjectIndexAction } from "./ProjectIndexAction";
import { formatDiffFeedback } from "./diff-feedback";
import { ProjectHistory } from "./ProjectHistory";
import { ProjectCommitAction } from "./ProjectCommitAction";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

export function WorkspaceChanges({ taskId, targetId, client, openFile, review, feedback, projectLabel, indexWritable = false, historyEnabled = false, commitsEnabled = false, source = false, active = true, returnToInput }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>;
  openFile?: (path: string, targetId?: string, line?: number) => void;
  review?: () => void;
  feedback?: (text: string, targetId: string) => string | undefined;
  projectLabel?: string;
  indexWritable?: boolean;
  historyEnabled?: boolean;
  commitsEnabled?: boolean;
  source?: boolean;
  active?: boolean;
  returnToInput?: () => void;
}) {
  const details = useRef<HTMLDetailsElement>(null), ime = useImeKeyboardGuard(taskId);
  const [open, setOpen] = useState(false);
  const [auto, setAuto] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState({ q: "", status: "all" as ProjectChangeStatus, offset: 0 });
  const scope = JSON.stringify([taskId, targetId, source, filter.q, filter.status, filter.offset]);
  const [received, setReceived] = useState<{ client: typeof client; taskId: string; scope: string; value: ProjectChangeList & { targetLabel?: string } }>();
  const previous = received?.client === client && received.taskId === taskId && (source || received.value.targetId === targetId) ? received.value : undefined;
  const snapshot = previous && received?.scope === scope ? previous : undefined;
  const [selection, setSelection] = useState<{ targetId: string; path: string; stage: "staged" | "unstaged" }>();
  const [patch, setPatch] = useState<ProjectChangeDiff>();
  const [readVersion, setReadVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false), [diffRefresh, setDiffRefresh] = useState(0);
  const [error, setError] = useState("");
  const [diffError, setDiffError] = useState("");
  const [commitInteraction, setCommitInteraction] = useState(false), [indexInteraction, setIndexInteraction] = useState(false);
  const pauseAuto = source && (commitInteraction || indexInteraction);
  const sourceIndex = !!previous?.indexWritable && typeof client.changeSourceProjectIndex === "function";
  const sourceCommits = sourceIndex && !!previous?.commitsSupported
    && typeof client.sourceProjectCommitPreview === "function" && typeof client.commitSourceProject === "function";
  const listFlight = useRef<AbortController | undefined>(undefined), diffFlight = useRef<AbortController | undefined>(undefined);
  const listFailed = useRef(false), diffFailed = useRef(false);
  function refreshAll() { listFailed.current = false; diffFailed.current = false; setRefresh(i => i + 1); }
  function chooseChange(path: string, stage: "staged" | "unstaged") { if (snapshot) { diffFailed.current = false; setSelection({ targetId: snapshot.targetId, path, stage }); } }
  const selectedPatch = snapshot && patch?.targetId === snapshot.targetId && patch.path === selection?.path && patch.stage === selection?.stage ? patch : undefined;
  const page = previous && previous.total !== undefined && previous.offset !== undefined && previous.limit !== undefined
    ? { total: previous.total, offset: previous.offset, limit: previous.limit, hasMore: previous.hasMore } : undefined;
  const searchable = !!page;
  useEffect(() => {
    const node = details.current;
    if (!node || !source || !active) return;
    function reveal(event: Event) {
      event.preventDefault();
      const forceOpen = (event as CustomEvent<{ reveal: boolean }>).detail?.reveal;
      node!.open = forceOpen || !node!.open;
      setOpen(node!.open);
    }
    node.addEventListener("kb:project-changes", reveal);
    return () => node.removeEventListener("kb:project-changes", reveal);
  }, [source, active]);
  useEffect(() => { setSelection(undefined); setPatch(undefined); }, [client, taskId, targetId, source]);
  useEffect(() => { listFailed.current = false; diffFailed.current = false; }, [client, scope]);
  const [visible, setVisible] = useState(!document.hidden);
  useConversationLayerDismiss(details, source && active && visible && open, () => {
    if (!ime.isComposing()) { if (details.current) details.current.open = false; setOpen(false); returnToInput?.(); }
    return true;
  });
  const canWrite = source ? active && visible && !loading && !error && !!snapshot?.indexWritable && sourceIndex : indexWritable;
  const writeTarget = source ? previous?.targetId : targetId;
  useEffect(() => {
    function foreground() { setVisible(!document.hidden); }
    document.addEventListener("visibilitychange", foreground);
    const timer = active && open && auto && visible && !pauseAuto ? setInterval(() => {
      // Never cancel a slow Git/diff read just because another polling tick arrived.
      if (!listFlight.current && !diffFlight.current && !listFailed.current && !diffFailed.current) setRefresh(i => i + 1);
    }, 5000) : undefined;
    return () => { if (timer) clearInterval(timer); document.removeEventListener("visibilitychange", foreground); };
  }, [active, open, auto, visible, pauseAuto]);
  useEffect(() => {
    if (!active || !open || !visible || listFailed.current || diffFailed.current) return;
    const controller = new AbortController(); listFlight.current = controller; setLoading(true); setError("");
    const deadline = setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort(); listFlight.current = undefined; listFailed.current = true; setLoading(false);
      setError("改动列表读取超时；自动更新已暂停，请手动刷新。");
    }, 15000);
    void (source ? client.sourceProjectChanges(taskId, controller.signal, filter) : client.projectChanges(taskId, targetId, controller.signal, filter)).then(value => {
      if (controller.signal.aborted) return;
      setReceived({ client, taskId, scope, value });
      setSelection(old => old && old.targetId === value.targetId && value.files.some(file => file.path === old.path && (file[old.stage] || old.stage === "unstaged" && file.untracked)) ? old : undefined);
    }).catch(e => { if (!controller.signal.aborted) { listFailed.current = true; setError((e instanceof Error ? e.message : "改动列表暂不可读") + "；自动更新已暂停，请手动刷新。"); } })
      .finally(() => { clearTimeout(deadline); if (listFlight.current === controller) { listFlight.current = undefined; setLoading(false); } });
    return () => { clearTimeout(deadline); controller.abort(); if (listFlight.current === controller) listFlight.current = undefined; };
  }, [active, source, open, visible, taskId, targetId, client, refresh, filter, scope]);
  useEffect(() => {
    setDiffLoading(false);
    if (!active || !open || !visible || loading || !selection || !snapshot || selection.targetId !== snapshot.targetId || listFailed.current || diffFailed.current) return;
    setDiffError(""); setDiffLoading(true);
    const controller = new AbortController(); diffFlight.current = controller;
    const deadline = setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort(); diffFlight.current = undefined; diffFailed.current = true; setDiffLoading(false);
      setDiffError("文件差异读取超时；自动更新已暂停，请手动刷新。");
    }, 15000);
    void (source ? client.sourceProjectChange(taskId, snapshot.targetId, selection.path, selection.stage, controller.signal)
      : client.projectChange(taskId, targetId, selection.path, selection.stage, controller.signal)).then(value => {
      if (!controller.signal.aborted) {
        setPatch(old => old?.targetId === value.targetId && old.path === value.path && old.stage === value.stage
          && old.diff === value.diff && old.binary === value.binary && old.truncated === value.truncated && old.conflict === value.conflict
          && old.indexAction === value.indexAction && old.indexNote === value.indexNote ? old : value);
        setReadVersion(i => i + 1);
      }
    }).catch(e => { if (!controller.signal.aborted) { diffFailed.current = true; setDiffError((e instanceof Error ? e.message : "文件差异暂不可读") + "；自动更新已暂停，请手动刷新。"); } })
      .finally(() => { clearTimeout(deadline); if (diffFlight.current === controller) { diffFlight.current = undefined; setDiffLoading(false); } });
    return () => { clearTimeout(deadline); controller.abort(); if (diffFlight.current === controller) diffFlight.current = undefined; };
  }, [active, source, open, visible, loading, taskId, targetId, client, selection, snapshot, diffRefresh]);
  return <details ref={details} {...ime.bind} className="kb-workspace-changes" data-kb-workspace-changes onToggle={e => { if (e.target === e.currentTarget) setOpen(e.currentTarget.open); }} onKeyDown={event => {
    if (!source || !active || !open || event.defaultPrevented || ime.isComposingKey(event) || event.key !== "Escape" || !isPlainKey(event)) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) { event.currentTarget.open = false; setOpen(false); returnToInput?.(); }
  }}>
    <summary title={source ? "展开原工程改动 · ⌘⇧D（Ctrl 保留给 CLI） · Esc 返回输入" : "展开工程改动 · ⌘/Ctrl+Shift+D"}>工程改动{snapshot ? ` · ${snapshot.total ?? snapshot.files.length}${snapshot.total === undefined && snapshot.hasMore ? "+" : ""} 个文件` : ""}</summary>
    {open && <div className="kb-workspace-body">
      {historyEnabled && (!source || previous?.historySupported) && <ProjectHistory taskId={taskId}
        targetId={source ? previous!.targetId : targetId} client={client} source={source} active={active}
        feedback={feedback && active && visible ? text => feedback(text, source ? previous!.targetId : targetId) : undefined} projectLabel={projectLabel || previous?.targetLabel} />}
      {commitsEnabled && (!source || sourceCommits) && writeTarget && <ProjectCommitAction key={JSON.stringify(["commit", taskId, writeTarget, source])}
        client={client} taskId={taskId} targetId={writeTarget} source={source} writable={canWrite} interactionChanged={source ? setCommitInteraction : undefined}
        active={active && visible} refresh={refreshAll} />}
      <div className="kb-changes-toolbar"><strong>{source ? `来源工程${snapshot?.targetLabel ? ` · ${snapshot.targetLabel}` : ""}` : "当前工作区"}</strong><label><input type="checkbox" checked={auto} onChange={e => setAuto(e.target.checked)} />5秒更新</label>
        <button type="button" disabled={loading || diffLoading} onClick={refreshAll}>{loading ? "读取中…" : "刷新改动"}</button>{review && <button type="button" onClick={review}>代码审查设置</button>}</div>
      {pauseAuto && auto && <small>暂存/提交操作期间暂停自动刷新；仍可手动刷新核对。</small>}
      <small className="kb-changes-note">包含原有及其他工具的改动，不代表本轮 Agent 成果。{(source ? sourceIndex : indexWritable) ? "查看差异后可确认暂存；不回退工作文件或自动提交。" : "当前仅查看文本/代码；不暂存、回退或提交。"}</small>
      <form className="kb-change-filters" onSubmit={event => { event.preventDefault(); if (!searchable) return; setSelection(undefined); setFilter(old => ({ ...old, q: query.trim(), offset: 0 })); }}>
        <input aria-label="搜索改动文件" placeholder="路径或原文件名 · Enter 筛选" maxLength={200} value={query} onChange={event => setQuery(event.target.value)} />
        <button type="submit" disabled={!searchable}>筛选文件</button>
        <select aria-label="筛选改动类型" disabled={!searchable} value={filter.status} onChange={event => { setSelection(undefined); setFilter({ q: query.trim(), status: event.target.value as ProjectChangeStatus, offset: 0 }); }}>
          <option value="all">全部改动</option><option value="staged">已暂存</option><option value="unstaged">未暂存</option><option value="untracked">未跟踪</option><option value="conflict">冲突</option>
        </select>
        {(query || filter.q || filter.status !== "all") && <button type="button" onClick={() => { setQuery(""); setSelection(undefined); setFilter({ q: "", status: "all", offset: 0 }); }}>清除筛选</button>}
      </form>
      {error && <small role="alert" className="kb-inline-error">{error}{snapshot && "；列表保留上次结果"}</small>}
      <div className="kb-change-list" aria-label="工程改动文件">{snapshot?.files.map(file => <div key={file.path}>
        <span className="kb-change-path" title={file.originalPath ? file.originalPath + " → " + file.path : file.path}><code>{file.status}</code>{file.originalPath ? file.originalPath + " → " : ""}{file.path}{file.conflict && <em>冲突</em>}</span>
        {(file.unstaged || file.untracked) && <button type="button" aria-label={`${file.untracked ? "未跟踪" : "未暂存"} ${file.path}`} aria-pressed={selection?.path === file.path && selection.stage === "unstaged"}
          onClick={() => chooseChange(file.path, "unstaged")}>{file.untracked ? "未跟踪" : "未暂存"}</button>}
        {file.staged && <button type="button" aria-label={`已暂存 ${file.path}`} aria-pressed={selection?.path === file.path && selection.stage === "staged"}
          onClick={() => chooseChange(file.path, "staged")}>已暂存</button>}
        {openFile && <button type="button" aria-label={`打开文件 ${file.path}`} onClick={() => source ? openFile(file.path, snapshot.targetId) : openFile(file.path)}>打开文件</button>}
      </div>)}</div>
      {snapshot && !snapshot.files.length && !error && <small>{filter.q || filter.status !== "all" ? "没有匹配的文本/代码改动，可清除筛选。" : "没有可展示的文本/代码改动。"}</small>}
      {page && <nav className="kb-changes-toolbar kb-change-pagination" aria-label="改动文件分页">
        <small>{snapshot ? `${page.total ? `${page.offset + 1}–${page.offset + snapshot.files.length}` : "0"} / ${page.total} 个匹配文件` : "正在读取匹配改动…"} · 工作区实时变化，翻页时重新核对</small>
        <button type="button" aria-disabled={loading || !!error || !snapshot || page.offset === 0} onClick={() => {
          if (loading || error || !snapshot || page.offset === 0) return;
          setSelection(undefined); setFilter(old => ({ ...old, offset: Math.max(0, page.offset - page.limit) }));
        }}>上一页改动</button>
        <button type="button" aria-disabled={loading || !!error || !snapshot || !page.hasMore} onClick={() => {
          if (loading || error || !snapshot || !page.hasMore) return;
          setSelection(undefined); setFilter(old => ({ ...old, offset: page.offset + page.limit }));
        }}>下一页改动</button>
      </nav>}
      {!page && snapshot && <small>当前连接不支持分页和筛选{snapshot.hasMore ? "，仅提供前200项" : ""}；请升级本地服务。</small>}
      {(!source || sourceIndex) && writeTarget && <ProjectIndexAction key={JSON.stringify(["index", taskId, writeTarget, source])}
        client={client} taskId={taskId} targetId={writeTarget} source={source} patch={selectedPatch}
        writable={canWrite && !error && !diffError && (!source || !diffLoading)} readVersion={readVersion} refresh={refreshAll}
        interactionChanged={source ? setIndexInteraction : undefined} />}
      {selection && snapshot && <section className="kb-selected-change" aria-label="选中文件差异"><div className="kb-changes-toolbar"><strong>{selection.path}</strong>
        <button type="button" aria-label="刷新当前文件差异" disabled={loading || diffLoading || !!error} onClick={() => { diffFailed.current = false; setDiffRefresh(i => i + 1); }}>刷新差异</button>
        <button type="button" aria-label="关闭文件差异" onClick={() => setSelection(undefined)}>×</button></div>
        {diffLoading && selectedPatch && <small role="status">正在核对文件差异，保留当前阅读位置…</small>}
        {diffError && <small role="alert" className="kb-inline-error">{diffError}{selectedPatch && "；显示上次差异，可能已过期"}</small>}
        {selectedPatch ? <>
          {selectedPatch.conflict && <small>此文件存在合并冲突；以当前Git补丁为准。</small>}
          {selectedPatch.binary && <small>此文件为二进制内容，不展示正文。</small>}
          {selectedPatch.truncated && <small>补丁超过500KB，仅展示前段；完整内容请在原编辑器查看。</small>}
          <CodeDiff key={JSON.stringify([selection.path, selection.stage])} diff={selectedPatch.diff}
            openNewLine={openFile && active && visible && !error && !diffError && selection.stage === "unstaged" && !selectedPatch.binary && !selectedPatch.conflict
              ? line => openFile(selection.path, snapshot.targetId, line) : undefined}
            feedback={feedback && active && visible && !selectedPatch.binary && !selectedPatch.conflict ? value => feedback(formatDiffFeedback(value,
              value.side === "old" ? snapshot.files.find(file => file.path === selection.path)?.originalPath || selection.path : selection.path,
              selection.stage, projectLabel || snapshot.targetLabel || snapshot.targetId), snapshot.targetId) : undefined} />
        </> : !diffError && <small role="status">读取文件差异…</small>}</section>}
    </div>}
  </details>;
}
