import { useEffect, useRef, useState } from "react";
import { LocalSessionError, type AdoptionOptions, type BoardTask, type createLocalSessionClient } from "./local-session-client";
import { useRunComposerDraft } from "./run-composer-draft";
import { useSessionComposer } from "./session-composer";

export function SessionAdoption({ task, client, available, adopted, hold, held = false }: {
  task: BoardTask; client: ReturnType<typeof createLocalSessionClient>; available: boolean;
  adopted: (task: BoardTask) => void; hold: (value: boolean) => void; held?: boolean;
}) {
  const [expanded, setExpanded] = useState(false), [confirmed, setConfirmed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [options, setOptions] = useState<AdoptionOptions>(), [error, setError] = useState("");
  const [busy, setBusy] = useState(false), [uncertain, setUncertain] = useState(held);
  const alive = useRef(true), pending = useRef(false);
  const source = useSessionComposer(client, task.id, task.sessionId);
  const destination = useRunComposerDraft(client, task.id, false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (!available) setConfirmed(false); }, [available]);
  useEffect(() => {
    if (!expanded) return;
    const controller = new AbortController();
    setOptions(undefined); setConfirmed(false); setError("");
    void client.adoptionOptions(task.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setOptions(value);
    }).catch(() => { if (!controller.signal.aborted) setError("接入状态暂不可读，请重新展开核验"); });
    return () => controller.abort();
  }, [client, task.id, task.revision, expanded, attempt]);

  function accept(result: BoardTask) {
    if (result.id !== task.id || result.sessionId !== task.sessionId || result.nativeSource?.sessionId !== task.sessionId || result.nativeSource.tool !== task.tool) {
      throw new Error("接入身份未确认，请核验本卡状态");
    }
    const text = source.currentText();
    if (destination.importUnsent(text)) source.clearDraft(text);
    // Drafts belong to the original card even if the user switched while waiting.
    if (alive.current) { hold(false); adopted(result); }
  }
  async function submit(verify = false) {
    if (pending.current || !available || (!verify && (!confirmed || !options?.supported || uncertain))) return;
    pending.current = true; setBusy(true); setError(""); hold(true);
    try {
      const result = verify ? await client.task(task.id) : await client.adoptSession(task.id, options!.revision);
      if (verify && !result.nativeSource && result.id === task.id) {
        if (alive.current) { setUncertain(false); hold(false); setConfirmed(false); setError("本卡尚未接入；未重新提交，可重新确认后接入"); }
      } else accept(result);
    } catch (reason) {
      if (!alive.current) return;
      const rejected = reason instanceof LocalSessionError && reason.status >= 400 && reason.status < 500;
      setUncertain(!rejected); hold(!rejected); setConfirmed(false);
      setError((reason instanceof Error ? reason.message : "接入结果未确认") + (rejected ? "" : "；请核验，不会自动重试或发送消息"));
    } finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  async function refreshProjects() {
    if (busy || !available || pending.current) return;
    pending.current = true; setBusy(true); setError(""); setConfirmed(false);
    try {
      await client.refreshExecutionTargets();
      if (alive.current) setAttempt(value => value + 1);
    } catch (reason) {
      if (alive.current) setError(reason instanceof Error ? reason.message : "工程刷新失败，请重试");
    } finally { pending.current = false; if (alive.current) setBusy(false); }
  }
  return <details className="kb-native" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
    <summary>接入看板完整交互</summary>
    <p>保留本卡、原会话和上下文，可用原生工具、审批及模型选择。请先结束原工具执行，接入后不要两边同时发送。</p>
    {options?.supported && !uncertain ? <>
      <small>{options.targetLabel} · {task.tool === "claude" ? "Claude" : task.tool === "qoder" ? "Qoder" : "Codex"} · 默认只读</small>
      <label className="kb-run-confirm"><input type="checkbox" checked={confirmed} disabled={!available || busy} onChange={e => setConfirmed(e.target.checked)} />确认由看板继续原会话；本次只接入，不发送消息</label>
      <button disabled={!available || busy || !confirmed} onClick={() => void submit()}>{busy ? "接入中…" : "接入原会话"}</button>
    </> : !uncertain && <small>{options?.reason || (error ? "" : "正在核对原会话…")}</small>}
    {!uncertain && (error || (options && !options.supported)) && <button type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>重新核验接入状态</button>}
    {!uncertain && options?.targetRefresh && !options.supported && <button type="button" disabled={!available || busy} onClick={() => void refreshProjects()}>刷新原会话工程</button>}
    {uncertain && <button disabled={!available || busy} onClick={() => void submit(true)}>{busy ? "核验中…" : "核验接入结果"}</button>}
    {error && <p className="kb-inline-error" role="alert">{error}</p>}
  </details>;
}
