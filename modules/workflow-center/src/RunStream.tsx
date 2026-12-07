import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BoardRun, RunInputReceipt, createLocalSessionClient } from "./local-session-client";
import { applyRunEvents, EMPTY_RUN_STREAM } from "./run-stream-model";
import { createRunEventBuffer } from "./run-event-buffer";
import { createToolOutputReplay } from "./tool-output-replay";
import { ChildReplyHistory } from "./ChildReplyHistory";
import { childReplyAnchor } from "./child-reply-search";
import { StreamingConversationMarkdown } from "./ConversationMessage";
import { CopyText } from "./ConversationCopy";
import { ToolTextOutput } from "./ToolTextOutput";
import { QuoteReply, ReusePrompt } from "./PromptRecall";
import { CodeDiff, DiffBlock, type DiffReview } from "./CodeDiff";
import type { DiffHunkContext } from "./diff-model";
import { formatProposedDiffFeedback } from "./diff-feedback";
import type { Approval, FileChange, RunStreamState } from "./run-stream-model";
import { AttachmentHistory, AttachmentPicker, useTaskAttachments } from "./TaskAttachments";
import { RunQuestion } from "./RunQuestion";
import { ProjectMentionInput } from "./ProjectMentionInput";
import { SendShortcutSelect, useSendShortcut } from "./send-shortcut";
import { RunRateLimits, RunUsage } from "./RunUsage";
import { RunPlan } from "./RunPlan";
import { RunNativeBackgroundTasks } from "./RunNativeBackgroundTasks";
import { RunSubtask } from "./RunSubtask";
import { ContinueSubtask } from "./SubtaskContinuation";
import { CodexChildHistory } from "./CodexChildHistory";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { createReceiptRecords } from "./receipt-records";
import { useConversationExpansion } from "./conversation-reading";
import { useRunComposerDraft } from "./run-composer-draft";
import { reviewScopeLabel } from "./TaskCodeReview";
import { useAttentionItem } from "./ConversationAttention";
import { acceptedInput, mergeInputReceipts, sameInputRequest } from "./run-input-receipts";
import { FileReferenceLink, ReferenceRun } from "./FileReferences";
import { turnPermissionView } from "./turn-permission-display";
import { isPlainKey } from "./conversation-keyboard";
import { projectDiskChanged } from "./project-disk-events";
import { ActivityTrace, runTraceSteps } from "./ActivityTrace";

const streamRecords = connectionRecords<RunStreamState>();
const pendingRecords = connectionRecords<RunInputReceipt>();
const inputRecords = connectionRecords<Record<string, RunInputReceipt>>();
type ApprovalPage = { text: string; offset: number; nextOffset: number | null; total: number; startsMidLine?: boolean; endsMidLine?: boolean; hunkContext?: DiffHunkContext | null };
type ApprovalDraft = { reviews: Record<string, DiffReview>; page?: ApprovalPage };
const approvalDrafts = connectionRecords<ApprovalDraft>();
const unsavedApprovalDrafts = new Set<ApprovalDraft>();
function warnBeforeUnload(event: BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ""; }
function protectApprovalDraft(draft: ApprovalDraft, unsaved: boolean) {
  if (unsaved) {
    if (!unsavedApprovalDrafts.size) window.addEventListener("beforeunload", warnBeforeUnload);
    unsavedApprovalDrafts.add(draft);
  } else {
    unsavedApprovalDrafts.delete(draft);
    if (!unsavedApprovalDrafts.size) window.removeEventListener("beforeunload", warnBeforeUnload);
  }
}
const useApprovalReceipt = createReceiptRecords<{ label: string; decision: string }>();
const useWithdrawalReceipt = createReceiptRecords<"sending" | "unknown" | "settled">();
const labels: Record<string, string> = { running: "执行中", inProgress: "执行中", completed: "完成", failed: "失败", declined: "未批准", cancelled: "已停止", ended: "已结束" };
const MemoRunQuestion = memo(RunQuestion);
const MemoAttachmentHistory = memo(AttachmentHistory);
const MemoRunUsage = memo(RunUsage);
const MemoRunRateLimits = memo(RunRateLimits);
// Timeline interactions need identity and execution scope, not board summaries.
type TimelineRun = Pick<BoardRun, "id" | "taskId" | "status"> & {
  request: Pick<BoardRun["request"], "adapter" | "targetId">;
};

// Only continuation controls consume late thread binding; stable history does not.
const RunThreadId = createContext<string | undefined>(undefined);
function ContinueRunSubtask(props: { targetId: string; subtaskId: string; name: string }) {
  const threadId = useContext(RunThreadId);
  return <ContinueSubtask {...props} threadId={threadId} />;
}

function RunReadback({ run, client, onRecovered }: { run: BoardRun; client: ReturnType<typeof createLocalSessionClient>; onRecovered: () => void }) {
  const [result, setResult] = useState<{ candidate: string | null; canReconcile?: boolean }>();
  const [confirmRecovery, setConfirmRecovery] = useState(false), [recovered, setRecovered] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const pending = useRef<{ controller: AbortController; timer: number } | null>(null);
  useEffect(() => {
    setBusy(false); setError(""); setResult(undefined); setConfirmRecovery(false); setRecovered(false);
    return () => {
      if (pending.current) { window.clearTimeout(pending.current.timer); pending.current.controller.abort(); pending.current = null; }
    };
  }, [client, run.taskId, run.id]);
  function stop(note: string) {
    const flight = pending.current;
    if (!flight) return;
    pending.current = null; window.clearTimeout(flight.timer); flight.controller.abort();
    setBusy(false); setError(note);
  }
  async function read() {
    if (pending.current) return;
    const controller = new AbortController();
    const flight = { controller, timer: 0 };
    flight.timer = window.setTimeout(() => { if (pending.current === flight) stop("核验超时，原执行仍待核验；不会自动重发。"); }, 20000);
    pending.current = flight; setBusy(true); setError(""); setResult(undefined); setConfirmRecovery(false);
    try {
      const value = await client.readbackRun(run.taskId, run.id, controller.signal);
      if (pending.current !== flight || controller.signal.aborted) return;
      if (value.status !== "unconfirmed" || (value.candidate !== null && typeof value.candidate !== "string")) throw Error("invalid readback");
      setResult(value);
    } catch {
      if (pending.current === flight && !controller.signal.aborted) setError("原会话暂不可核验，请稍后手动重试；不会重新发送。");
    } finally {
      if (pending.current === flight) { pending.current = null; window.clearTimeout(flight.timer); setBusy(false); }
    }
  }
  async function recover() {
    if (pending.current || !confirmRecovery || recovered) return;
    const controller = new AbortController(), flight = { controller, timer: 0 };
    flight.timer = window.setTimeout(() => { if (pending.current === flight) stop("恢复回执暂未收到，请刷新执行状态后核对；不会重发任务。"); }, 25000);
    pending.current = flight; setBusy(true); setError(""); setConfirmRecovery(false);
    try {
      const value = await client.reconcileRun(run.taskId, run.id, controller.signal);
      if (pending.current !== flight || controller.signal.aborted) return;
      if (value.id !== run.id || value.taskId !== run.taskId || !value.nativeRecovery
          || !["completed", "failed", "cancelled"].includes(value.status)) throw Error("恢复回执身份或状态未确认，请刷新核对。");
      setRecovered(true); onRecovered();
    } catch (failure) {
      if (pending.current === flight && !controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : "恢复回执未确认，请刷新核对；不会重发任务。");
    } finally {
      if (pending.current === flight) { pending.current = null; window.clearTimeout(flight.timer); setBusy(false); }
    }
  }
  return <section className="kb-history-note"><button type="button" disabled={busy} onClick={() => void read()}>只读核验原会话</button>
    {busy && <><small role="status">正在读取原会话…</small><button type="button" onClick={() => stop("停止等待读取，原执行仍待核验；不会自动重发。")}>停止等待核验</button></>}
    {error && <small role="status">{error}</small>}
    {result && (result.candidate ? <><small>可能的回复 · 执行仍待核验，不代表任务已结束</small><pre className="kb-stream-text">{result.candidate}</pre></>
      : <small>未找到可唯一匹配的回复；执行仍待核验，不会自动重发。</small>)}
    {result?.canReconcile === true && ["codex-native", "claude-native", "opencode-native"].includes(run.request.adapter)
      && (!run.request.operation || run.request.adapter === "opencode-native" && run.request.operation === "compact") && !recovered &&
      <button type="button" disabled={busy} onClick={() => setConfirmRecovery(true)}>{run.request.adapter !== "codex-native" ? "恢复已保存结果并继续对话" : "核验终态并恢复续聊"}</button>}
    {confirmRecovery && <div role="group" aria-label="确认恢复续聊"><p>{run.request.adapter !== "codex-native"
      ? `将恢复已收到并保存的 ${run.request.adapter === "opencode-native" ? "OpenCode" : "Claude"} 结束回执，不启动 CLI。不会重新执行、确认任务完成或归档；下一条需求仍需你手动发送。`
      : "将临时连接原线程核验。仅在原轮次已结束且没有占用时恢复；不会重新执行、确认任务完成或归档。"}</p>
      <button type="button" disabled={busy} onClick={() => void recover()}>确认核验并恢复</button>
      <button type="button" onClick={() => setConfirmRecovery(false)}>暂不恢复</button></div>}
    {recovered && <small role="status">原轮次已核验，正在同步续聊状态；未发送新消息。</small>}
  </section>;
}

const StreamText = memo(function StreamText({ id, text, streaming, immediate = false, anchor = "answer" }: { id?: string; text: string; streaming: boolean; immediate?: boolean; anchor?: string }) {
  if (!text) return null;
  // Keep the full history searchable, but let the browser skip layout outside
  // the viewport. The active reply remains immediate while tokens arrive.
  return <article className="kb-message assistant" data-kb-defer-layout={!immediate ? "true" : undefined} data-kb-history-anchor={anchor}>
    <div data-kb-history-anchor={id ? "text:" + id : undefined}><StreamingConversationMarkdown text={text} streaming={streaming} immediate={immediate} /></div>
    <div className="kb-answer-actions"><CopyText text={text} label="复制回复" /><QuoteReply text={text} /></div>
  </article>;
});

const ProcessSummary = memo(function ProcessSummary({ id, summary, client, taskId, runId, ended, synced }: {
  id: string; summary: RunStreamState["summaries"][string]; client: ReturnType<typeof createLocalSessionClient>;
  taskId: string; runId: string; ended: boolean; synced: boolean;
}) {
  const [open, setOpen] = useConversationExpansion(client, taskId, JSON.stringify([runId, "summary", id]), false);
  const parts = Object.entries(summary.parts).sort(([a], [b]) => Number(a) - Number(b)).filter(([, text]) => text);
  if (!parts.length) return null;
  return <details className="kb-tool-step kb-process-summary" open={open} data-kb-history-anchor={"summary:" + id}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span>过程摘要</span><small>{summary.complete ? "已记录" : ended ? "本轮已结束" : synced ? "更新中" : "上次记录"}</small></summary>
    {open && <div className="kb-tool-details">{parts.map(([index, text]) => <pre key={index}>{text}</pre>)}</div>}
  </details>;
});

const OUTPUT_PAGE = 16000;
function outputBoundary(text: string, index: number) {
  const value = Math.max(0, Math.min(index, text.length));
  return value > 0 && value < text.length && /[\uDC00-\uDFFF]/.test(text[value]!) && /[\uD800-\uDBFF]/.test(text[value - 1]!) ? value - 1 : value;
}
function ToolOutputHistory({ client, taskId, runId, itemId }: { client: ReturnType<typeof createLocalSessionClient>; taskId: string; runId: string; itemId: string }) {
  const scope = client.draftScope?.();
  const [stored, setSnapshot] = useState<{ text: string; truncated: boolean; client: typeof client; scope?: string }>();
  const snapshot = stored?.client === client && stored.scope === scope ? stored : undefined;
  const [offset, setOffset] = useState(0), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const flight = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  useEffect(() => {
    setSnapshot(undefined); setBusy(false); setError("");
    return () => { if (flight.current) { clearTimeout(flight.current.timer); flight.current.controller.abort(); flight.current = undefined; } };
  }, [client, scope, taskId, runId, itemId]);
  function close() {
    if (flight.current) { clearTimeout(flight.current.timer); flight.current.controller.abort(); flight.current = undefined; }
    setBusy(false); setSnapshot(undefined); setError("");
  }
  function load() {
    if (flight.current) return;
    const controller = new AbortController(), replay = createToolOutputReplay(itemId);
    const request = { controller, timer: setTimeout(() => {
      if (flight.current !== request) return;
      flight.current = undefined; controller.abort(); setBusy(false); setError("读取超时，请重试；没有执行新任务。");
    }, 15000) };
    flight.current = request; setBusy(true); setError("");
    function finish() {
      if (flight.current !== request) return;
      clearTimeout(request.timer); flight.current = undefined; controller.abort(); setBusy(false);
      if (client.draftScope?.() !== scope) return;
      const result = replay.result();
      if (!result.text) { setError("未找到已记录的工具输出。"); return; }
      setSnapshot({ ...result, client, scope }); setOffset(outputBoundary(result.text, Math.max(0, result.text.length - OUTPUT_PAGE * 2)));
    }
    function fail() {
      if (flight.current !== request) return;
      clearTimeout(request.timer); flight.current = undefined; controller.abort(); setBusy(false); setError("执行记录暂不可读或不连续，请重试；没有执行新任务。");
    }
    void client.watchRun(taskId, runId, 0, event => {
      if (flight.current !== request) return;
      try { replay.add(event); } catch { fail(); return; }
      if (["completed", "failed", "cancelled"].includes(event.type)) finish();
    }, controller.signal, finish, undefined, itemId).then(() => { if (flight.current === request) fail(); }).catch(fail);
  }
  const end = snapshot ? outputBoundary(snapshot.text, Math.min(snapshot.text.length, offset + OUTPUT_PAGE)) : 0;
  return <div>
    {!snapshot && <><button type="button" disabled={busy} onClick={load}>{busy ? "正在读取…" : "查看较早输出"}</button><small>输出可能含敏感信息，仅在点击后读取。</small></>}
    {busy && <button type="button" onClick={close}>停止读取</button>}
    {error && <small role="status">{error}</small>}
    {snapshot && <section><header><small>读取时快照 {offset + 1}–{end} / {snapshot.text.length}{snapshot.truncated ? " · 前部可能缺失" : ""} · 原工具可能未记录全部输出</small>
      <button type="button" disabled={offset === 0} onClick={() => setOffset(outputBoundary(snapshot.text, Math.max(0, offset - OUTPUT_PAGE)))}>较早输出</button>
      <button type="button" disabled={end >= snapshot.text.length} onClick={() => setOffset(end)}>较新输出</button>
      <button type="button" onClick={close}>关闭历史输出</button></header><ToolTextOutput label="历史输出片段" text={snapshot.text.slice(offset, end)} copyLabel="复制当前输出片段" /></section>}
  </div>;
}

const ToolStep = memo(function ToolStep({ id, tool, client, taskId, runId, continuationSource, canStop = false, synced = false, ended = false, parentEnded = false }: { id: string; tool: RunStreamState["tools"][string]; client: ReturnType<typeof createLocalSessionClient>; taskId: string; runId: string; continuationSource?: TimelineRun; canStop?: boolean; synced?: boolean; ended?: boolean; parentEnded?: boolean }) {
  const [open, setOpen] = useConversationExpansion(client, taskId, JSON.stringify([runId, "tool", id]), false);
  const details = tool.details || {};
  const progress = tool.subtaskProgress;
  const childReplies = tool.childMessages?.length ? tool.childMessages : tool.childOutput ? [{ id: "legacy", text: tool.childOutput, truncated: !!tool.childOutputTruncated }] : [];
  const queries = details.queries || [];
  const subject = details.command || details.path || queries[0] || details.url || details.pattern;
  const filePath = details.path && (details.kind === "read" || details.kind === "edit"
    || ["Read", "Edit", "Write", "read", "edit", "write"].includes(tool.name)) ? details.path : undefined;
  let webHref: string | undefined;
  if (details.url) {
    try {
      const url = new URL(details.url);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) webHref = url.href;
    } catch { /* An unrecognized URL remains plain text, not a local file link. */ }
  }
  const locations = details.locations || [];
  const fileLocations = details.kind === "read" || details.kind === "edit";
  const locationLabel = (location: typeof locations[number]) => location.path + (location.line ? `:${location.line}` : "");
  const names: Record<string, string> = { Read: "读取", Edit: "修改", Write: "写入", Glob: "查找文件", Grep: "搜索", Bash: "终端",
    read: "读取", edit: "修改", write: "写入", glob: "查找文件", grep: "搜索", bash: "终端" };
  return <details open={open} className="kb-tool-step" data-subtask-progress={!!progress} data-kb-history-anchor={"tool:" + id}
    data-native-subtask-id={tool.subtaskId} data-native-subtask-run={tool.subtaskRunId} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span data-status={tool.status}>{tool.status === "ended" && tool.subtaskId ? "结果未确认" : labels[tool.status] || tool.status}</span>
      <code className={subject ? "kb-tool-name" : undefined}>{names[tool.name] || tool.name}</code>
      {subject && <code className="kb-tool-subject" title={subject}>{filePath ? <FileReferenceLink href={filePath} literal>{subject}</FileReferenceLink> : subject}</code>}
      {!subject && locations[0] && <code className="kb-tool-subject" title={locationLabel(locations[0])}>
        {fileLocations ? <FileReferenceLink href={locationLabel(locations[0])} literal>{locationLabel(locations[0])}</FileReferenceLink> : locationLabel(locations[0])}
      </code>}
      {locations.length > 1 && <small className="kb-tool-metric">{locations.length}{details.locationsTruncated ? "+" : ""} 处</small>}
      {(queries.length > 1 || details.queriesTruncated) && <small className="kb-tool-metric">{queries.length}{details.queriesTruncated ? "+" : ""} 条查询</small>}
      {details.exitCode !== undefined && <small className="kb-tool-metric" data-failed={details.exitCode !== 0}>退出 {details.exitCode}</small>}
      {details.durationMs !== undefined && <small className="kb-tool-metric">{details.durationMs < 1000 ? `${details.durationMs} ms` : `${(details.durationMs / 1000).toFixed(1)} s`}</small>}
      {details.plannedWaitMs !== undefined && <small className="kb-tool-metric">计划等待 {details.plannedWaitMs < 1000 ? `${details.plannedWaitMs} ms` : `${(details.plannedWaitMs / 1000).toFixed(1)} s`}</small>}
      {canStop && tool.subtaskId && !ended && tool.status === "running" && <RunSubtask key={JSON.stringify([taskId, runId, tool.subtaskId, id, tool.subtaskRunId])}
        client={client} taskId={taskId} runId={runId} subtaskId={tool.subtaskId} itemId={id} subtaskRunId={tool.subtaskRunId} name={tool.name} available={synced} />}
      {continuationSource?.request.adapter === "claude-native" && tool.subtaskType === "local_agent"
        && tool.subtaskId && ["completed", "failed"].includes(tool.status) && <ContinueRunSubtask
          targetId={continuationSource.request.targetId} subtaskId={tool.subtaskId} name={tool.name} />}
      {progress && <small className="kb-subtask-progress" aria-label="子任务原生快照" title="CLI 最近报告的子任务快照；不估算、不累加到主对话用量，断连后可能过期。">
        <span>子任务快照</span>
        {progress.toolUses !== undefined && <span>工具 {progress.toolUses.toLocaleString("en-US")} 次</span>}
        {progress.totalTokens !== undefined && <span>{progress.totalTokens.toLocaleString("en-US")} tokens</span>}
        {progress.durationMs !== undefined && <span>{progress.durationMs < 1000 ? `${progress.durationMs} ms` : `${(progress.durationMs / 1000).toFixed(1)} s`}</span>}
        {progress.lastToolName && <span className="kb-subtask-last-tool" title={progress.lastToolName}>最近 {progress.lastToolName}</span>}
      </small>}
    </summary>
    {open && <div className="kb-tool-details">
      {details.plannedWaitMs !== undefined && <small>计划时间，不代表实际耗时。</small>}
      {tool.collabChildIds?.map(childId => <CodexChildHistory key={childId} client={client} taskId={taskId} runId={runId} itemId={id} childId={childId} canAutoRefresh={synced && !ended} parentEnded={parentEnded} />)}
      {details.operation && <ToolTextOutput label="操作说明" text={details.operation} note={details.operationTruncated ? " · 仅前 16,000 字符" : ""} />}
      {details.command && <ToolTextOutput label="命令" text={details.command} />}
      {queries.length > 0 && <section><header><small>网页查询{details.queriesTruncated ? " · 列表或文本已截断" : ""}</small><CopyText text={queries.join("\n")} label="复制网页查询" /></header>
        <ul className="kb-tool-queries">{queries.map((query, index) => <li key={index}>{query}</li>)}</ul>
      </section>}
      {(details.cwd || details.path || details.pattern || details.url) && <dl>
        {details.cwd && <><dt>工作目录</dt><dd>{details.cwd}</dd></>}
        {details.path && <><dt>文件 / 路径</dt><dd>{filePath ? <FileReferenceLink href={filePath} literal>{details.path}</FileReferenceLink> : details.path}</dd></>}
        {details.pattern && <><dt>查找条件</dt><dd>{details.pattern}</dd></>}
        {details.url && <><dt>目标网页</dt><dd>{webHref ? <a href={webHref} target="_blank" rel="noopener noreferrer">{details.url}</a> : details.url}</dd></>}
      </dl>}
      {locations.length > 0 && <section><header><small>关联位置{details.locationsTruncated ? " · 仅前 32 处" : ""}</small></header>
        <ul>{locations.map((location, index) => <li key={index}>{fileLocations
          ? <FileReferenceLink href={locationLabel(location)} literal>{locationLabel(location)}</FileReferenceLink>
          : <code>{locationLabel(location)}</code>}</li>)}</ul>
      </section>}
      {tool.childMessagesTruncated && <small>仅展示最近 20 条子任务回复</small>}
      {(tool.childMessagesTruncated || childReplies.some(message => message.truncated)) && <ChildReplyHistory client={client} taskId={taskId} runId={runId} itemId={id} />}
      {childReplies.map((message, index) => <section key={message.id} data-kb-history-anchor={childReplyAnchor(id, message.id)}><header><small>子任务回复{message.truncated ? " · 仅保留末尾 16,000 字符" : ""}</small><CopyText text={message.text} label="复制子任务回复" /></header><StreamingConversationMarkdown text={message.text} streaming={tool.status === "running" && index === childReplies.length - 1} immediate={index === childReplies.length - 1} /></section>)}
      {details.plannedWaitMs === undefined && (!tool.childOutput || tool.output !== tool.childOutput) && <section>
        {tool.output ? <ToolTextOutput label="工具输出" text={tool.output} note={tool.outputTruncated ? " · 仅保留末尾 16,000 字符" : ""}
          quoteContext={"工具输出快照\n" + JSON.stringify({ 任务: taskId, 轮次: runId, 工具: tool.name, 调用: id, 状态: tool.status,
            命令: details.command, 工作目录: details.cwd, 文件: details.path, 退出码: details.exitCode,
            输出范围: tool.outputTruncated ? "仅末尾片段，不是完整日志" : "当前已加载输出，不保证完整" })} /> : <small>{["running", "inProgress"].includes(tool.status) ? "等待工具返回输出…" : "未返回文本输出"}</small>}
        {tool.outputTruncated && <ToolOutputHistory key={JSON.stringify([taskId, runId, id])} client={client} taskId={taskId} runId={runId} itemId={id} />}
      </section>}
    </div>}
  </details>;
});

const QueuedPromptPreview = memo(function QueuedPromptPreview({ input, taskId, runId, client, position }: {
  input: RunInputReceipt; taskId: string; runId?: string; client: ReturnType<typeof createLocalSessionClient>; position: number;
}) {
  const [open, setOpen] = useConversationExpansion(client, taskId, JSON.stringify([runId, "queued-input", input.requestId]), false);
  return <details className="kb-queued-prompt" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary title={open ? "收起补充正文" : "展开补充正文及附件"}><small>{position}</small>
      <span>{open ? "收起补充正文" : input.text || "仅附件"}</span>
      {!!input.attachmentIds?.length && <small>{input.attachmentIds.length} 附件</small>}</summary>
    {open && <div><p className="kb-stream-text">{input.text}</p><MemoAttachmentHistory taskId={taskId} ids={input.attachmentIds} client={client} /></div>}
  </details>;
});

const InputMessage = memo(function InputMessage({ input, taskId, client, queueAgent, cancelled = false, started = false, runId, canWithdraw = false, recordInput, restoreDraft, queuePosition, focusComposer }: {
  input: RunInputReceipt; taskId: string; client: ReturnType<typeof createLocalSessionClient>; queueAgent?: "Claude" | "OpenCode"; started?: boolean;
  cancelled?: boolean;
  runId?: string; canWithdraw?: boolean; recordInput?: (input: RunInputReceipt) => void;
  restoreDraft?: (input: RunInputReceipt, focus: boolean) => boolean;
  queuePosition?: number;
  focusComposer?: () => void;
}) {
  const [withdrawal, setWithdrawal] = useState("");
  const withdrawalReceipt = useWithdrawalReceipt(client, JSON.stringify([taskId, runId, input.requestId]));
  const withdrawalUnknown = withdrawalReceipt.value === "unknown";
  const withdrawalPending = withdrawalUnknown && ["queued", "unconfirmed"].includes(input.status);
  const withdrawalNote = withdrawal || (withdrawalUnknown ? "撤回未确认，请等待状态回读；不会自动重试" : withdrawalReceipt.value === "sending" ? "正在撤回…" : "");
  const [restoration, setRestoration] = useState("");
  const verification = useRef<{ controller: AbortController; timer: number } | null>(null);
  useEffect(() => {
    setWithdrawal("");
    return () => {
      if (verification.current) {
        window.clearTimeout(verification.current.timer); verification.current.controller.abort(); verification.current = null;
      }
    };
  }, [client, taskId, runId, input.requestId, input.status]);
  function restore(input: RunInputReceipt, origin: Element | null) {
    if (!restoreDraft) return;
    const restored = restoreDraft(input, !!origin?.isConnected && document.activeElement === origin);
    setRestoration(restored ? "已放回输入区，请修改后手动发送" : "输入区已有草稿或附件，未覆盖；整理后可再取回编辑");
  }
  async function withdraw(edit = false) {
    if (!canWithdraw || started || input.status !== "queued" || !runId || !recordInput || withdrawalReceipt.get()) return;
    withdrawalReceipt.set("sending"); setWithdrawal("正在撤回…");
    const origin = document.activeElement;
    try {
      const receipt = await client.cancelRunInput(taskId, runId, input.requestId);
      if (withdrawalReceipt.get() === "settled") return; // A readback already resolved this action.
      if (receipt.requestId !== input.requestId || receipt.expectedTurnId !== input.expectedTurnId || receipt.text !== input.text
        || JSON.stringify(receipt.attachmentIds || []) !== JSON.stringify(input.attachmentIds || [])) throw Error("撤回回执不匹配");
      const stillWaiting = withdrawalReceipt.get() === "sending";
      const keepFocus = !!origin?.isConnected && document.activeElement === origin;
      recordInput(receipt);
      withdrawalReceipt.set(["cancelled", "delivered", "rejected"].includes(receipt.status) ? "settled" : "unknown");
      if (edit && receipt.status === "cancelled" && stillWaiting) restore(receipt, origin);
      else setWithdrawal(edit && receipt.status !== "cancelled" ? "未确认撤回，未放回输入区；请核验本条状态" : "");
      if (!edit && receipt.status === "cancelled" && keepFocus && stillWaiting) focusComposer?.();
    } catch {
      if (withdrawalReceipt.get() === "settled") return;
      withdrawalReceipt.set("unknown");
      setWithdrawal("撤回未确认，请等待状态回读；不会自动重试");
    }
  }
  async function verifyWithdrawal() {
    if (!withdrawalPending || !runId || !recordInput || verification.current) return;
    const controller = new AbortController(), scope = client.draftScope?.();
    const flight = { controller, timer: 0 };
    flight.timer = window.setTimeout(() => {
      if (verification.current !== flight) return;
      controller.abort(); verification.current = null;
      setWithdrawal("核验撤回超时，请稍后再核验；不会重复撤回或发送。");
    }, 10000);
    verification.current = flight; setWithdrawal("正在核验撤回…");
    try {
      const run = await client.taskRun(taskId, runId, controller.signal);
      if (verification.current !== flight || controller.signal.aborted || scope !== client.draftScope?.()) return;
      const receipt = run.inputs?.[input.requestId];
      if (run.id !== runId || run.taskId !== taskId || !receipt || !sameInputRequest(input, receipt)
        || !["cancelled", "delivered", "rejected"].includes(receipt.status)) {
        setWithdrawal("尚未确认撤回，请稍后再核验；不会重复撤回或发送。"); return;
      }
      recordInput(receipt); withdrawalReceipt.set("settled"); setWithdrawal("");
    } catch {
      if (verification.current === flight && !controller.signal.aborted && scope === client.draftScope?.())
        setWithdrawal("撤回状态暂不可读，请稍后再核验；不会重复撤回或发送。");
    } finally {
      window.clearTimeout(flight.timer);
      if (verification.current === flight) verification.current = null;
    }
  }
  return <article className={queuePosition ? "kb-message user kb-queued-input" : "kb-message user"} data-kb-user-prompt="true" tabIndex={-1} data-kb-history-anchor={"input:" + input.requestId}>
    {queuePosition ? <QueuedPromptPreview input={input} taskId={taskId} runId={runId} client={client} position={queuePosition} />
      : <>{input.status !== "unconfirmed" && <header><small>你</small><ReusePrompt text={input.text} /></header>}
        <p className="kb-stream-text">{input.text}</p></>}
    {!queuePosition && <small role="status">{input.status === "queued"
      ? started ? `已提交 · 等待 ${queueAgent || "Agent"} 确认接收` : "已排队 · 当前回答结束后接着处理"
      : input.status === "delivered" ? queueAgent ? `${queueAgent} 已接收 · 不代表执行完成` : "已追加本轮 · 已接收，不代表已执行完成"
      : input.status === "cancelled" ? `已撤回 · 未发送给 ${queueAgent || "Agent"}`
      : input.status === "rejected" ? "本轮未接收" : "投递待核验 · 不会重发"}</small>}
    {cancelled && queueAgent === "OpenCode" && input.status === "delivered" && <small role="status">停止后已接收的补充可能保留于 OpenCode 会话上下文，不代表已处理。</small>}
    {canWithdraw && !started && input.status === "queued" && <div className={queuePosition ? "kb-input-queue-actions" : undefined}>
      <button disabled={!!withdrawalReceipt.value} title="只撤回这条补充，不停止当前回答" onClick={() => void withdraw()}>撤回这条补充</button>
      {restoreDraft && <button disabled={!!withdrawalReceipt.value} title="确认撤回后取回正文及附件，不会自动重发" onClick={() => void withdraw(true)}>撤回并编辑</button>}
    </div>}
    {restoreDraft && input.status === "cancelled" && <button onClick={() => restore(input, document.activeElement)}>取回编辑</button>}
    {withdrawalNote && (input.status === "queued" || withdrawalPending) && <small role="status">{withdrawalNote}</small>}
    {withdrawalReceipt.value === "sending" && input.status === "queued" && <button type="button"
      title="只停止等待网络回执，不重复撤回、不停止当前任务"
      onClick={() => { withdrawalReceipt.set("unknown"); setWithdrawal("已停止等待撤回回执；操作可能已生效，请核验状态。"); }}>停止等待撤回回执</button>}
    {withdrawalPending && <button type="button" disabled={!!verification.current}
      title="只读取这条补充的已有回执，不重复撤回或发送" onClick={() => void verifyWithdrawal()}>{verification.current ? "正在核验撤回…" : "核验撤回状态"}</button>}
    {restoration && <small role="status">{restoration}</small>}
    {!queuePosition && <MemoAttachmentHistory taskId={taskId} ids={input.attachmentIds} client={client} />}
    {input.error && <small className="kb-inline-error">{input.error}</small>}
  </article>;
});

const RunningInput = memo(function RunningInput({ run, client, turnId, ended, awaitingApproval, composerTarget, synced, onComposerReady, showComposer, attachmentsEnabled, queueCapable, queueMode, queueLimit, withdrawEnabled, restoreEnabled, inputs, inlineInputs, recordInput }: {
  run: BoardRun; client: ReturnType<typeof createLocalSessionClient>; turnId?: string; ended: boolean; awaitingApproval: boolean;
  composerTarget?: HTMLElement | null; synced: boolean; onComposerReady?: () => void;
  showComposer: boolean; attachmentsEnabled: boolean; queueCapable: boolean; queueMode: boolean; queueLimit: number; withdrawEnabled: boolean; restoreEnabled: boolean; inputs: Record<string, RunInputReceipt>; inlineInputs: Set<string>; recordInput: (input: RunInputReceipt) => void;
}) {
  const sendShortcut = useSendShortcut(client, "mod-enter");
  const sendLabel = sendShortcut.mode === "enter" ? "Enter" : "⌘/Ctrl+Enter";
  const draft = useRunComposerDraft(client, run.taskId, !ended), runPending = pendingRecords(client);
  const key = JSON.stringify([run.taskId, run.id]);
  const { text } = draft;
  const [busy, setBusy] = useState(false);
  const [mentionBusy, setMentionBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkNote, setCheckNote] = useState("");
  const endedRef = useRef(ended || run.status === "unconfirmed"); endedRef.current = ended || run.status === "unconfirmed";
  const sending = useRef<string | undefined>(undefined);
  const readGeneration = useRef(0);
  const scope = client.draftScope?.();
  const identity = useRef({ client, key, scope });
  identity.current = { client, key, scope };
  useEffect(() => {
    sending.current = undefined; setBusy(false); setChecking(false); setCheckNote("");
    return () => { readGeneration.current++; };
  }, [client, key, scope]);
  const focused = useRef(false);
  const area = useRef<HTMLDivElement>(null);
  const unknown = !!draft.recoveryBlocked || !!draft.pending || !!draft.submission || Object.values(inputs).some(input => input.status === "unconfirmed");
  const queuedInputs = Object.values(inputs).filter(input => input.status === "queued");
  const waitingInputs = queuedInputs.filter(input => !inlineInputs.has(input.requestId));
  const [queueOpen, setQueueOpen] = useConversationExpansion(client, run.taskId, JSON.stringify([run.id, "input-queue"]), true);
  const queued = queuedInputs.length >= queueLimit;
  const confirmingQueued = queuedInputs.some(input => inlineInputs.has(input.requestId));
  // Keep the same draft surface while a submitted run waits for its native turn.
  // A visible composer is not permission to send, upload or read project files.
  const available = showComposer && (run.request.adapter === "codex-native" || queueCapable) && !ended
    && ["submitting", "queued", "running"].includes(run.status);
  const compactQueue = available && queueCapable && queueLimit > 1;
  const turnReady = synced && available && run.status === "running" && !!turnId && (run.request.adapter === "codex-native" || queueMode);
  useEffect(() => {
    if (!available) { focused.current = false; return; }
    if (!focused.current && composerTarget) { focused.current = true; onComposerReady?.(); }
  }, [available, composerTarget, onComposerReady]);
  const files = useTaskAttachments(run.taskId, "start:" + run.taskId, client, attachmentsEnabled && turnReady && !awaitingApproval && !unknown && !queued && !confirmingQueued && !busy);
  const ready = turnReady && !awaitingApproval && !unknown && !queued && !confirmingQueued && !busy && !files.busy && !files.unavailable && (attachmentsEnabled || !files.ids.length) && !mentionBusy && (!!text.trim() || files.files.length > 0);
  useEffect(() => {
    const pending = runPending.get(key) || (draft.pending?.runId === run.id ? draft.pending.receipt : undefined);
    const saved = pending && inputs[pending.requestId];
    if (pending && (!saved || !sameInputRequest(pending, saved))) { recordInput(pending); return; }
    if (!saved || saved.status === "unconfirmed") return;
    runPending.delete(key);
    if (sending.current === saved.requestId) { sending.current = undefined; setBusy(false); }
    if (acceptedInput(saved)) files.clear(saved.attachmentIds || []);
    draft.settle(run.id, saved);
  }, [run.id, inputs, draft.pending, recordInput]);
  async function send() {
    if (!ready || sending.current || !turnId) return;
    const request = { requestId: crypto.randomUUID(), expectedTurnId: turnId, text: text.trim(), ...(files.ids.length ? { attachmentIds: files.ids } : {}) };
    sending.current = request.requestId; setBusy(true); setCheckNote("");
    let receipt: RunInputReceipt = { ...request, status: "unconfirmed", error: "投递结果待核验，不会自动重发", createdAt: new Date().toISOString() };
    runPending.set(key, receipt); recordInput(receipt);
    if (!draft.hold(run.id, receipt)) {
      runPending.delete(key);
      recordInput({ ...receipt, status: "rejected", error: "草稿存储不可用，本次未发送；请复制输入后重试" });
      sending.current = undefined; setBusy(false); return;
    }
    try {
      const result = await client.appendRunInput(run.taskId, run.id, request);
      if (result.requestId !== request.requestId || result.expectedTurnId !== request.expectedTurnId || result.text !== request.text
        || JSON.stringify(result.attachmentIds || []) !== JSON.stringify(request.attachmentIds || [])
        || !["queued", "delivered", "rejected", "cancelled", "unconfirmed"].includes(result.status)) throw Error("追加回执与本次需求不一致，请核验投递");
      receipt = result;
    }
    catch (error) { receipt.error = error instanceof Error ? error.message : receipt.error; }
    // A native event or a readback may already have settled this request.
    if (client.draftScope?.() !== scope || runPending.get(key)?.requestId !== request.requestId) return;
    if (receipt.status === "unconfirmed") runPending.set(key, receipt); else runPending.delete(key);
    recordInput(receipt);
    if (acceptedInput(receipt)) files.clear(receipt.attachmentIds || []);
    draft.settle(run.id, receipt);
    if (sending.current === request.requestId) { sending.current = undefined; setBusy(false); }
  }
  async function verifyInput() {
    const pending = runPending.get(key) || (draft.pending?.runId === run.id ? draft.pending.receipt : undefined);
    if (!pending || checking) return;
    const generation = ++readGeneration.current, scope = client.draftScope?.();
    const currentRead = () => generation === readGeneration.current && identity.current.client === client && identity.current.key === key
      && identity.current.scope === scope && client.draftScope?.() === scope;
    setChecking(true); setCheckNote("");
    try {
      const result = await client.taskRun(run.taskId, run.id, AbortSignal.timeout(10000));
      if (!currentRead()) return;
      const receipt = result.inputs?.[pending.requestId];
      if (result.id !== run.id || result.taskId !== run.taskId || !receipt || receipt.requestId !== pending.requestId
        || receipt.expectedTurnId !== pending.expectedTurnId || receipt.text !== pending.text
        || JSON.stringify(receipt.attachmentIds || []) !== JSON.stringify(pending.attachmentIds || [])
        || !["queued", "delivered", "rejected", "cancelled"].includes(receipt.status)
        || receipt.status === "queued" && (endedRef.current || ["completed", "failed", "cancelled", "unconfirmed"].includes(result.status))) {
        setCheckNote("尚未确认追加结果，草稿保留；不会重新发送。"); return;
      }
      if (!draft.isPending(run.id, pending.requestId)) return;
      runPending.delete(key); recordInput(receipt);
      if (acceptedInput(receipt)) files.clear(receipt.attachmentIds || []);
      draft.settle(run.id, receipt);
      if (sending.current === pending.requestId) { sending.current = undefined; setBusy(false); }
      setCheckNote("已读取追加状态；未重新发送。");
    } catch {
      if (currentRead()) setCheckNote("追加状态暂不可读，请稍后重试；不会重新发送。");
    } finally {
      if (currentRead()) setChecking(false);
    }
  }
  const restoreState = useRef({ draft, files, composerTarget });
  restoreState.current = { draft, files, composerTarget };
  const focusComposer = useCallback(() => {
    (restoreState.current.composerTarget || area.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
  }, []);
  const restoreDraft = useCallback((input: RunInputReceipt, focus: boolean) => {
    const { draft, files, composerTarget } = restoreState.current;
    draft.settle(run.id, input);
    if (input.status !== "cancelled" || !files.canRestoreReferences(input.attachmentIds || []) || !draft.importUnsent(input.text)) return false;
    files.restoreReferences(input.attachmentIds || []);
    if (focus) (composerTarget || area.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
    return true;
  }, [run.id]);
  const composer = available && <div className="kb-running-composer" onPaste={files.onPaste} onDragOver={files.onDragOver} onDrop={files.onDrop}>
      {compactQueue && waitingInputs.length > 0 && <details className="kb-input-queue" aria-label="待处理补充" open={queueOpen} onToggle={event => setQueueOpen(event.currentTarget.open)}>
        <summary><span>待处理 {waitingInputs.length} 条</span><small>按顺序接着处理</small></summary>
        {queueOpen && <ol>{waitingInputs.map((input, index) => <li key={input.requestId}><InputMessage input={input} taskId={run.taskId} client={client}
          queuePosition={index + 1} queueAgent={run.request.adapter === "opencode-native" ? "OpenCode" : "Claude"}
          runId={run.id} canWithdraw={withdrawEnabled && synced && !ended} recordInput={recordInput} focusComposer={focusComposer} restoreDraft={restoreEnabled ? restoreDraft : undefined} /></li>)}</ol>}
      </details>}
      <ProjectMentionInput key={run.id} aria-label="运行中补充需求" data-kb-composer rows={2} maxLength={16000} value={text}
        positionScope={{ owner: client, key: JSON.stringify(["execution", run.taskId]) }}
        placeholder={!turnReady ? "可以先写补充需求；本轮连接就绪后由你发送…" : queueCapable ? "当前回答结束后接着处理；@ 引用工程文件…" : "不中断执行，追加到本轮；@ 引用工程文件…"} onValueChange={draft.setText} submit={() => void send()} sendMode={sendShortcut.mode}
        project={attachmentsEnabled ? { taskId: run.taskId, targetId: run.request.targetId, client } : undefined} add={files.addProjectFile}
        canMention={attachmentsEnabled && turnReady && !busy && !files.busy && !awaitingApproval && !unknown && !queued && !confirmingQueued && files.files.length < 8} onPendingChange={setMentionBusy} />
      {(attachmentsEnabled || files.items.length > 0) && <AttachmentPicker value={files} disabled={!turnReady || busy || mentionBusy || awaitingApproval || unknown || queued || confirmingQueued}
        addDisabled={!attachmentsEnabled} project={attachmentsEnabled ? { taskId: run.taskId, targetId: run.request.targetId, client } : undefined} />}
      {!attachmentsEnabled && files.items.length > 0 && <small role="status">当前连接不支持附件；草稿仍保留，请移除附件或恢复支持后再发送。</small>}
      {draft.pending?.runId === run.id && <div className="kb-composer-bottom"><small role="status">追加结果待核验，草稿已保留；停止等待不会取消任务。</small>
        {busy && <button type="button" onClick={() => { sending.current = undefined; setBusy(false); }}>停止等待追加回执</button>}
        <button type="button" data-kb-input-readback disabled={checking} onClick={() => void verifyInput()}>{checking ? "正在核验追加…" : "只读核验追加"}</button></div>}
      {checkNote && <small role="status">{checkNote}</small>}
      <div className="kb-composer-bottom kb-compose-submitbar"><small title={queueCapable ? "停止执行也会取消尚未开始的补充；沿用本轮模型与权限" : undefined}>{!turnReady ? "正在同步本轮状态，可先编辑草稿…" : awaitingApproval ? "先处理上方确认，再追加需求" : unknown ? "有补充待核验，请先等本轮结果" : confirmingQueued ? "正在确认上一条补充，可继续写草稿" : queueLimit > 1 && queuedInputs.length ? `已排队 ${queuedInputs.length}/${queueLimit} · ${queued ? "可继续写草稿" : "按顺序处理"}` : queued ? `等待 ${run.request.adapter === "opencode-native" ? "OpenCode" : "Claude"} 接收，可继续写草稿` : queueCapable ? `沿用模型与权限 · ${sendLabel} 接着处理` : `沿用本轮模型与权限 · ${sendLabel} 追加`}</small><SendShortcutSelect value={sendShortcut} />
        <button className="kb-primary" disabled={!ready} onClick={() => void send()}>{busy ? "提交中…" : queueCapable ? "接着处理" : "追加到本轮"}</button></div>
    </div>;
  return <div ref={area} className="kb-run-inputs">
    {Object.values(inputs).filter(input => !inlineInputs.has(input.requestId) && !(compactQueue && input.status === "queued")).map(input => <InputMessage key={input.requestId} input={input} taskId={run.taskId} client={client} queueAgent={run.request.adapter === "opencode-native" ? "OpenCode" : run.request.adapter === "claude-native" ? "Claude" : undefined}
      cancelled={run.status === "cancelled"} runId={run.id} canWithdraw={withdrawEnabled && synced && !ended} recordInput={recordInput} restoreDraft={restoreEnabled ? restoreDraft : undefined} />)}
    {!available && draft.pending?.runId === run.id && <div className="kb-composer-bottom"><small role="status">补充结果待核验；草稿保留，不会自动重发。</small>
      <button type="button" data-kb-input-readback disabled={checking} onClick={() => void verifyInput()}>{checking ? "正在核验追加…" : "只读核验追加"}</button></div>}
    {!available && checkNote && <small role="status">{checkNote}</small>}
    {composerTarget === undefined ? composer : composerTarget && createPortal(composer, composerTarget)}
  </div>;
});

const ChangedFiles = memo(function ChangedFiles({ changes, showMissing = false }: { changes: FileChange[]; showMissing?: boolean }) {
  const kinds: Record<string, string> = { add: "新增", update: "修改", delete: "删除" };
  return <div className="kb-changed-files">{changes.map((file, i) => {
    const title = <>{kinds[file.kind] || file.kind} · {file.kind === "delete" ? file.path : <>
      {file.movePath && <>{file.path} → </>}<FileReferenceLink href={file.movePath || file.path} literal>{file.movePath || file.path}</FileReferenceLink>
    </>}{file.diffTruncated && <small> · 差异已截断</small>}</>;
    return showMissing && !file.diff ? <div key={file.path + i}>{title}<small> · 未提供修改前后差异，可查看当前文件</small></div>
      : <DiffBlock key={file.path + i} title={title} diff={file.diff} />;
  })}</div>;
});

const FileStep = memo(function FileStep({ id, file }: { id: string; file: RunStreamState["files"][string] }) {
  return <section className="kb-file-step" aria-label="文件改动" data-kb-history-anchor={"file:" + id}>
    {file.source === "qoder-reported" ? <><small>{file.changes[0]?.kind === "write" ? "CLI 报告写入完成 · 未回读文件，写入内容见审批" : "CLI 报告修改完成 · 未回读文件，修改片段见审批"}</small>
      <div>{file.changes.map((change, index) => <FileReferenceLink key={change.path + index} href={change.path} literal>{change.path}</FileReferenceLink>)}</div></>
      : <><small>{file.source === "opencode-reported" ? "OpenCode 报告修改完成 · 未回读磁盘" : (labels[file.status] || file.status) + " · " + file.changes.length + " 个文件" + (file.source === "command-patch" ? " · 终端补丁" : "")}</small><ChangedFiles changes={file.changes} showMissing={file.source === "opencode-reported"} /></>}
  </section>;
});

function editToolPreview(details: string) {
  try {
    const value = JSON.parse(details), input = value?.input;
    if (value?.tool !== "Edit" || !input || typeof input.file_path !== "string"
      || typeof input.old_string !== "string" || typeof input.new_string !== "string") return null;
    return { path: input.file_path, before: input.old_string, after: input.new_string,
      replaceAll: input.replace_all === true };
  } catch { return null; }
}

function writeToolPreview(details: string) {
  try {
    const value = JSON.parse(details), input = value?.input;
    if (value?.tool !== "Write" || !input || typeof input.file_path !== "string" || typeof input.content !== "string") return null;
    return { path: input.file_path, content: input.content };
  } catch { return null; }
}

function webToolPreview(details: string) {
  try {
    const value = JSON.parse(details), input = value?.input;
    if (value?.tool === "WebFetch" && typeof input?.url === "string" && input.url.trim()
      && typeof input.prompt === "string" && input.prompt.trim()) {
      return { title: "网页读取需要你确认", fields: [{ label: "目标网址", value: input.url }, { label: "提取要求", value: input.prompt }] };
    }
    if (value?.tool !== "WebSearch" || typeof input?.query !== "string" || !input.query.trim()) return null;
    const fields: { label: string; value: string }[] = [{ label: "搜索词", value: input.query }];
    for (const [key, label] of [["allowed_domains", "仅搜索域名"], ["blocked_domains", "排除域名"]] as const) {
      const domains = input[key];
      if (domains === undefined) continue;
      if (!Array.isArray(domains) || domains.some(domain => typeof domain !== "string" || !domain.trim())) return null;
      if (domains.length) fields.push({ label, value: domains.join("\n") });
    }
    return { title: "网页搜索需要你确认", fields };
  } catch { return null; }
}

function subtaskMessagePreview(details: string) {
  try {
    const value = JSON.parse(details), input = value?.input;
    if (value?.tool !== "SendMessage" || typeof input?.to !== "string" || !input.to.trim()
      || typeof input.message !== "string" || !input.message.trim()) return null;
    return { target: input.to, message: input.message,
      summary: typeof input.summary === "string" ? input.summary : "" };
  } catch { return null; }
}

function ApprovalDiffPages({ run, id, client, feedback, path, projectLabel, live, editing, canStartFeedback, onEditingChange, draft, saveReview }: { run: TimelineRun; id: string; client: ReturnType<typeof createLocalSessionClient>; feedback?: (text: string, adapter: string, target: string) => string | undefined; path: string; projectLabel: string; live: boolean; editing: boolean; canStartFeedback: boolean; onEditingChange: (editing: boolean) => void; draft: ApprovalDraft; saveReview: (source: string, review: DiffReview | undefined) => void }) {
  const [page, setPage] = useState<ApprovalPage | undefined>(draft.page);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const previous = useRef<number[]>([]);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<{ matchOffset: number; query: string; before: string; match: string; after: string }>();
  const [notFound, setNotFound] = useState(false);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!live && pending.current) { pending.current.abort(); pending.current = null; setBusy(false); }
  }, [live]);
  async function read(offset: number, direction?: "next" | "previous") {
    if (!live || editing || pending.current) return;
    const controller = new AbortController(); pending.current = controller; setBusy(true); setError("");
    try {
      const result = await client.approvalDiff(run.taskId, run.id, id, offset, controller.signal);
      if (!controller.signal.aborted) {
        if (direction === "next" && page) previous.current.push(page.offset);
        if (direction === "previous") previous.current.pop();
        setPage(result);
        setFound(undefined); setNotFound(false);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "差异暂不可读，请重新核验");
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  }
  async function search(start: number) {
    if (!live || editing || pending.current || !query.trim()) return;
    const controller = new AbortController(); pending.current = controller; setBusy(true); setError(""); setNotFound(false);
    try {
      const result = await client.searchApprovalDiff(run.taskId, run.id, id, query, start, controller.signal);
      if (controller.signal.aborted) return;
      if (result.matchOffset === null || result.pageOffset === null) {
        setFound(undefined); setNotFound(true); return;
      }
      const next = await client.approvalDiff(run.taskId, run.id, id, result.pageOffset, controller.signal);
      if (controller.signal.aborted) return;
      if (page && page.offset !== next.offset) previous.current.push(page.offset);
      setPage(next);
      setFound({ matchOffset: result.matchOffset, query, before: result.before || "", match: result.match || query, after: result.after || "" });
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "差异搜索暂不可用");
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  }
  return <section aria-label="完整拟修改差异">
    {!page ? <button type="button" disabled={busy || !live || editing} onClick={() => void read(0)}>分页查看完整差异</button> : <>
      <div role="search" aria-label="搜索完整拟修改差异">
        <input aria-label="搜索完整拟修改差异" placeholder="搜索完整差异，区分大小写" value={query} maxLength={200} disabled={busy || !live || editing}
          onChange={event => { setQuery(event.target.value); setFound(undefined); setNotFound(false); }}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); if (!event.nativeEvent.isComposing && event.keyCode !== 229) void search(0); } }} />
        <button type="button" disabled={busy || !live || editing || !query.trim()} onClick={() => void search(0)}>搜索完整差异</button>
        <button type="button" disabled={busy || !live || editing || !found || found.query !== query} onClick={() => found && void search(found.matchOffset + Array.from(found.query).length)}>查找下一处</button>
        {found && <small role="status">找到：{found.before}<mark>{found.match}</mark>{found.after}</small>}
        {notFound && <small role="status">没有更多匹配，区分大小写</small>}
      </div>
      <small>原生差异 · 字符 {page.offset + 1}–{page.nextOffset ?? page.total} / {page.total}；{live ? "审批前预览" : "已加载的历史快照，不代表文件当前状态"}</small>
      {page.startsMidLine !== false || page.endsMidLine !== false ? <>
        <small>页边界未确认或包含截断的超长行，按原文展示，不推断行类型。</small><pre className="kb-approval-raw">{page.text}</pre>
      </> : <CodeDiff key={page.offset} diff={page.text} copyLabel="复制本页差异" hunkContext={page.hunkContext}
        feedback={feedback && ((!busy && live && canStartFeedback) || !!draft.reviews.page) ? value => feedback(formatProposedDiffFeedback(value, path, projectLabel), run.request.adapter, run.request.targetId) : undefined}
        initialReview={draft.reviews.page} onReviewChange={value => saveReview("page", value)}
        onFeedbackEditingChange={value => { if (value) draft.page = page; else if (!draft.reviews.page) draft.page = undefined; onEditingChange(value); }}
        revealLine={found ? Array.from(page.text).slice(0, Math.max(0, found.matchOffset - page.offset)).filter(char => char === "\n").length : undefined} />}
      <button type="button" disabled={busy || !live || editing || !previous.current.length} onClick={() => void read(previous.current[previous.current.length - 1]!, "previous")}>上一页差异</button>
      <button type="button" disabled={busy || !live || editing || page.nextOffset === null} onClick={() => page.nextOffset !== null && void read(page.nextOffset, "next")}>下一页差异</button>
    </>}
    {busy && <small role="status">正在读取差异…</small>}
    {error && <small role="alert">{error}</small>}
  </section>;
}

function isOpenCodeCommand(details: string, command: string) {
  try {
    const value = JSON.parse(details);
    return !!command && value?.permission === "bash" && value?.metadata?.command === command;
  } catch { return false; }
}

const ApprovalCard = memo(function ApprovalCard({ id, approval, run, client, ended, synced, feedback, canStartFeedback, projectLabel, reread, reading }: {
  id: string; approval: Approval; run: TimelineRun; client: ReturnType<typeof createLocalSessionClient>; ended: boolean; synced: boolean;
  feedback?: (text: string, adapter: string, target: string) => string | undefined; canStartFeedback: boolean; projectLabel: string;
  reread?: () => void; reading: boolean;
}) {
  const key = JSON.stringify([run.taskId, run.id, id]), receiptRecord = useApprovalReceipt(client, key);
  const drafts = approvalDrafts(client);
  const [savedDraft] = useState<ApprovalDraft>(() => drafts.get(key) || { reviews: {} });
  function saveReview(source: string, review: DiffReview | undefined) {
    if (review) { savedDraft.reviews[source] = review; drafts.set(key, savedDraft); protectApprovalDraft(savedDraft, true); }
    else { delete savedDraft.reviews[source]; if (!Object.keys(savedDraft.reviews).length) { drafts.delete(key); protectApprovalDraft(savedDraft, false); } }
  }
  const [waiting, setWaiting] = useState(false);
  const localStatus = waiting ? "提交中…" : receiptRecord.value?.label || "";
  const [error, setError] = useState("");
  const [editingFeedback, setEditingFeedback] = useState<string[]>(() => Object.keys(savedDraft.reviews));
  const [sessionConfirm, setSessionConfirm] = useState(false);
  const sessionButton = useRef<HTMLButtonElement>(null);
  function updateEditingFeedback(source: string, editing: boolean) {
    setEditingFeedback(old => editing ? old.includes(source) ? old : [...old, source] : old.filter(item => item !== source));
  }
  const sent = useRef(false);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(deadline.current), []);
  const available = !ended && approval.status === "pending" && !localStatus;
  const plan = approval.type === "plan";
  const turnNetwork = run.request.adapter === "codex-native" && approval.type === "turn-network";
  const turnPermissions = run.request.adapter === "codex-native" && approval.type === "turn-permissions";
  const commandChoices = run.request.adapter === "codex-native" && approval.type === "command" ? approval.commandApprovalChoices : undefined;
  const sessionChoice = commandChoices?.includes("accept-session") && !approval.detailsIncomplete;
  const permissionView = turnPermissions && !approval.detailsIncomplete ? turnPermissionView(approval.details || "") : undefined;
  const fileTool = ["qoder-native", "claude-native"].includes(run.request.adapter) && approval.type === "tool";
  const edit = fileTool ? editToolPreview(approval.details || "") : null;
  const write = fileTool ? writeToolPreview(approval.details || "") : null;
  const web = run.request.adapter === "claude-native" && approval.type === "tool" && !approval.detailsIncomplete
    ? webToolPreview(approval.details || "") : null;
  const subtaskMessage = run.request.adapter === "claude-native" && approval.type === "tool" && !approval.detailsIncomplete
    ? subtaskMessagePreview(approval.details || "") : null;
  const proposed = run.request.adapter === "opencode-native" && approval.type === "tool"
    ? approval.changes.filter(change => change.kind === "proposed" && !!change.diff) : [];
  const openCodeCommand = run.request.adapter === "opencode-native" && approval.type === "tool"
    && isOpenCodeCommand(approval.details || "", approval.command);
  const needsVerification = !ended && !["sent", "expired"].includes(approval.status)
    && (!receiptRecord.value || receiptRecord.value.label === "投递结果待核验")
    && (approval.status === "unconfirmed" || receiptRecord.value?.label === "投递结果待核验");
  const attention = useAttentionItem(available || needsVerification, needsVerification ? "审批待核验" : plan ? "计划确认" : "执行确认");
  const known = turnPermissions ? !!permissionView : plan ? !!approval.details?.trim() : approval.type === "command" ? !!approval.command.trim() : !!(approval.changes.length || approval.grantRoot || approval.details);
  const previousDecision = approval.status === "unconfirmed" ? approval.decision : receiptRecord.value?.decision;
  const retryDecision = !ended && run.status === "running" && run.request.adapter === "opencode-native"
    && (approval.status === "unconfirmed" || approval.status === "pending" && receiptRecord.value?.label === "投递结果待核验")
    && (!receiptRecord.value || receiptRecord.value.label === "投递结果待核验")
    && (previousDecision === "accept" || previousDecision === "decline") ? previousDecision : null;
  async function answer(decision: "accept" | "decline" | "allow-turn-network" | "allow-turn-permissions" | "accept-session" | "cancel", retry = false) {
    if (!synced || editingFeedback.length || (retry ? waiting || retryDecision !== decision : !available || sent.current || receiptRecord.get())) return;
    if (decision === "accept-session" && (!sessionChoice || !known || !sessionConfirm) || decision === "cancel" && !commandChoices?.includes("cancel")) return;
    sent.current = true; setWaiting(true); setError("");
    receiptRecord.set({ label: "投递结果待核验", decision });
    deadline.current = setTimeout(() => setWaiting(false), 15000);
    try {
      const receipt = await client.respondApproval(run.taskId, run.id, id, decision, ...(retry ? [true] as const : []));
      const label = receipt.approvalId !== undefined && receipt.approvalId !== id ? "投递结果待核验"
        : receipt.status === "expired" ? (receipt.reason || "此确认已失效，操作未授权")
        : receipt.status !== "sent" || receipt.decision !== decision ? "投递结果待核验" : plan ? (decision === "accept" ? "计划确认已发送，未授权执行" : "暂不确认已发送，未授权执行")
        : decision === "accept-session" ? "已发送本会话允许，等待执行回读" : decision === "cancel" ? "已发送拒绝并停止，等待执行回读"
        : decision === "allow-turn-permissions" ? "已发送本轮权限允许，等待执行回读" : decision === "allow-turn-network" ? "已发送本轮联网允许，等待执行回读" : decision === "accept" ? "已发送本次允许，等待执行回读" : "已发送拒绝，等待执行回读";
      receiptRecord.set({ label, decision }); setWaiting(false);
    } catch (e) {
      setWaiting(false);
      setError(e instanceof Error ? e.message : "确认结果未读到，不会自动重发");
    } finally {
      clearTimeout(deadline.current); deadline.current = undefined;
    }
  }
  const result = approval.status === "sent" ? (plan ? (approval.decision === "accept" ? "已确认计划，未执行" : "计划暂未确认") : approval.decision === "accept-session" ? "已发送本会话允许" : approval.decision === "cancel" ? "已发送拒绝并停止请求" : approval.decision === "allow-turn-permissions" ? "已发送本轮权限允许" : approval.decision === "allow-turn-network" ? "已发送本轮联网允许" : approval.decision === "accept" ? "已发送本次允许" : "已发送拒绝")
    : ended ? "此轮已结束" : approval.status === "expired" ? (localStatus || "此确认已失效，操作未授权") : approval.status === "unconfirmed" ? "投递结果待核验" : localStatus;
  return <section ref={attention} tabIndex={-1} className="kb-approval" aria-label={plan ? "计划确认" : "执行确认"} onKeyDown={event => {
    if (sessionConfirm && !event.defaultPrevented && event.key === "Escape" && isPlainKey(event) && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) { setSessionConfirm(false); sessionButton.current?.focus({ preventScroll: true }); }
    }
  }}>
    <strong>{plan ? "计划待你确认" : turnPermissions ? "文件及相关权限需要你确认" : turnNetwork ? "联网权限需要你确认" : approval.type === "command" || openCodeCommand ? "命令需要你确认" : subtaskMessage ? "恢复子任务需要你确认" : web ? web.title : approval.type === "tool" ? "工具需要你确认" : "文件修改需要你确认"}</strong>
    {approval.reason && <p>{approval.reason}</p>}
    {approval.command && <pre>{approval.command}</pre>}
    {turnNetwork && <p>{approval.details}</p>}
    {turnPermissions && <>
      {permissionView ? <div className="kb-permission-scope">
        {permissionView.read.length > 0 && <div role="group" aria-label="读取范围"><small>读取范围</small>{permissionView.read.map((path, index) => <code key={index}><bdi>{path}</bdi></code>)}</div>}
        {permissionView.write.length > 0 && <div role="group" aria-label="写入范围"><small>写入范围</small>{permissionView.write.map((path, index) => <code key={index}><bdi>{path}</bdi></code>)}</div>}
        <small>{permissionView.network ? "联网：申请本轮联网" : "联网：本次未申请"}</small>
        <small>目录权限可能涵盖其下文件，请核对路径。</small>
      </div> : <small role="status">权限范围无法完整核对，请拒绝并在原端检查。</small>}
      <details><summary>查看原始权限请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details>
    </>}
    {approval.type === "tool" && approval.details && (openCodeCommand ?
      <details><summary>查看工具请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details> : proposed.length ?
      <details><summary>{approval.detailsIncomplete ? "查看工具请求摘要" : "查看工具请求"}</summary><pre className="kb-approval-raw">{approval.details}</pre></details> : edit ? <>
      <small>文件：<code>{edit.path}</code> · {edit.replaceAll ? "替换全部匹配" : "替换一次"} · 仅展示替换片段，不代表完整文件</small>
      <section className="kb-approval-fragments" aria-label="代码差异"><div><small>修改前</small><pre>{edit.before}</pre></div>
        <div><small>修改后{edit.after ? "" : "（空）"}</small><pre>{edit.after}</pre></div></section>
      <details><summary>完整工具请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details>
    </> : write ? <>
      <small>文件：<code>{write.path}</code> · 可能覆盖已有文件，未读取原文件</small>
      <section className="kb-approval-fragments" aria-label="拟写入内容"><div><small>拟写入内容{write.content ? "" : "（空文件）"}</small><pre>{write.content}</pre></div></section>
      <details><summary>完整工具请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details>
    </> : subtaskMessage ? <>
      <div className="kb-permission-scope kb-tool-request" role="group" aria-label="子任务恢复请求">
        <div><small>目标子任务</small><code><bdi>{subtaskMessage.target}</bdi></code></div>
        {subtaskMessage.summary && <div><small>任务摘要</small><code><bdi>{subtaskMessage.summary}</bdi></code></div>}
        <div><small>补充要求</small><code><bdi>{subtaskMessage.message}</bdi></code></div>
      </div>
      <details><summary>完整工具请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details>
    </> : web ? <>
      <div className="kb-permission-scope kb-tool-request">{web.fields.map(field => <div key={field.label} role="group" aria-label={field.label}>
        <small>{field.label}</small><code><bdi>{field.value}</bdi></code>
      </div>)}</div>
      <details><summary>完整工具请求</summary><pre className="kb-approval-raw">{approval.details}</pre></details>
    </> : <pre>{approval.details}</pre>)}
    {approval.detailsIncomplete && <small>工具请求已简化或截断，不能视为完整请求</small>}
    {plan && approval.details && <>
      <StreamingConversationMarkdown text={approval.details} streaming={false} />
      <CopyText text={approval.details} label="复制计划" />
    </>}
    <small>目录：{approval.cwd}</small>
    {approval.grantRoot && <small>申请写入范围：{approval.grantRoot}</small>}
    {proposed.length ? <section aria-label="拟修改内容">
      <small>{available && synced ? "OpenCode 拟修改内容 · 尚待确认，以实际执行为准" : "OpenCode 拟修改历史快照 · 不代表文件当前状态"}</small>
      {proposed.map((change, index) => <div key={change.path + index}>
        <small>文件：<FileReferenceLink href={change.path} literal>{change.path}</FileReferenceLink>{change.diffTruncated && " · 差异已截断"}</small>
        <CodeDiff diff={change.diff} feedback={feedback && ((available && synced && canStartFeedback) || editingFeedback.includes("preview:" + index)) ? value => feedback(formatProposedDiffFeedback(value, change.path, projectLabel), run.request.adapter, run.request.targetId) : undefined}
          initialReview={savedDraft.reviews["preview:" + index]} onReviewChange={value => saveReview("preview:" + index, value)}
          onFeedbackEditingChange={value => updateEditingFeedback("preview:" + index, value)} />
      </div>)}
    </section> : <ChangedFiles changes={approval.changes} />}
    {((available && synced) || editingFeedback.includes("page")) && approval.fullDiffAvailable && run.request.adapter === "opencode-native" && proposed.length > 0 &&
      <ApprovalDiffPages key={key} run={run} id={id} client={client} path={proposed[0]!.path} projectLabel={projectLabel} feedback={proposed.length === 1 ? feedback : undefined}
        live={available && synced} editing={editingFeedback.length > 0} canStartFeedback={canStartFeedback} onEditingChange={value => updateEditingFeedback("page", value)} draft={savedDraft} saveReview={saveReview} />}
    {available ? <><p className="kb-approval-warning">{plan ? "确认只保留计划，不改工程。要实施，请在本轮结束后选择“工程编辑”并确认发送。" : subtaskMessage ? "仅向此子任务发送一次；收到新执行记录后才表示已恢复，不代表任务完成。后续工具仍按原权限确认。" : turnPermissions ? "允许后，本轮后续操作可使用上面列出的文件和联网权限；不会授予整个会话或永久权限。" : turnNetwork ? "允许后，本轮后续操作可能联网；不会授予整个会话或永久权限。" : sessionChoice ? "请核对以上操作。“允许本次”只响应当前请求；“本会话允许”需另外确认范围。两者均不保存永久规则。" : "本次允许可能放宽原工作区或网络限制。请核对以上操作；仅本次，不保存永久规则。"}</p>
      <div className="kb-approval-actions"><button className="kb-primary" disabled={!synced || !known || !!editingFeedback.length} onClick={() => void answer(turnPermissions ? "allow-turn-permissions" : turnNetwork ? "allow-turn-network" : "accept")}>{plan ? "确认计划，不执行" : turnPermissions ? "允许本轮所列权限" : turnNetwork ? "允许本轮联网" : subtaskMessage ? "确认恢复并发送" : "允许本次"}</button>
        {sessionChoice && <button ref={sessionButton} type="button" disabled={!synced || !known || !!editingFeedback.length} aria-expanded={sessionConfirm} onClick={() => setSessionConfirm(value => !value)}>本会话允许…</button>}
        <button disabled={!synced || !!editingFeedback.length} onClick={() => void answer("decline")}>{plan ? "暂不确认" : "拒绝"}</button>
        {commandChoices?.includes("cancel") && <button type="button" disabled={!synced || !!editingFeedback.length} title="拒绝当前命令并请求 Codex 中断本轮，不影响其他会话" onClick={() => void answer("cancel")}>拒绝并停止本轮</button>}</div>
      {sessionChoice && sessionConfirm && <div role="group" aria-label="确认本会话命令授权"><p className="kb-approval-warning">允许当前命令，并让 CLI 在同一会话审批缓存内免除后续相关确认；不是仅允许当前命令，不写入永久规则。范围由 Codex 管理，不等于所有命令均获批准，也不保证下一轮或重连后继续有效。</p>
        <div className="kb-approval-actions"><button type="button" disabled={!synced || !known || !!editingFeedback.length} onClick={() => void answer("accept-session")}>确认本会话允许</button>
          <button type="button" onClick={() => { setSessionConfirm(false); sessionButton.current?.focus({ preventScroll: true }); }}>取消</button></div></div>}
      {!!editingFeedback.length && <small role="status">请先将修改意见加入草稿或取消反馈，再处理确认。</small>}
      {!synced && <small role="status">{run.status === "unconfirmed" ? "本轮执行结果待核验，暂不能确认操作" : "正在同步本轮状态…"}</small>}
      {!known && <small>操作详情不完整，不能允许。</small>}</> : <small role="status">{result || localStatus}</small>}
    {!ended && approval.status !== "sent" && approval.status !== "expired" && !waiting
      && (approval.status === "unconfirmed" || receiptRecord.value?.label === "投递结果待核验") && reread &&
      <button type="button" disabled={reading} onClick={reread} title="只读取已有记录，不会重复发送确认">{reading ? "正在回读…" : "重新读取本轮记录"}</button>}
    {retryDecision && <button type="button" disabled={!synced || waiting} onClick={() => void answer(retryDecision, true)}
      title="只在原端仍等待同一个请求时，再提交上次的同一决定；不重新运行任务">{waiting ? "正在核对…" : retryDecision === "accept" ? "核对并重试本次允许" : "核对并重试拒绝"}</button>}
    {error && approval.status !== "sent" && <p role="alert" className="kb-inline-error">{error}</p>}
  </section>;
});

type TimelineChunkProps = {
  order: RunStreamState["order"]; state: RunStreamState; inputs: ReturnType<typeof mergeInputReceipts>;
  kinds: Set<RunStreamState["order"][number]["kind"]>;
  run: TimelineRun; client: ReturnType<typeof createLocalSessionClient>; complete: boolean; synced: boolean;
  subtaskStopEnabled: boolean; approvalFeedback?: (text: string, adapter: string, target: string) => string | undefined;
  approvalFeedbackEnabled: boolean; projectLabel?: string; reread?: () => void; reading: boolean;
};

// The order is append-only. Each stable fragment can skip React element creation
// while a different part of a long execution is streaming.
const TimelineChunk = memo(function TimelineChunk({ order, state, inputs, run, client, complete, synced, subtaskStopEnabled, approvalFeedback, approvalFeedbackEnabled, projectLabel, reread, reading }: TimelineChunkProps) {
  return <>{order.map(({ kind, id }) => {
    const key = kind + ":" + id;
    if (kind === "text") return <StreamText key={key} id={id} text={state.texts[id]!} streaming={!complete} immediate={!complete && id === state.activeTextId} />;
    if (kind === "summary") return <ProcessSummary key={key} id={id} summary={state.summaries[id]!} client={client} taskId={run.taskId} runId={run.id} ended={complete} synced={synced && run.status !== "unconfirmed"} />;
    if (kind === "tool") return <ToolStep key={key} id={id} tool={state.tools[id]!} client={client} taskId={run.taskId} runId={run.id} continuationSource={run} canStop={subtaskStopEnabled && run.request.adapter === "claude-native"} synced={synced} ended={complete} parentEnded={["completed", "failed", "cancelled"].includes(run.status)} />;
    if (kind === "file") return <FileStep key={key} id={id} file={state.files[id]!} />;
    if (kind === "approval") return <div key={key} data-kb-history-anchor={"approval:" + id}><ApprovalCard id={id} approval={state.approvals[id]!} run={run} client={client} ended={complete} synced={synced} feedback={approvalFeedback} canStartFeedback={approvalFeedbackEnabled} projectLabel={projectLabel || run.request.targetId} reread={reread} reading={reading} /></div>;
    if (kind === "question") return <div key={key} data-kb-history-anchor={"question:" + id}><MemoRunQuestion id={id} question={state.questions[id]!} run={run} client={client} ended={complete} synced={synced} reread={reread} reading={reading} /></div>;
    if (kind === "input") return inputs[id] ? <InputMessage key={key} input={inputs[id]} taskId={run.taskId} client={client} queueAgent={run.request.adapter === "opencode-native" ? "OpenCode" : run.request.adapter === "claude-native" ? "Claude" : undefined} cancelled={run.status === "cancelled"} started />
      : <small key={key} role="status">正在读取接续需求…</small>;
    return <small key={key} role="status" data-kb-history-anchor={"notice:" + id}>{state.notices[Number(id)]}</small>;
  })}</>;
}, (previous, next) => {
  if (previous.order.length !== next.order.length || previous.run !== next.run || previous.client !== next.client || previous.complete !== next.complete
    || previous.synced !== next.synced || previous.subtaskStopEnabled !== next.subtaskStopEnabled
    || previous.approvalFeedback !== next.approvalFeedback || previous.approvalFeedbackEnabled !== next.approvalFeedbackEnabled
    || previous.projectLabel !== next.projectLabel
    || ((next.kinds.has("approval") || next.kinds.has("question")) && (previous.reread !== next.reread || previous.reading !== next.reading))) return false;
  if (previous.order !== next.order && !previous.order.every((item, index) => item === next.order[index])) return false;
  const kinds = next.kinds, a = previous.state, b = next.state;
  if ((!kinds.has("text") || a.texts === b.texts && a.activeTextId === b.activeTextId)
    && (!kinds.has("summary") || a.summaries === b.summaries)
    && (!kinds.has("tool") || a.tools === b.tools)
    && (!kinds.has("file") || a.files === b.files)
    && (!kinds.has("approval") || a.approvals === b.approvals)
    && (!kinds.has("question") || a.questions === b.questions)
    && (!kinds.has("input") || previous.inputs === next.inputs)
    && (!kinds.has("notice") || a.notices === b.notices)) return true;
  return previous.order.every((item, index) => {
    if (item !== next.order[index]) return false;
    const { kind, id } = item;
    if (kind === "text") return previous.state.texts[id] === next.state.texts[id]
      && (previous.state.activeTextId === id) === (next.state.activeTextId === id);
    if (kind === "summary") return previous.state.summaries[id] === next.state.summaries[id];
    if (kind === "tool") return previous.state.tools[id] === next.state.tools[id];
    if (kind === "file") return previous.state.files[id] === next.state.files[id];
    if (kind === "approval") return previous.state.approvals[id] === next.state.approvals[id];
    if (kind === "question") return previous.state.questions[id] === next.state.questions[id];
    if (kind === "input") return previous.inputs[id] === next.inputs[id];
    return previous.state.notices[Number(id)] === next.state.notices[Number(id)];
  });
});

export const RunStream = memo(function RunStream({ run, client, composerTarget, interactive = true, onComposerReady, onEnded, showComposer = true, attachmentsEnabled = true, queueEnabled = false, queueLimit = 1, withdrawEnabled = false, subtaskStopEnabled = false, backgroundTaskRefreshEnabled = false, approvalFeedback, approvalFeedbackEnabled = true, projectLabel, navigateReading }: { run: BoardRun; client: ReturnType<typeof createLocalSessionClient>; composerTarget?: HTMLElement | null; interactive?: boolean; onComposerReady?: () => void; onEnded?: (runId: string) => void; showComposer?: boolean; attachmentsEnabled?: boolean; queueEnabled?: boolean; queueLimit?: number; withdrawEnabled?: boolean; subtaskStopEnabled?: boolean; backgroundTaskRefreshEnabled?: boolean; approvalFeedback?: (text: string, adapter: string, target: string) => string | undefined; approvalFeedbackEnabled?: boolean; projectLabel?: string; navigateReading?: () => void }) {
  const records = streamRecords(client), key = JSON.stringify([run.taskId, run.id]);
  const [snapshot, setSnapshot] = useState(() => ({ client, key, state: records.get(key) || EMPTY_RUN_STREAM }));
  const cachedState = snapshot.client === client && snapshot.key === key ? snapshot.state : records.get(key) || EMPTY_RUN_STREAM;
  const state = run.gatewayTaskId && cachedState.eventTaskId && run.gatewayTaskId !== cachedState.eventTaskId ? EMPTY_RUN_STREAM : cachedState;
  // An acknowledgement belongs to this status phase, not just the run ID.
  // On unconfirmed -> active, old approvals must stay disabled until the new
  // stream has replayed its current state, even before effects reconnect it.
  const replayPhase = ["completed", "failed", "cancelled", "unconfirmed"].includes(run.status) ? run.status : "active";
  const [synchronization, setSynchronization] = useState<{ client: object; key: string; phase: string }>();
  const synced = interactive && run.status !== "unconfirmed" && synchronization?.client === client && synchronization.key === key && synchronization.phase === replayPhase;
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const reread = useRef<(() => void) | undefined>(undefined);
  const rereadRecords = useCallback(() => reread.current?.(), []);
  const current = useRef(state);
  const runStatus = useRef(run.status);
  runStatus.current = run.status;
  // Queued -> running keeps the existing connection/editor. A terminal or
  // uncertain board update must read the tail even if the old stream stalled.
  const [inputSnapshot, setInputSnapshot] = useState(() => ({ client, key, inputs: inputRecords(client).get(key) || {} }));
  const localInputs = useMemo(() => inputSnapshot.client === client && inputSnapshot.key === key ? inputSnapshot.inputs : inputRecords(client).get(key) || {}, [client, key, inputSnapshot]);
  const recordInput = useCallback((receipt: RunInputReceipt) => {
    const records = inputRecords(client), inputs = mergeInputReceipts(records.get(key), { [receipt.requestId]: receipt }, undefined, false);
    rememberConversation(records, key, inputs);
    setInputSnapshot({ client, key, inputs });
  }, [client, key]);
  useEffect(() => {
    current.current = records.get(key) || EMPTY_RUN_STREAM;
    if (run.gatewayTaskId && current.current.eventTaskId && run.gatewayTaskId !== current.current.eventTaskId) {
      records.delete(key); current.current = EMPTY_RUN_STREAM;
    }
    setSnapshot({ client, key, state: current.current }); setError(""); setSynchronization(undefined);
    const buffer = createRunEventBuffer(current.current.sequence, run.gatewayTaskId || current.current.eventTaskId);
    let controller: AbortController;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let live = false;
    let offline = !navigator.onLine;
    const targetId = run.request.targetId;
    const editing = run.request.mode === "edit" && !run.request.operation;
    function flush() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      const pending = buffer.take();
      if (!pending.length) return;
      let diskChanged = false;
      current.current = applyRunEvents(current.current, pending, (event, state) => {
        const data = event.data;
        if (live && !run.request.operation && (editing && ["completed", "failed", "cancelled"].includes(event.type)
          || data.kind === "file-change" && ["completed", "failed"].includes(String(data.status))
          || data.kind === "tool" && ["completed", "error", "failed"].includes(String(data.status))
            && state.tools[String(data.itemId)]?.details?.kind === "edit")) diskChanged = true;
      });
      if (!disposed && diskChanged && targetId) projectDiskChanged(client, run.taskId, targetId);
      if (current.current.terminal) clearTimeout(watchdog);
      rememberConversation(records, key, current.current);
      if (!disposed) { setSnapshot({ client, key, state: current.current }); setError(""); }
    }
    function stop() { controller?.abort(); if (retry) clearTimeout(retry); clearTimeout(watchdog); }
    const active = () => ["submitting", "queued", "running"].includes(runStatus.current);
    // Every run gets an initial tail read. Only active work retries automatically;
    // interrupted history and unconfirmed runs remain available for manual replay.
    function reconnect() { if (active()) connect(); }
    function connect() {
      stop(); flush(); setSynchronization(undefined);
      live = false;
      if (document.hidden || disposed || current.current.terminal) { setReading(false); return; }
      setReading(true);
      controller = new AbortController();
      const signal = controller.signal;
      const activity = () => {
        if (disposed || signal.aborted || current.current.terminal) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          if (disposed || signal.aborted) return;
          controller.abort(); flush(); setSynchronization(undefined); setReading(false);
          if (!current.current.terminal && active()) {
            setError("实时过程暂不可读，正在回读已有记录…");
            retry = setTimeout(reconnect, 3000);
          } else if (!current.current.terminal) {
            setError("记录暂不可读，可手动回读；不会重新执行任务。");
          }
        }, 30000);
      };
      activity();
      void client.watchRun(run.taskId, run.id, current.current.sequence, event => {
        if (disposed || signal.aborted || current.current.terminal) return;
        const accepted = buffer.push(event);
        if (accepted === "gap") {
          // Never advance past missing records: flush the contiguous prefix and
          // reconnect read-only from that cursor before enabling confirmations.
          controller.abort(); clearTimeout(watchdog); flush(); setSynchronization(undefined); setReading(false);
          setError(active() ? "执行记录不连续，正在重新读取已有记录…" : "执行记录不连续，可手动回读；不会重新执行任务。");
          if (active()) retry = setTimeout(reconnect, 3000);
          return;
        }
        if (!accepted) return;
        // Reduce bursts once, not just their paints. Bound synchronous history replay;
        // approvals/questions/end markers still publish the preceding text immediately.
        if (buffer.count >= 256 || ["completed", "failed", "cancelled"].includes(event.type)
          || ["turn", "input-start", "input-state", "approval", "approval-resolved", "question", "question-resolved"].includes(String(event.data.kind))) {
          flush();
        } else if (!timer) timer = setTimeout(flush, 40);
      }, signal, () => {
        if (disposed || signal.aborted) return;
        // Publish resolved approvals and the sync flag together, without a stale frame.
        flush(); live = true;
        // One check after active replay catches writes missed while disconnected.
        if (editing && targetId && active()) projectDiskChanged(client, run.taskId, targetId);
        setError(""); setReading(false); setSynchronization({ client, key, phase: replayPhase });
      }, activity).then(() => {
        if (signal.aborted || disposed) return;
        clearTimeout(watchdog);
        flush(); setReading(false);
        if (current.current.terminal) return;
        setSynchronization(undefined);
        if (active()) {
          setError("实时过程暂不可读，正在回读已有记录…");
          retry = setTimeout(reconnect, 3000);
        } else {
          setError(runStatus.current === "unconfirmed" ? "执行结果仍待核验，可手动回读；不会重新执行任务。" : "本轮已结束，过程记录尚未读全；可重新读取。");
        }
      }).catch(() => {
        if (!signal.aborted && !disposed) {
          clearTimeout(watchdog);
          flush();
          setSynchronization(undefined); setReading(false);
          if (!current.current.terminal && active()) {
            setError("实时过程暂不可读，正在回读已有记录…");
            retry = setTimeout(reconnect, 3000); // Read-only replay, never resubmits a turn.
          } else if (!current.current.terminal) {
            setError("记录暂不可读，可手动回读；不会重新执行任务。");
          }
        }
      });
    }
    reread.current = connect;
    // Browser connectivity is only a hint: loopback services may still work
    // without Internet. Revalidate read-only instead of disabling local use.
    function disconnected() {
      offline = true;
      setError("网络连接发生变化，正在回读已有记录；不会重新执行任务。");
      connect();
    }
    function connected() { if (offline) { offline = false; connect(); } }
    connect();
    document.addEventListener("visibilitychange", connect);
    window.addEventListener("offline", disconnected);
    window.addEventListener("online", connected);
    return () => { disposed = true; reread.current = undefined; stop(); flush();
      document.removeEventListener("visibilitychange", connect);
      window.removeEventListener("offline", disconnected); window.removeEventListener("online", connected);
    };
  }, [run.id, run.taskId, run.gatewayTaskId, client, replayPhase]);
  const hasText = state.nonEmptyTextCount === undefined ? Object.values(state.texts).some(Boolean) : state.nonEmptyTextCount > 0;
  const hasSummary = useMemo(() => Object.values(state.summaries).some(summary => Object.values(summary.parts).some(Boolean)), [state.summaries]);
  const pendingQuestion = useMemo(() => Object.values(state.questions).some(question => question.status === "pending"), [state.questions]);
  const awaitingApproval = useMemo(() => [...Object.values(state.approvals), ...Object.values(state.questions)]
    .some(item => ["pending", "unconfirmed"].includes(item.status)), [state.approvals, state.questions]);
  const complete = state.terminal || ["completed", "failed", "cancelled"].includes(run.status);
  const recoverySequence = run.nativeRecovery?.sequence;
  useEffect(() => {
    // The transport ending does not prove the native process/task has ended.
    // Keep recovery controls available and never report an unknown run as stopped.
    if (complete && (!state.outcomeUnconfirmed || recoverySequence) && run.status !== "unconfirmed") onEnded?.(run.id);
  }, [complete, state.outcomeUnconfirmed, run.status, recoverySequence, onEnded, run.id]);
  const runtimeStatus = !complete && run.status !== "unconfirmed" ? state.runtimeStatus : undefined;
  const inputs = useMemo(() => mergeInputReceipts(run.inputs, localInputs, state.inputStates, complete), [run.inputs, localInputs, state.inputStates, complete]);
  const timelineCache = useRef<{ client: object; key: string; order: RunStreamState["order"];
    inputs: Set<string>; chunks: { order: RunStreamState["order"]; kinds: Set<RunStreamState["order"][number]["kind"]> }[] } | undefined>(undefined);
  const { chunks: timelineChunks, inputs: inlineInputs } = useMemo(() => {
    const prior = timelineCache.current;
    const old = prior?.order, order = state.order;
    // applyRunEvent only appends new order entries and preserves earlier entry identities.
    // A new run or a non-matching prefix must rebuild instead of reusing history.
    const append = prior?.client === client && prior.key === key && !!old && old.length <= order.length
      && (!old.length || old[0] === order[0] && old[old.length - 1] === order[old.length - 1]);
    const stable = append ? Math.floor(old.length / 32) : 0;
    const chunks = append ? prior.chunks.slice(0, stable) : [];
    let inputs = append ? prior.inputs : new Set<string>();
    for (let index = append ? old.length : 0; index < order.length; index++) {
      const item = order[index]!;
      if (item.kind === "input" && !inputs.has(item.id)) {
        if (append && inputs === prior.inputs) inputs = new Set(inputs);
        inputs.add(item.id);
      }
    }
    for (let start = stable * 32; start < order.length; start += 32) {
      const fragment = order.slice(start, start + 32);
      const kinds = new Set<RunStreamState["order"][number]["kind"]>();
      for (const item of fragment) kinds.add(item.kind);
      chunks.push({ order: fragment, kinds });
    }
    const result = { client, key, order, chunks, inputs };
    timelineCache.current = result;
    return result;
  }, [client, key, state.order]);
  const queueCapable = queueEnabled && ["claude-native", "opencode-native"].includes(run.request.adapter) && !run.request.commandId;
  const queueMode = queueCapable && state.inputMode === "queue";
  const timelineRun = useMemo<TimelineRun>(() => ({ id: run.id, taskId: run.taskId, status: run.status,
    request: { adapter: run.request.adapter, targetId: run.request.targetId } }),
  [run.id, run.taskId, run.status, run.request.adapter, run.request.targetId]);
  const model = state.model?.source + "-native" === run.request.adapter ? state.model : undefined;
  const trace = useMemo(() => runTraceSteps(state.order, state.tools), [state.order, state.tools]);
  return <ReferenceRun.Provider value={run.id}><div className="kb-run-stream" aria-label="原生执行过程">
    {state.continued !== undefined && <small>{state.continued ? "继续本卡原生会话" : "本卡独立原生会话"} · {run.request.adapter === "openclaw-native" ? "OpenClaw 外部权限" : state.mode === "review" ? "代码审查 · 只读" : state.mode === "compact" ? "整理上下文" : state.mode === "plan" ? "规划 · 只读" : ["workspace-write", "manual-edit"].includes(state.mode || "") ? "工程编辑" : "只读"}{state.effort ? " · 请求强度 " + state.effort : ""}{state.variant ? " · 请求变体 " + state.variant : ""}</small>}
    {model && <small className="kb-run-model" aria-label="本轮模型记录"
      title={(run.request.model ? "本轮请求：" + run.request.model + "。" : "") + (model.scope === "session" ? "名称来自 CLI 会话配置，不代表已收到模型回复。" : "名称来自本轮主对话的 CLI 回复记录；保留多个回复模型，不包含子任务。") + "模型别名可能不同，不代表上游身份校验。"}>
      {model.scope === "session" ? "CLI 会话模型：" : "CLI 回复模型："}{model.ids.join("、")}
    </small>}
    {run.request.operation === "compact" && <p className="kb-history-note" data-kb-history-anchor="request">整理会话上下文，不执行原任务需求。</p>}
    {run.request.operation === "review" && <><p className="kb-history-note" data-kb-history-anchor="request">代码审查：{reviewScopeLabel(run.request.reviewTarget)}。不执行原任务需求。文件定位打开当前工作区内容，可能与审查时不同。</p>
      {run.request.reviewTarget?.type === "custom" && <details><summary>查看审查要求</summary><p className="kb-review-instructions">{run.request.reviewTarget.instructions}</p></details>}
    </>}
    {!run.request.operation && (run.request.text || run.title || run.description || run.request.attachmentIds?.length) && <article className="kb-message user" data-kb-user-prompt="true" tabIndex={-1} data-kb-history-anchor="request"><header><small>你</small><ReusePrompt text={run.request.text || [run.title, run.description].filter(Boolean).join("\n\n")} /></header><p>{run.request.text || [run.title, run.description].filter(Boolean).join("\n\n") || "附件提问"}</p></article>}
    <MemoAttachmentHistory taskId={run.taskId} ids={run.request.attachmentIds} client={client} />
    <RunPlan plan={state.plan} ended={complete} paused={!complete && !synced} client={client} taskId={run.taskId} runId={run.id} />
    <RunNativeBackgroundTasks refreshEnabled={backgroundTaskRefreshEnabled && run.request.adapter === "claude-native"} interactive={interactive && run.status === "running"} snapshot={state.backgroundTasks} ended={complete} paused={!synced || !interactive} client={client} taskId={run.taskId} runId={run.id} beforeNavigate={navigateReading} />
    <RunThreadId.Provider value={run.nativeThreadId}>{timelineChunks.map(({ order, kinds }, index) => <TimelineChunk key={index} order={order} kinds={kinds} state={state} inputs={inputs} run={timelineRun} client={client}
      complete={complete} synced={synced} subtaskStopEnabled={subtaskStopEnabled} approvalFeedback={approvalFeedback}
      approvalFeedbackEnabled={approvalFeedbackEnabled} projectLabel={projectLabel} reread={interactive ? rereadRecords : undefined} reading={reading} />)}</RunThreadId.Provider>
    <ActivityTrace key={JSON.stringify([client.draftScope?.(), key, run.gatewayTaskId])} steps={trace} live={!complete && synced} />
    {state.diff && <div data-kb-history-anchor="diff"><DiffBlock title="本轮累计差异" diff={state.diff} /></div>}
    {run.nativeRecovery ? <section className="kb-history-note"><small>原轮次已核验 · {labels[run.status] || run.status} · 未重新执行任务</small>
      {run.answer && <StreamText text={run.answer} streaming={false} anchor="recovered-answer" />}</section>
      : !hasText && run.answer && <StreamText text={run.answer} streaming={false} />}
    {runtimeStatus && <small role="status" aria-live="polite">{synced ? "" : "上次状态："}{runtimeStatus.text}</small>}
    {!runtimeStatus && !hasText && !run.answer && !complete && <small role="status">{run.status === "unconfirmed" ? "执行结果待核验，不会自动重发。" : pendingQuestion ? "等待你回答上方问题…"
      : state.phase && run.request.adapter === "codex-native" ? interactive && !synced ? "正在同步执行状态…" : ({ connecting: "正在连接 Codex…", session: "正在准备会话…", submitting: "正在提交需求…" })[state.phase]
      : run.request.operation === "compact" ? "正在整理会话上下文…"
      : hasSummary ? "已收到过程摘要，等待正式回复…"
      : `等待 ${({ "claude-native": "Claude", "opencode-native": "OpenCode", "codex-native": "Codex", "qoder-native": "Qoder", "hermes-native": "Hermes", "openclaw-native": "OpenClaw" })[run.request.adapter] || "Agent"} 输出…`}</small>}
    <MemoRunUsage usage={state.usage} />
    <MemoRunRateLimits limits={state.rateLimits} />
    {interactive && run.status === "unconfirmed" && ["openclaw-native", "claude-native", "opencode-native", "codex-native"].includes(run.request.adapter) && <RunReadback key={"readback:" + key} run={run} client={client} onRecovered={() => onEnded?.(run.id)} />}
    {!run.request.operation && <RunningInput key={key} run={run} client={client} turnId={state.turnId} ended={complete} composerTarget={composerTarget} synced={synced} onComposerReady={onComposerReady} showComposer={showComposer} attachmentsEnabled={attachmentsEnabled}
      queueCapable={queueCapable} queueMode={queueMode} queueLimit={queueCapable && Number.isInteger(queueLimit) && queueLimit >= 1 && queueLimit <= 5 ? queueLimit : 1} withdrawEnabled={withdrawEnabled && queueCapable} restoreEnabled={interactive} inputs={inputs} inlineInputs={inlineInputs} recordInput={recordInput}
      awaitingApproval={awaitingApproval} />}
    {error && !state.terminal && <div className="kb-history-note"><small role="status">{error}</small>
      <button type="button" disabled={reading} onClick={() => reread.current?.()} title="从上次已读取的位置补齐记录，不重新发送消息或执行任务">{reading ? "正在回读…" : "重新读取本轮记录"}</button>
    </div>}
  </div></ReferenceRun.Provider>;
});
