import type { CodexWatchEvent } from "./local-session-client";
import { useAttentionItem } from "./ConversationAttention";
import { CodexFileDetail } from "./CodexWatchFiles";

export type WatchApproval = Extract<CodexWatchEvent, { type: "approval-request" }> & {
  generation: number;
  state: "pending" | "submitting" | "sent" | "unconfirmed" | "resolved";
  error?: string;
};

/** Only the user's explicit choice is sent; a receipt is not execution evidence. */
export function CodexWatchApproval({ approval, connected, decide }: {
  approval: WatchApproval; connected: boolean; decide: (decision: "accept" | "decline" | "cancel") => void;
}) {
  const file = approval.approvalKind === "file";
  const pending = connected && approval.state === "pending";
  const actionable = pending && (approval.canAccept || !!approval.rejectDecision);
  const label = file ? "Codex 原端文件修改确认" : "Codex 原端执行确认";
  const attention = useAttentionItem(actionable || file && pending, label);
  const choose = (decision: "accept" | "decline" | "cancel", button: HTMLButtonElement) => {
    // The clicked button disappears while sending; keep keyboard focus in the card.
    button.closest<HTMLElement>(".kb-codex-approval")?.focus({ preventScroll: true });
    decide(decision);
  };
  return <section ref={attention} tabIndex={-1} className="kb-approval kb-codex-approval" aria-label={label}>
    <strong>{file ? "Codex 文件修改确认" : "Codex 原端请求确认"}</strong>
    {approval.command && <><small>拟执行命令</small><pre aria-label="拟执行命令">{approval.command}</pre></>}
    {approval.cwd && <><small>工作目录</small><pre>{approval.cwd}</pre></>}
    {approval.reason && <><small>原端说明</small><pre>{approval.reason}</pre></>}
    {file && !!approval.files?.length && <div className="kb-source-tool-output">
      <small>本次待确认改动 · {approval.files.length} 个文件</small>
      {approval.files.map((change, index) => <CodexFileDetail key={JSON.stringify([approval.reviewToken, index])} file={change} />)}
    </div>}
    {file && approval.state === "pending" && <small>{approval.canAccept
      ? "请核对以上改动。仅允许本次修改，不保存后续写入权限。"
      : approval.rejectDecision
      ? "尚未核验完整补丁，允许修改请到 Codex 原端处理。"
      : "文件改动需要在 Codex 原端核验和处理；看板只提供提醒，不会代为审批。"}</small>}
    {file && actionable && <small>{approval.rejectDecision === "decline"
      ? "拒绝仅针对本次修改，Agent 可继续当前轮次。"
      : "取消将中断当前轮次，不会回滚此前已执行的改动。"}</small>}
    {!file && approval.incomplete && <small>请求内容不完整或包含额外权限；允许操作请在原端核验。</small>}
    {approval.state === "pending" && !connected && <small role="status">连接已断开，请在原端核验。</small>}
    {!file && approval.state === "pending" && connected && !actionable && <small>当前请求不能在看板中处理，请在原端确认。</small>}
    {approval.state === "submitting" && <small role="status">正在发送选择…</small>}
    {approval.state === "sent" && <small role="status">{file
      ? "此请求已有选择发送；文件结果和本轮状态仍以原端为准。"
      : "此请求已有选择发送；不代表命令已经执行，具体结果请在原端核对。"}</small>}
    {approval.state === "unconfirmed" && <small role="status">投递结果待核验，不会自动重发；请在原端确认。</small>}
    {approval.state === "resolved" && <small role="status">原端请求已结束；具体处理结果请在原端核对。</small>}
    {actionable && <div className="kb-approval-actions">
      {approval.canAccept && <button type="button" className="kb-primary" onClick={event => choose("accept", event.currentTarget)}>{file ? "允许本次修改" : "允许本次"}</button>}
      {approval.rejectDecision && <button type="button" onClick={event => choose(approval.rejectDecision!, event.currentTarget)}>
        {approval.rejectDecision === "cancel" ? "取消本轮" : file ? "拒绝本次修改" : "拒绝"}</button>}
    </div>}
    {approval.error && <p role="alert" className="kb-inline-error">{approval.error}</p>}
  </section>;
}

