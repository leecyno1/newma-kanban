import { useEffect, useRef, useState } from "react";
import type { SourceLiveApproval, createLocalSessionClient } from "./local-session-client";
import { composerStorage } from "./composer-storage";
import { CodeDiff } from "./CodeDiff";
import { useAttentionItem } from "./ConversationAttention";

type DecisionRecord = { requestId: string; decision: "once" | "reject"; reviewToken: string; status: "unconfirmed" | "delivered" };

/** A lost response never authorizes another decision or infers its outcome. */
export function SourceLiveApprovalCard({ approval, taskId, sessionId, revision, client, disabled, refresh }: {
  approval: SourceLiveApproval; taskId: string; sessionId: string; revision: number;
  client: ReturnType<typeof createLocalSessionClient>; disabled: boolean; refresh: () => void;
}) {
  const storage = composerStorage(client, "live-approval", JSON.stringify([taskId, sessionId, approval.id]));
  const [saved] = useState(() => storage.read<DecisionRecord>());
  const [record, setRecord] = useState<DecisionRecord | undefined>(saved.value);
  const [error, setError] = useState(saved.error || "");
  const [waiting, setWaiting] = useState(false);
  const locked = useRef(!!saved.value || !!saved.error);
  const mounted = useRef(true);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(deadline.current); }; }, []);
  const status = approval.deliveryStatus === "acknowledged" ? "acknowledged" : record?.status || approval.deliveryStatus;
  const validReview = typeof approval.reviewToken === "string" && /^[a-f0-9]{64}$/.test(approval.reviewToken);
  const attention = useAttentionItem(!status && validReview && storage.enabled && !saved.error, "原端执行确认");
  async function answer(decision: "once" | "reject") {
    if (disabled || locked.current || status || !validReview || (decision === "once" && !approval.canApprove)) return;
    if (!storage.enabled) { setError("本标签页无法保存审批回执，请在原应用处理。"); return; }
    const pending: DecisionRecord = { requestId: crypto.randomUUID(), decision, reviewToken: approval.reviewToken, status: "unconfirmed" };
    const failed = storage.save(pending);
    if (failed) { setError("无法保存审批回执，本次未提交。"); return; }
    locked.current = true; setRecord(pending); setWaiting(true); setError("");
    deadline.current = setTimeout(() => { if (mounted.current) setWaiting(false); }, 15000);
    try {
      const result = await client.sourceLivePermission(taskId, revision, approval.id, pending.requestId, decision, pending.reviewToken);
      if (!sessionId.startsWith("opencode:") || result.sessionId !== sessionId.slice("opencode:".length)
          || result.permissionId !== approval.id || !["delivered", "unconfirmed"].includes(result.status)) throw Error("回执身份不匹配");
      const next: DecisionRecord = { ...pending, status: result.status };
      const saveError = storage.save(next);
      if (mounted.current) { setRecord(saveError ? pending : next); if (saveError) setError("审批回执未保存，请在原端核验。"); }
    } catch {
      if (mounted.current) setError("审批结果待核验，不会自动重发；请在原应用核对。");
    } finally {
      clearTimeout(deadline.current); deadline.current = undefined;
      if (mounted.current) { setWaiting(false); refresh(); }
    }
  }
  return <section ref={attention} tabIndex={-1} className="kb-approval" aria-label="原端执行确认">
    <strong>原端请求确认 · {approval.permission}</strong>
    {approval.permission === "webfetch" && <section aria-label="网页访问范围">
      {Array.isArray(approval.patterns) && approval.patterns.length ? <><small>访问范围由原端提供，可能是匹配模式，并非最终地址。</small>
        <pre className="kb-approval-raw">{approval.patterns.join("\n")}</pre></> : <small>原端未提供可展示的访问范围。</small>}
      <small>网页可能跳转到其他地址，原端可能不再询问；网址参数可能包含敏感信息。</small>
    </section>}
    {approval.command && <><small>拟执行命令</small><pre aria-label="拟执行命令">{approval.command}</pre></>}
    {approval.filepath && approval.diff && <section aria-label="拟修改内容"><small>文件：{approval.filepath} · 尚待确认</small><CodeDiff diff={approval.diff} /></section>}
    {approval.details ? <details open={!approval.command && !approval.diff}><summary>查看原端请求详情</summary><pre className="kb-approval-raw">{approval.details}</pre></details> : <small>原端没有提供可核验的完整请求，请在原应用查看。</small>}
    {(approval.detailsTruncated || approval.detailsIncomplete || !approval.canApprove) && <small>请求内容不完整或类型暂不支持，只可拒绝；允许请在原应用核验。</small>}
    {!validReview && <small>请求身份不可核验，请在原应用处理。</small>}
    {!storage.enabled && <small>本标签页无法保存审批回执，请在原应用处理。</small>}
    {status ? <small role="status">{waiting ? "正在提交审批…" : status === "acknowledged" ? "已人工解除等待，审批结果仍不确定，请在原端处理" : status === "delivered" ? (record?.decision === "reject" ? "已发送拒绝，等待原端回读" : record?.decision === "once" ? "已发送本次允许，等待原端回读" : "审批已投递，具体决定请在原端核验") : "审批结果待核验，不代表已允许或拒绝"}</small>
      : <div className="kb-approval-actions"><button type="button" className="kb-primary" disabled={disabled || !validReview || !approval.canApprove || !storage.enabled || !!saved.error} onClick={() => void answer("once")}>允许本次</button>
        <button type="button" disabled={disabled || !validReview || !storage.enabled || !!saved.error} onClick={() => void answer("reject")}>拒绝</button></div>}
    {waiting && <button type="button" onClick={() => setWaiting(false)}>停止等待回执</button>}
    {error && <p role="alert" className="kb-inline-error">{error}</p>}
  </section>;
}

