import { useEffect, useRef, useState } from "react";
import type { ProjectCommitDiff, ProjectCommitFiles, ProjectHistoryList, createLocalSessionClient } from "./local-session-client";
import { CodeDiff } from "./CodeDiff";
import { formatCommitDiffFeedback } from "./diff-feedback";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

type Client = ReturnType<typeof createLocalSessionClient>;
type Props = { taskId: string; targetId: string; client: Client; source?: boolean; active?: boolean;
  feedback?: (text: string) => string | undefined; projectLabel?: string; chooseCommit?: (sha: string, subject: string) => void };

export function ProjectHistory(props: Props) {
  return <HistoryView key={JSON.stringify([props.taskId, props.targetId, props.source, !!props.chooseCommit])} {...props} />;
}

function HistoryView({ taskId, targetId, client, source = false, active = true, feedback, projectLabel, chooseCommit }: Props) {
  const [open, setOpen] = useState(false);
  const [visible, setVisible] = useState(!document.hidden);
  const [page, setPage] = useState({ anchor: "", offset: 0 });
  const [refresh, setRefresh] = useState(0);
  const [received, setReceived] = useState<{ client: Client; page: typeof page; value: ProjectHistoryList }>();
  const data = received?.client === client && received.page === page ? received.value : undefined;
  const [selected, setSelected] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const summary = useRef<HTMLElement>(null), commitButtons = useRef(new Map<string, HTMLButtonElement>());
  const details = useRef<HTMLDetailsElement>(null);
  const ime = useImeKeyboardGuard(JSON.stringify([taskId, targetId, source]));
  function dismissHistory() {
    if (selected) { commitButtons.current.get(selected)?.focus({ preventScroll: true }); setSelected(""); }
    else { summary.current?.focus({ preventScroll: true }); if (details.current) details.current.open = false; setOpen(false); }
  }
  useConversationLayerDismiss(details, active && visible && open, () => {
    if (!ime.isComposing()) dismissHistory();
    return true;
  });
  useEffect(() => {
    const change = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  useEffect(() => {
    if (!open || !visible || !active) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true); setError("");
    const deadline = setTimeout(() => {
      controller.abort(); setLoading(false); setError("提交历史读取超时，请手动刷新历史。");
    }, 15000);
    void (source ? client.sourceProjectHistory : client.projectHistory)(taskId, targetId, page.anchor, page.offset, controller.signal).then(value => {
      if (controller.signal.aborted) return;
      setReceived({ client, page, value }); setLoading(false);
      setSelected(old => value.commits.some(commit => commit.id === old) ? old : "");
    }).catch(error => {
      if (!controller.signal.aborted) { setError(error instanceof Error ? error.message : "提交历史暂不可读"); setLoading(false); }
    }).finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [open, visible, active, source, client, taskId, targetId, page, refresh]);
  function turn(offset: number) {
    if (!data || loading) return;
    setSelected(""); setPage({ anchor: data.anchor || "", offset });
  }
  return <details ref={details} {...ime.bind} className="kb-project-history" onToggle={event => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }} onKeyDown={event => {
    if (!active || !visible || !open || event.defaultPrevented || ime.isComposingKey(event) || event.key !== "Escape" || !isPlainKey(event)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.repeat) return;
    dismissHistory();
  }}>
    <summary ref={summary}>{chooseCommit ? "从当前分支历史选择" : "分支与提交历史"}</summary>
    {open && <div className="kb-project-history-body">
      <div className="kb-changes-toolbar"><strong>{data ? data.detached ? "分离 HEAD" : data.branch || "无分支" : "Git 历史"}</strong>
        {data?.head && <code title={data.head}>{data.head.slice(0, 8)}</code>}
        <button type="button" disabled={loading} onClick={() => { setSelected(""); setPage({ anchor: "", offset: 0 }); setRefresh(i => i + 1); }}>刷新历史</button>
      </div>
      <small className="kb-changes-note">{chooseCommit ? "仅列出当前分支在所选工程内的本地提交。选择只填写编号，不启动审查；也可手动填写其他提交。" : "仅查看当前分支在所选工程内的提交；合并提交与第一父提交比较，重命名按新增/删除展示。不切分支、不回退文件。"}</small>
      {data?.shallow && <small>这是浅克隆，仅包含本地已有历史。</small>}
      {error && <small role="alert" className="kb-inline-error">{error}{data && "；保留上次历史，请刷新核对"}</small>}
      {loading && <small role="status">读取提交历史…</small>}
      <div className="kb-git-commits" aria-label="提交历史" aria-busy={loading}>{data?.commits.map(commit => <button type="button" key={commit.id}
        ref={node => { if (node) commitButtons.current.set(commit.id, node); else commitButtons.current.delete(commit.id); }}
        className="kb-git-commit" aria-label={`${chooseCommit ? "选择" : "查看"}提交 ${commit.id.slice(0, 8)} ${commit.subject}`} aria-pressed={chooseCommit ? undefined : selected === commit.id}
        disabled={!!chooseCommit && (!active || !visible || loading || !!error)}
        onClick={() => {
          if (!chooseCommit) { setSelected(old => old === commit.id ? "" : commit.id); return; }
          if (!active || !visible || loading || error) return;
          if (details.current) details.current.open = false;
          setOpen(false); chooseCommit(commit.id, commit.subject);
        }}>
        <code>{commit.id.slice(0, 8)}</code><span className="kb-git-subject" title={commit.subject}>{commit.subject || "（无提交标题）"}</span>
        <small title={commit.date}>{commit.author} · {commit.date.slice(0, 10)}</small>
      </button>)}</div>
      {data && !data.commits.length && <small>{data.head ? "此页没有工程内提交。" : "仓库尚无提交。"}</small>}
      {data && <nav className="kb-changes-toolbar" aria-label="提交历史分页">
        <small>第 {Math.floor(data.offset / data.limit) + 1} 页 · 翻页固定当前历史版本</small>
        <button type="button" disabled={loading || !data.offset} onClick={() => turn(Math.max(0, data.offset - data.limit))}>上一页提交</button>
        <button type="button" disabled={loading || !data.hasMore} onClick={() => turn(data.offset + data.limit)}>下一页提交</button>
      </nav>}
      {data && selected && <CommitChanges key={selected} taskId={taskId} targetId={targetId} client={client} commitId={selected}
        source={source} active={active && visible} feedback={feedback} projectLabel={projectLabel} />}
    </div>}
  </details>;
}

function CommitChanges({ taskId, targetId, client, commitId, source = false, active = true, feedback, projectLabel }: Props & { commitId: string }) {
  const [offset, setOffset] = useState(0);
  const [received, setReceived] = useState<{ client: Client; value: ProjectCommitFiles }>();
  const files = received?.client === client && received.value.offset === offset ? received.value : undefined;
  const [path, setPath] = useState("");
  const [patch, setPatch] = useState<{ client: Client; value: ProjectCommitDiff }>();
  const diff = patch?.client === client && patch.value.path === path ? patch.value : undefined;
  const [error, setError] = useState("");
  const [diffError, setDiffError] = useState("");
  const [filesLoading, setFilesLoading] = useState(false), [diffLoading, setDiffLoading] = useState(false);
  const [filesRefresh, setFilesRefresh] = useState(0), [diffRefresh, setDiffRefresh] = useState(0);
  const fileButtons = useRef(new Map<string, HTMLButtonElement>());
  const root = useRef<HTMLElement>(null);
  const ime = useImeKeyboardGuard(JSON.stringify([taskId, targetId, source, commitId]));
  function closeDiff() { fileButtons.current.get(path)?.focus({ preventScroll: true }); setPath(""); }
  useConversationLayerDismiss(root, active && !!path, () => {
    if (!ime.isComposing()) closeDiff();
    return true;
  });
  useEffect(() => {
    if (!active) { setFilesLoading(false); return; }
    const controller = new AbortController(); setError(""); setFilesLoading(true);
    const deadline = setTimeout(() => {
      controller.abort(); setFilesLoading(false); setError("提交文件读取超时，请刷新提交文件。");
    }, 15000);
    void (source ? client.sourceProjectCommit : client.projectCommit)(taskId, targetId, commitId, offset, controller.signal).then(value => {
      if (!controller.signal.aborted) { setReceived({ client, value }); setFilesLoading(false); }
    }).catch(error => { if (!controller.signal.aborted) { setError(error instanceof Error ? error.message : "提交文件暂不可读"); setFilesLoading(false); } })
      .finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [active, source, taskId, targetId, client, commitId, offset, filesRefresh]);
  useEffect(() => {
    if (!path || !active) { setDiffLoading(false); return; }
    const controller = new AbortController(); setDiffError(""); setDiffLoading(true);
    const deadline = setTimeout(() => {
      controller.abort(); setDiffLoading(false); setDiffError("历史差异读取超时，请刷新历史差异。");
    }, 15000);
    void (source ? client.sourceProjectCommitDiff : client.projectCommitDiff)(taskId, targetId, commitId, path, controller.signal).then(value => {
      if (!controller.signal.aborted) { setPatch({ client, value }); setDiffLoading(false); }
    }).catch(error => { if (!controller.signal.aborted) { setDiffError(error instanceof Error ? error.message : "历史差异暂不可读"); setDiffLoading(false); } })
      .finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [active, source, taskId, targetId, client, commitId, path, diffRefresh]);
  return <section ref={root} {...ime.bind} className="kb-git-detail" aria-label={`提交 ${commitId.slice(0, 8)} 的文件`} onKeyDown={event => {
    if (!active || !path || event.defaultPrevented || ime.isComposingKey(event) || event.key !== "Escape" || !isPlainKey(event)) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) closeDiff();
  }}>
    <div className="kb-changes-toolbar"><small>{files?.parentId ? "相对第一父提交 " + files.parentId.slice(0, 8) : files ? "根提交或本地历史边界" : filesLoading ? "读取提交文件…" : "提交文件尚未读取"}</small>
      <button type="button" disabled={filesLoading || !active} onClick={() => setFilesRefresh(value => value + 1)}>刷新提交文件</button></div>
    {error && <small role="alert" className="kb-inline-error">{error}</small>}
    <div className="kb-change-list">{files?.files.map(file => <div key={file.path}>
      <code>{file.status}</code><button type="button" className="kb-git-file" aria-pressed={path === file.path}
        ref={node => { if (node) fileButtons.current.set(file.path, node); else fileButtons.current.delete(file.path); }} onClick={() => setPath(file.path)}>{file.path}</button>
    </div>)}</div>
    {files && !files.total && <small>该提交没有可展示的文本/代码文件。</small>}
    {files && (files.offset > 0 || files.hasMore) && <nav className="kb-changes-toolbar" aria-label="提交文件分页">
      <small>{files.offset + 1}–{files.offset + files.files.length} / {files.total}</small>
      <button type="button" disabled={filesLoading || !active || !offset} onClick={() => { setPath(""); setOffset(Math.max(0, offset - files.limit)); }}>上一页文件</button>
      <button type="button" disabled={filesLoading || !active || !files.hasMore} onClick={() => { setPath(""); setOffset(offset + files.limit); }}>下一页文件</button>
    </nav>}
    {path && <div className="kb-selected-change"><div className="kb-changes-toolbar"><strong>{path}</strong>
      <button type="button" disabled={diffLoading || !active} onClick={() => setDiffRefresh(value => value + 1)}>刷新历史差异</button>
      <button type="button" aria-label="关闭历史差异" onClick={closeDiff}>×</button></div>
      {diffError && <small role="alert" className="kb-inline-error">{diffError}</small>}
      {diffLoading && diff && <small role="status">正在重新读取历史差异，保留当前阅读位置…</small>}
      {diff ? <>
        {diff.binary && <small>二进制文件，不展示正文。</small>}
        {diff.truncated && <small>差异超过500KB，仅显示前段。</small>}
        <CodeDiff key={path} diff={diff.diff} feedback={feedback && active && !diffError && !diffLoading && !diff.binary ? value =>
          feedback(formatCommitDiffFeedback(value, path, commitId, files?.parentId, projectLabel || targetId)) : undefined} />
      </> : !diffError && <small role="status">读取历史差异…</small>}
    </div>}
  </section>;
}
