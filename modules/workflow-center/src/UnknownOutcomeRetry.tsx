import React, { useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import { VerificationRefreshError } from "./workflowVerification";

export function UnknownOutcomeRetry({ outcomeKey, busy, onRetry, onVerify }: {
  outcomeKey: string; busy: boolean; onRetry(): void; onVerify(evidence: string): Promise<void>;
}) {
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const [evidence, setEvidence] = useState("");
  const [verified, setVerified] = useState(false);
  const [state, setState] = useState<"ready" | "submitting" | "unknown" | "refresh_failed" | "submitted">("ready");
  const locked = useRef(false);
  async function submit() {
    if (locked.current || busy || !verified || !evidence.trim()) return;
    locked.current = true;
    setState("submitting");
    try { await onVerify(evidence.trim()); setState("submitted"); }
    catch (error) { setState(error instanceof VerificationRefreshError ? "refresh_failed" : "unknown"); }
  }
  return <>
    <p role="alert">原操作可能仍在执行或已经完成；请先核验外部结果，重试可能重复操作。</p>
    <label>外部核验证据<textarea maxLength={2000} value={evidence} disabled={busy || state !== "ready"} onChange={event => setEvidence(event.target.value)} /></label>
    <label><input type="checkbox" checked={verified} disabled={busy || state !== "ready"} onChange={event => setVerified(event.target.checked)} />确认原操作已成功；继续不会重新执行原节点</label>
    <button disabled={busy || state !== "ready" || !verified || !evidence.trim()} onClick={() => void submit()}>核验成功并继续</button>
    <p>此操作只记录人工核验，不会自动补齐原操作的业务输出；下游可能因此无法执行。需要审核的节点仍须审核。</p>
    {state === "unknown" ? <p role="status">提交结果未确认，请刷新并核对运行状态和审计记录；不会自动重发。</p> : null}
    {state === "refresh_failed" ? <p role="status">核验回执已收到，但页面刷新未完成；请刷新并核对运行状态和审计记录，不要重复提交。</p> : null}
    <label><input type="checkbox" disabled={busy || state !== "ready"} checked={confirmed === outcomeKey} onChange={event => setConfirmed(event.target.checked ? outcomeKey : null)} />我已核验原操作结果，并理解重试可能重复执行</label>
    <button disabled={busy || state !== "ready" || confirmed !== outcomeKey} onClick={() => { setConfirmed(null); onRetry(); }}><RotateCcw />核验后重试</button>
  </>;
}
