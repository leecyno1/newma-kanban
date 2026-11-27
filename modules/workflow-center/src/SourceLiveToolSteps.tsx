import { memo, useEffect, useRef, useState } from "react";
import type { SourceLiveTool, SourceLiveToolDetail } from "./local-session-client";
import { FileReferenceLink } from "./FileReferences";
import { CodeDiff } from "./CodeDiff";
import { ToolTextOutput } from "./ToolTextOutput";
import { sourceMessageSearchText, sourceToolName, sourceToolStatus, sourceToolStatuses as statuses } from "./source-message-search";
import { useConversationSearchHighlight } from "./conversation-search-highlight";
const outputTools = new Set(["bash", "read", "grep", "glob", "list", "webfetch", "websearch", "codesearch"]);

type DetailLoader = (messageId: string, partId: string, signal: AbortSignal, window: "head" | "tail", cursor?: string) => Promise<SourceLiveToolDetail>;

function verifiedHunk(detail: SourceLiveToolDetail) {
  const context = detail.hunkContext;
  return !!context && [context.oldLine, context.newLine, context.oldRemaining, context.newRemaining].every(value => Number.isSafeInteger(value) && value >= 0)
    && (context.oldRemaining > 0 || context.newRemaining > 0)
    && (!context.oldRemaining || context.oldLine > 0) && (!context.newRemaining || context.newLine > 0)
    && Number.isSafeInteger(context.oldLine + context.oldRemaining) && Number.isSafeInteger(context.newLine + context.newRemaining);
}

type ToolDetailProps = { messageId: string; partId: string; load: DetailLoader; status: SourceLiveTool["status"]; toolName: string; historical?: boolean; detailAvailable?: boolean };

function detailLabel({ toolName, historical, status }: Pick<ToolDetailProps, "toolName" | "historical" | "status">) {
  return toolName === "bash" ? "命令和输出" : historical ? "执行详情" : status === "error" ? "错误详情"
    : toolName === "edit" && status === "completed" ? "修改差异" : "输出详情";
}

/** Collapsed history needs a summary, not a reader, polling state or page subscription. */
function ToolDetail(props: ToolDetailProps) {
  const [open, setOpen] = useState(false);
  return <div className="kb-source-tool-detail">
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "收起" : "查看"}{detailLabel(props)}</button>
    {open ? <ToolDetailContent {...props} /> : <small>内容可能包含敏感信息</small>}
  </div>;
}

function ToolDetailContent({ messageId, partId, load, status, toolName, historical = false, detailAvailable = false }: ToolDetailProps) {
  const isBash = toolName === "bash";
  const isDiff = !historical && toolName === "edit" && status === "completed";
  const showsOutput = historical || ((outputTools.has(toolName) || detailAvailable) && (isBash || status === "completed")) || isDiff;
  const label = detailLabel({ status, toolName, historical });
  const contentLabel = isDiff ? "差异" : "输出";
  const [detail, setDetail] = useState<SourceLiveToolDetail>();
  const [error, setError] = useState(false);
  const [failureNote, setFailureNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [window, setWindow] = useState<"head" | "tail">("tail");
  const [cursors, setCursors] = useState<string[]>([]);
  const cursor = cursors.at(-1);
  const visualDiff = !!detail && isDiff && (!detail.outputTruncated || (detail.startsMidLine === false && detail.endsMidLine === false
    && (detail.outputStart === 0 || verifiedHunk(detail) || /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(detail.output || ""))));
  const outputHeading = (isDiff ? "原端记录的修改差异" : "输出") + (detail?.outputTruncated
    ? detail.outputWindow === "tail" ? "（仅末尾）" : detail.outputWindow === "head" ? "（仅开头）" : detail.outputWindow === "page" ? "（较早片段）" : "（已截断）" : "");
  const [visible, setVisible] = useState(() => !document.hidden);
  const request = useRef<AbortController | null>(null);
  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let poll: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      const controller = new AbortController();
      request.current = controller; setBusy(true); setError(false); setFailureNote('');
      deadline = setTimeout(() => {
        controller.abort();
        if (!disposed && request.current === controller) { request.current = null; setBusy(false); setError(true); setFailureNote('更新失败：读取超时，请手动刷新。'); }
      }, 10000);
      void load(messageId, partId, controller.signal, window, cursor).then(result => {
        if (disposed || controller.signal.aborted || request.current !== controller) return;
        if (result.name !== toolName || (!historical && !isBash && result.status !== status)) { setDetail(undefined); throw new Error("工具身份或状态已变化"); }
        if (isDiff && (result.outputKind !== "diff" || !result.outputPath)) { setDetail(undefined); throw new Error("原端差异不可用"); }
        if (cursor && result.outputWindow !== "page") throw new Error("当前服务不支持输出分页");
        setDetail(result); setBusy(false); request.current = null;
        if (!cursor && (status === "running" || status === "pending")) poll = setTimeout(read, 3000);
      }).catch((failure: unknown) => {
        if (!disposed && !controller.signal.aborted && request.current === controller) {
          if (failure && typeof failure === "object" && "status" in failure && [401, 403, 409].includes(Number(failure.status))) setDetail(undefined);
          if (historical && failure instanceof Error) setFailureNote(failure.message);
          request.current = null; setBusy(false); setError(true);
        }
      }).finally(() => clearTimeout(deadline));
    };
    read();
    return () => { disposed = true; clearTimeout(poll); clearTimeout(deadline); request.current?.abort(); request.current = null; };
  }, [visible, status, refresh, load, messageId, partId, window, cursor, toolName, isBash, showsOutput, isDiff, historical]);
  return <>
    <button type="button" onClick={() => setRefresh(value => value + 1)}>刷新{label}</button>
    {cursor && <button type="button" onClick={() => { setCursors([]); setWindow("tail"); }}>返回最新{contentLabel}</button>}
    {cursor && <button type="button" disabled={busy} onClick={() => setCursors(previous => previous.slice(0, -1))}>查看较新{contentLabel}</button>}
    {!visible && <small role="status">后台已暂停读取。</small>}
    {visible && error && <small role="status">{failureNote || '更新失败，可手动刷新。'}{detail ? "已显示的内容是上次快照。" : ""}</small>}
    {visible && busy && <small role="status">正在读取…</small>}
    {detail && <div className="kb-source-tool-output">
        {detail.label && <small>原端工具：{detail.label}</small>}
        {isDiff && detail.outputPath && <small>原端记录文件：{detail.outputPath}</small>}
        {isBash && detail.command !== undefined && <ToolTextOutput label="命令" text={detail.command} note={detail.commandTruncated ? "（已截断）" : ""} />}
        {historical && detail.input !== undefined && <ToolTextOutput label="调用参数" text={detail.input} note={detail.inputTruncated ? "（已截断）" : ""} />}
        {detail.note && <small role="status">{detail.note}</small>}
        {showsOutput && detail.output !== undefined && <>{visualDiff && <small>{outputHeading}</small>}
          {detail.outputTruncated && detail.outputWindow && !cursor && <button type="button" onClick={() => setWindow(detail.outputWindow === "tail" ? "head" : "tail")}>{detail.outputWindow === "tail" ? "查看开头" : "查看末尾"}</button>}
          {detail.previousCursor && <button type="button" disabled={busy || cursors.includes(detail.previousCursor)} onClick={() => setCursors(previous => [...previous, detail.previousCursor!])}>查看更早{contentLabel}</button>}
          {detail.previousCursor && cursors.includes(detail.previousCursor) && <small role="status">输出位置未前进，请返回最新后重试。</small>}
          {visualDiff ? <CodeDiff diff={detail.output} hunkContext={verifiedHunk(detail) ? detail.hunkContext : undefined} /> : <>{isDiff && detail.outputTruncated && <small>片段行号未确认，按原文显示。</small>}<ToolTextOutput label="工具输出" heading={outputHeading} text={detail.output} /></>}{detail.outputTruncated && detail.outputWindow && detail.previousCursor === undefined && <small>中间内容请在原端查看。</small>}</>}
        {detail.error !== undefined && <ToolTextOutput label="错误详情" heading="错误" text={detail.error} note={detail.errorTruncated ? "（已截断）" : ""} />}
        {(!isBash || detail.command === undefined) && detail.input === undefined && !detail.note && (!showsOutput || detail.output === undefined) && detail.error === undefined && <small>原端尚无可显示内容。</small>}
      </div>}
  </>;
}

const ToolSummary = memo(function ToolSummary({ tool, targetId, searchQuery }: { tool: SourceLiveTool; targetId?: string | null; searchQuery: string }) {
  const summary = useRef<HTMLDivElement>(null);
  useConversationSearchHighlight(summary, searchQuery);
  return <div ref={summary} className="kb-source-live-tool">
    <span data-status={Object.prototype.hasOwnProperty.call(statuses, tool.status) ? tool.status : "unknown"}>{sourceToolStatus(tool)}</span><span className="kb-source-tool-name">{sourceToolName(tool)}</span>
    {tool.path && <code className="kb-tool-subject">{targetId
      ? <FileReferenceLink href={tool.path} literal expectedTargetId={targetId}>{tool.path}</FileReferenceLink>
      : <span title="原工程文件查看未启用">{tool.path}</span>}</code>}
  </div>;
});

export const SourceLiveToolSteps = memo(function SourceLiveToolSteps({ tools, truncated, targetId, messageId, loadDetail, searchQuery = "", detailsVisible = true }: { tools: SourceLiveTool[]; truncated?: boolean; targetId?: string | null; messageId?: string; loadDetail?: DetailLoader; searchQuery?: string; detailsVisible?: boolean }) {
  return <div className="kb-source-live-tools" aria-label="工具执行进度" title="工具按消息分组；详情为读取时的原端快照。">
    {tools.map(tool => {
      const status = Object.prototype.hasOwnProperty.call(statuses, tool.status) ? tool.status : "unknown";
      const query = searchQuery && sourceMessageSearchText({ text: "", tools: [tool] }).includes(searchQuery.trim().toLocaleLowerCase()) ? searchQuery : "";
      const inspectable = !!messageId && !!loadDetail && (tool.historyDetail || tool.name === "bash" || (tool.detailAvailable && (status === "completed" || status === "error")) || (status === "completed" && (outputTools.has(tool.name) || tool.name === "edit")) || (status === "error" && sourceToolName(tool) !== "其他工具"));
      return <div key={tool.id} data-kb-tool-detail-deferred={inspectable && !detailsVisible ? "" : undefined}>{detailsVisible
        ? <ToolSummary tool={tool} targetId={targetId} searchQuery={query} />
        : <p className="kb-source-live-tool kb-source-tool-plain">{[sourceToolStatus(tool), sourceToolName(tool), tool.path].filter(Boolean).join(" · ")}</p>}
        {inspectable && detailsVisible && <ToolDetail key={messageId + ":" + tool.id + ":" + tool.name + ":" + (tool.historyDetail || tool.name === "bash" ? "" : status)} messageId={messageId!} partId={tool.id} status={status} toolName={tool.name} historical={tool.historyDetail} detailAvailable={tool.detailAvailable} load={loadDetail!} />}</div>;
    })}
    {truncated && <small>仅显示最近 30 个工具步骤。</small>}
  </div>;
});
