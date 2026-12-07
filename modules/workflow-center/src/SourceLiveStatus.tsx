import { useEffect, useRef, useState } from "react";
import { matchesOpenCodeReceipt, type SourceLiveView, type createLocalSessionClient } from "./local-session-client";
import { SourceLiveApprovalCard } from "./SourceLiveApprovalCard";
import { SourceLiveQuestionCard } from "./SourceLiveQuestionCard";

/** Checking is read-only; the original tool retains its permissions. */
export function SourceLiveStatus({ taskId, sessionId, revision, client, onView, resetKey, refreshKey, disabled, autoLoad = false, active = true }: { taskId: string; sessionId: string; revision: number; client: ReturnType<typeof createLocalSessionClient>; onView: (view: SourceLiveView | undefined) => void; resetKey: number; refreshKey: number; disabled: boolean; autoLoad?: boolean; active?: boolean }) {
  const [view, setView] = useState<SourceLiveView>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [fresh, setFresh] = useState(false);
  const request = useRef<AbortController | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reading = useRef(false), disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const activeRef = useRef(active); activeRef.current = active;
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const wakeEvents = useRef<() => void>(() => {});
  const attempted = useRef(false);
  const cancel = () => { clearTimeout(timer.current); request.current?.abort(); request.current = undefined; reading.current = false; };
  useEffect(() => { attempted.current = false; return () => cancel(); }, [taskId, sessionId, client]);
  useEffect(() => { cancel(); setView(undefined); setFresh(false); setLoading(false); setError(""); }, [resetKey]);
  useEffect(() => {
    attempted.current = false;
    if (!active) { cancel(); setFresh(false); setLoading(false); onView(undefined); }
  }, [active]);
  useEffect(() => { if (active && refreshKey && !disabled) void refresh(); }, [refreshKey, disabled, active]);
  useEffect(() => { if (!disabled) wakeEvents.current(); }, [disabled]);
  useEffect(() => {
    if (!active || !autoLoad || disabled || attempted.current) return;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(scheduled);
      if (!document.hidden && !attempted.current) scheduled = setTimeout(() => {
        if (!document.hidden && !attempted.current && !disabledRef.current && activeRef.current) void refreshRef.current();
      }, 250);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => { clearTimeout(scheduled); document.removeEventListener("visibilitychange", schedule); };
  }, [autoLoad, disabled, taskId, sessionId, client, active]);
  useEffect(() => {
    if (!active || !view || loading || disabled) return;
    const interval = view.pendingDelivery || view.status !== "idle" ? 3000 : 10000;
    const poll = setInterval(() => { if (!document.hidden && !reading.current && !disabledRef.current) void refresh(); }, interval);
    return () => clearInterval(poll);
  }, [view, loading, disabled, active]);
  const hasView = !!view;
  useEffect(() => {
    if (!active || !hasView || typeof client.watchSourceLive !== "function") return;
    let controller: AbortController | undefined, scheduled: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined, watchdog: ReturnType<typeof setTimeout> | undefined;
    let stopped = false, pending = false, lastEventRead = -Infinity;
    const flush = () => {
      scheduled = undefined;
      if (stopped || document.hidden || !pending) return;
      if (reading.current || disabledRef.current) return;
      pending = false; lastEventRead = Date.now(); void refreshRef.current();
    };
    const wake = () => {
      if (!stopped && pending && !document.hidden && !reading.current && !disabledRef.current && scheduled === undefined)
        scheduled = setTimeout(flush, Math.max(200, 1000 - (Date.now() - lastEventRead)));
    };
    wakeEvents.current = wake;
    const schedule = () => {
      if (stopped || document.hidden) return;
      pending = true;
      wake();
    };
    const start = () => {
      clearTimeout(retry); clearTimeout(watchdog); controller?.abort();
      if (stopped || document.hidden) return;
      const active = new AbortController(); controller = active;
      const offline = () => {
        if (stopped || active.signal.aborted || controller !== active) return;
        active.abort(); clearTimeout(watchdog); retry = setTimeout(start, 30000);
      };
      const activity = () => {
        if (stopped || active.signal.aborted || controller !== active) return;
        clearTimeout(watchdog); watchdog = setTimeout(offline, 30000);
      };
      activity();
      void client.watchSourceLive(taskId, () => { if (!active.signal.aborted && controller === active) schedule(); }, active.signal, activity).then(offline, offline);
    };
    const visibility = () => {
      if (document.hidden) { controller?.abort(); clearTimeout(retry); clearTimeout(watchdog); clearTimeout(scheduled); scheduled = undefined; pending = false; }
      else { start(); schedule(); }
    };
    start(); document.addEventListener("visibilitychange", visibility);
    return () => { stopped = true; if (wakeEvents.current === wake) wakeEvents.current = () => {}; controller?.abort(); clearTimeout(retry); clearTimeout(watchdog); clearTimeout(scheduled); document.removeEventListener("visibilitychange", visibility); };
  }, [client, taskId, sessionId, hasView, active]);
  async function refresh() {
    if (!activeRef.current) return;
    attempted.current = true;
    cancel();
    const controller = new AbortController();
    request.current = controller;
    reading.current = true;
    setLoading(true); setFresh(false); setError(""); onView(undefined);
    timer.current = setTimeout(() => {
      if (request.current !== controller || controller.signal.aborted) return;
      controller.abort(); request.current = undefined; reading.current = false; setLoading(false); setError("原端状态读取超时，请重试。"); onView(undefined);
    }, 10000);
    try {
      const next = await client.sourceLiveView(taskId, controller.signal);
      if (!controller.signal.aborted) { setView(next); setFresh(true); onView(next); }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error && reason.message ? reason.message : "原端状态暂不可用");
      }
    } finally {
      if (request.current === controller) { clearTimeout(timer.current); request.current = undefined; reading.current = false; if (!controller.signal.aborted) { setLoading(false); wakeEvents.current(); } }
    }
  }
  refreshRef.current = refresh;
  const unverified = view?.status === "unverified" || view?.permissionsAvailable === false;
  const reviewDisabled = !active || !fresh || disabled || loading || !!error || unverified;
  const actionsDisabled = reviewDisabled || !!view?.legacyReviewToken;
  return <div aria-label="OpenCode 原端状态"><div className="kb-chat-context">
    <button type="button" disabled={!active || loading || disabled} onClick={() => void refresh()}>{loading ? "正在读取原端…" : "查看 OpenCode 原端"}</button>
    {view && <span role="status">{!active ? "原端观察已暂停，以下为上次快照" : loading ? "正在核验原端状态" : !fresh || error ? "原端状态待核验，以下为上次快照" : unverified ? "原端状态待核验" : view.status === "idle" ? "原端空闲" : view.status === "busy" ? "原端正在运行" : "原端正在重试"}</span>}
    {unverified && <span role="status">待审批列表暂不可读，请在原应用检查；可查看历史，暂不能发送或处理请求。</span>}
    {view?.legacyReviewToken ? <span>旧版有待核验的操作回执，暂时无法确认来源目录。请在原端核验后继续。</span> : view?.pendingDelivery && <span>上次消息尚未确认终态，刷新原端后才能继续发送</span>}
    {view?.legacyReviewToken && <UnknownReceipt key={view.legacyReviewToken} operation="legacy" targetId={view.legacyReviewToken}
      taskId={taskId} sessionId={sessionId} revision={revision} client={client}
      disabled={reviewDisabled || view.status !== "idle"}
      refresh={() => void refresh()} />}
    {!!view?.permissions.length && <span>{view.permissions.length} 项待审批</span>}
    {!!view?.pendingQuestions && <span>{view.pendingQuestions} 项待回答{!view.questions ? "，请在原端处理" : ""}</span>}
    {error && <span role="alert">{error}</span>}
  </div>
    {(!!view?.permissions.length || !!view?.questions?.length) && <div className="kb-source-live-requests" aria-label="原端待处理请求">
    {!!view?.permissions.length && <div aria-label="待处理原端审批">
      {view.permissions.map(approval => <SourceLiveApprovalCard key={approval.id} approval={approval} taskId={taskId}
        sessionId={sessionId} revision={revision} client={client} disabled={actionsDisabled} refresh={() => void refresh()} />)}
    </div>}
    {!!view?.questions?.length && <div aria-label="待回答原端问题">
      {view.questions.map(question => <SourceLiveQuestionCard key={JSON.stringify([taskId, sessionId, question.id, question.reviewToken])} question={question} taskId={taskId}
        sessionId={sessionId} revision={revision} client={client} disabled={actionsDisabled} editingDisabled={!active || disabled} refresh={() => void refresh()} />)}
    </div>}
    </div>}
    {!!view?.unconfirmedApprovals?.length && <small role="status">有 {view.unconfirmedApprovals.length} 项审批结果待核验；请求消失不代表允许或拒绝，请在原端确认。</small>}
    {!!view?.unconfirmedQuestions?.length && <small role="status">有 {view.unconfirmedQuestions.length} 项回答结果待核验；问题消失不代表已回答，请在原端确认。</small>}
    {view?.unconfirmedApprovals?.map(id => <UnknownReceipt key={`permission:${id}`} operation="permission" targetId={id} taskId={taskId} sessionId={sessionId} revision={revision} client={client} disabled={reviewDisabled} refresh={() => void refresh()} />)}
    {view?.unconfirmedQuestions?.map(id => <UnknownReceipt key={`question:${id}`} operation="question" targetId={id} taskId={taskId} sessionId={sessionId} revision={revision} client={client} disabled={reviewDisabled} refresh={() => void refresh()} />)}
    {view && !Array.isArray(view.unconfirmedQuestions) && <small role="status">当前原端连接无法核验问题回执，暂不能发送；请更新连接服务。</small>}
  </div>;
}

function UnknownReceipt({ operation, targetId, taskId, sessionId, revision, client, disabled, refresh }: {
  operation: "permission" | "question" | "legacy"; targetId: string; taskId: string; sessionId: string; revision: number;
  client: ReturnType<typeof createLocalSessionClient>; disabled: boolean; refresh: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false), mounted = useRef(true);
  const request = useRef<AbortController | undefined>(undefined);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(deadline.current); request.current?.abort(); request.current = undefined; }; }, []);
  const label = operation === "legacy" ? "旧版操作" : operation === "permission" ? "审批" : "回答";
  function stopWaiting(controller: AbortController) {
    if (request.current !== controller) return;
    request.current = undefined; clearTimeout(deadline.current); controller.abort(); locked.current = false;
    setWaiting(false); setConfirmed(false); setError("解除结果待核验，请刷新原端状态；不会重发原操作。");
  }
  async function acknowledge() {
    if (!confirmed || disabled || locked.current) return;
    locked.current = true; setWaiting(true); setError("");
    const controller = new AbortController(); request.current = controller;
    deadline.current = setTimeout(() => stopWaiting(controller), 15000);
    try {
      const result = await client.sourceLiveAcknowledge(taskId, revision, operation, targetId, controller.signal);
      if (request.current !== controller || controller.signal.aborted) return;
      if (result.status !== "acknowledged" || !matchesOpenCodeReceipt(sessionId, result)
          || result.operation !== operation || result.targetId !== targetId) throw Error("回执身份不匹配，请刷新原端状态核验。");
      if (mounted.current) refresh();
    } catch (reason) {
      if (mounted.current && request.current === controller && !controller.signal.aborted) setError((reason instanceof Error ? reason.message : "未确认解除结果") + "；请刷新原端状态核验，不会重发原操作。");
    } finally {
      if (request.current === controller) {
        request.current = undefined; clearTimeout(deadline.current); locked.current = false;
        if (mounted.current) setWaiting(false);
      }
    }
  }
  return <details aria-label={`待核验${label} ${targetId}`} className="kb-approval" onToggle={event => { if (!event.currentTarget.open) setConfirmed(false); }}>
    <summary>核验后解除等待</summary>
    <small>{operation === "legacy" ? "请核对当前数据库中此会话的历史。确认后仅解除本库等待，并保留旧版操作回执。" : `请先在原工具核对 ${label}。解除仅允许继续操作，不代表原操作成功、失败或停止；原操作可能仍在执行。`}</small>
    <label><input type="checkbox" checked={confirmed} disabled={waiting} onChange={event => setConfirmed(event.target.checked)} /> 我已在原端核验，并理解上述风险</label>
    <button type="button" disabled={disabled || waiting || !confirmed} onClick={() => void acknowledge()}>{waiting ? "正在确认…" : "确认解除等待"}</button>
    {waiting && <button type="button" onClick={() => request.current && stopWaiting(request.current)}>停止等待回执</button>}
    {error && <p role="alert" className="kb-inline-error">{error}</p>}
  </details>;
}

