import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CodexRecoveryTarget, CodexWatchEvent, CodexWatchUsage, LocalMessage, createLocalSessionClient } from "./local-session-client";
import { boundRetainedCodexWatch, indexCodexHistory, markCodexWatchDisconnected, mergeCodexWatchBatch, mergeRetainedCodexWatch, parseCodexWatchEvent, visibleCodexWatch, type CodexWatchItem } from "./codex-watch-model";
import { StreamingConversationMarkdown } from "./ConversationMessage";
import { CopyText } from "./ConversationCopy";
import { QuoteReply } from "./PromptRecall";
import { CodexWatchApproval, type WatchApproval } from "./CodexWatchApproval";
import { CodexWatchQuestion, type WatchQuestion } from "./CodexWatchQuestion";
import { CodexWatchCommand } from "./CodexWatchCommand";
import { CodexWatchFiles } from "./CodexWatchFiles";
import { CodexWatchTool } from "./CodexWatchTool";
import { RunPlan } from "./RunPlan";
import { RunUsage } from "./RunUsage";
import { mergeCodexWatchPlan, pauseCodexWatchPlans, type CodexWatchPlan } from "./codex-watch-plan";
import { connectionRecords, rememberConversation } from "./conversation-cache";

type WatchProps = {
  taskId: string; sessionId: string; client: ReturnType<typeof createLocalSessionClient>; active: boolean; messages: LocalMessage[]; historyReady: boolean;
};
type UsageSnapshot = { usage: CodexWatchUsage; turnId: string; generation: number; observedAt: number; stale: boolean };
type WatchIntent = { revision: number; restore: boolean; nextGeneration: number; snapshot: CodexWatchItem[]; omitted: boolean; plans: CodexWatchPlan[]; usage?: UsageSnapshot };
const intentsFor = connectionRecords<WatchIntent>();
const clientIds = new WeakMap<object, number>();
let nextClientId = 0;

/** A connection is remembered only in this page, for the same client and account scope. */
export function CodexLiveWatch(props: WatchProps) {
  let id = clientIds.get(props.client);
  if (!id) { id = ++nextClientId; clientIds.set(props.client, id); }
  const scope = props.client.draftScope?.();
  return <CodexLiveWatchConnection key={JSON.stringify([id, scope, props.taskId, props.sessionId])} {...props} scope={scope} />;
}

/** Only an explicit user approval or answer can be sent on this channel. */
function CodexLiveWatchConnection({ taskId, sessionId, client, active, messages, historyReady, scope }: WatchProps & { scope?: string }) {
  const records = useMemo(() => intentsFor(client), [client, scope]);
  const recordKey = JSON.stringify([taskId, sessionId]);
  const intent = useMemo(() => {
    const previous = records.get(recordKey);
    if (previous) return previous;
    const next: WatchIntent = { revision: 0, restore: false, nextGeneration: 0, snapshot: [], omitted: false, plans: [] };
    rememberConversation(records, recordKey, next);
    return next;
  }, [records, recordKey]);
  const [enabled, setEnabled] = useState(() => intent.restore);
  const [status, setStatus] = useState<"idle" | "connecting" | "connected" | "disconnected">("idle");
  const [items, setItems] = useState<CodexWatchItem[]>(() => intent.snapshot);
  const [plans, setPlans] = useState(() => intent.plans);
  const [usage, setUsage] = useState(() => intent.usage);
  const updateUsage = useCallback((next: UsageSnapshot) => { intent.usage = next; setUsage(next); }, [intent]);
  const updatePlans = useCallback((update: (previous: CodexWatchPlan[]) => CodexWatchPlan[]) => {
    intent.plans = update(intent.plans); setPlans(intent.plans);
  }, [intent]);
  const itemsRef = useRef(items);
  const updateItems = useCallback((update: (previous: CodexWatchItem[]) => CodexWatchItem[]) => {
    const next = update(itemsRef.current); itemsRef.current = next; setItems(next); return next;
  }, []);
  const retainItems = useCallback((current: number, values: CodexWatchItem[]) => {
    const merged = mergeRetainedCodexWatch(intent.snapshot, values.filter(item => item.generation === current));
    const bounded = boundRetainedCodexWatch(merged);
    intent.snapshot = bounded.items; intent.omitted ||= bounded.omitted;
  }, [intent]);
  const [approvals, renderApprovals] = useState<WatchApproval[]>([]);
  const approvalsRef = useRef(approvals);
  const setApprovals = useCallback((update: (previous: WatchApproval[]) => WatchApproval[]) => {
    const next = update(approvalsRef.current); approvalsRef.current = next; renderApprovals(next);
  }, []);
  const [questions, setQuestions] = useState<WatchQuestion[]>([]);
  const generation = useRef(0);
  const socketRef = useRef<WebSocket | null>(null);
  const flushRef = useRef<(() => void) | null>(null);
  const decisionLocks = useRef(new Set<string>());
  const approvalGeneration = useRef(new Map<string, number>());
  const receiptTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const answerLocks = useRef(new Set<string>());
  const questionGeneration = useRef(new Map<string, number>());
  const answerTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const historyRef = useRef({ messages, historyReady }); historyRef.current = { messages, historyReady };
  useEffect(() => () => {
    for (const timer of receiptTimers.current.values()) clearTimeout(timer);
    for (const timer of answerTimers.current.values()) clearTimeout(timer);
    receiptTimers.current.clear(); answerTimers.current.clear();
  }, []);

  useEffect(() => {
    if (!enabled || !active) return;
    const current = ++intent.nextGeneration;
    generation.current = current;
    const revision = intent.revision;
    let alive = true, ready = false, ended = false, frame = 0;
    let fallback: ReturnType<typeof setTimeout> | undefined, watchdog: ReturnType<typeof setTimeout> | undefined;
    let queued: { event: CodexWatchEvent; time: number; baseline?: string[] }[] = [];
    const baselines = new Map<string, string[] | undefined>();
    setStatus("connecting");
    updateItems(previous => {
      const bounded = boundRetainedCodexWatch(mergeRetainedCodexWatch(previous, intent.snapshot));
      intent.omitted ||= bounded.omitted; return bounded.items;
    });
    const targets = new Map<string, CodexRecoveryTarget>();
    for (const item of visibleCodexWatch(itemsRef.current, indexCodexHistory(historyRef.current.messages))) {
      if (!item.stale || item.complete
          || !item.turnId || item.turnId.length > 256 || !item.itemId || item.itemId.length > 256) continue;
      const target: CodexRecoveryTarget = { turnId: item.turnId, itemId: item.itemId, kind: item.kind };
      targets.set(JSON.stringify(target), target);
    }
    const recover = [...targets.values()].slice(-10);
    let socket: WebSocket;
    try { socket = recover.length ? client.codexWatchSocket(taskId, sessionId, recover) : client.codexWatchSocket(taskId, sessionId); }
    catch {
      if (intent.revision === revision) { intent.revision++; intent.restore = false; }
      setEnabled(false); setStatus("disconnected"); return;
    }
    socketRef.current = socket;
    const connectDeadline = setTimeout(() => socket.close(), 15000);
    const heartbeat = setInterval(() => {
      if (!alive || !ready || watchdog) return;
      try { socket.send(JSON.stringify({ type: "ping" })); watchdog = setTimeout(() => socket.close(), 10000); }
      catch { socket.close(); }
    }, 15000);

    function flush() {
      if (frame) cancelAnimationFrame(frame);
      frame = 0; clearTimeout(fallback); fallback = undefined;
      const events = queued; queued = [];
      if (alive && events.length) updateItems(previous => mergeCodexWatchBatch(previous, events, current));
    }
    flushRef.current = flush;
    function message(raw: MessageEvent) {
      if (!alive || typeof raw.data !== "string") return;
      let value: CodexWatchEvent | undefined;
      try { value = parseCodexWatchEvent(JSON.parse(raw.data)); } catch { return; }
      if (!value) return;
      if (value.type === "ready") {
        if (value.sessionId !== sessionId) { socket.close(); return; }
        if (intent.revision === revision) intent.restore = true;
        clearTimeout(connectDeadline); ready = true; setStatus("connected"); return;
      }
      if (value.type === "pong") { clearTimeout(watchdog); watchdog = undefined; return; }
      if (value.type === "error") { socket.close(); return; }
      if (!ready) return;
      if (value.type === "usage-update") {
        updateUsage({ usage: value.usage, turnId: value.turnId, generation: current, observedAt: Date.now(), stale: false });
        return;
      }
      if (value.type === "plan-update" || value.type === "turn-complete") {
        updatePlans(previous => mergeCodexWatchPlan(previous, value, current));
        if (value.type === "plan-update") return;
      }
      if (value.type === "approval-request") {
        if (approvalGeneration.current.get(value.requestKey) !== current && !value.delivery) decisionLocks.current.delete(value.requestKey);
        approvalGeneration.current.set(value.requestKey, current);
        setApprovals(previous => {
          const prior = previous.find(item => item.requestKey === value.requestKey);
          if (prior?.generation === current && prior.state !== "pending" && !value.delivery) return previous;
          return [...previous.filter(item => item.requestKey !== value.requestKey),
            { ...value, generation: current, state: value.delivery || "pending" }];
        });
        return;
      }
      if (value.type === "approval-revised") {
        const prior = approvalsRef.current.find(item => item.requestKey === value.requestKey);
        if (!prior || prior.generation !== current || prior.approvalKind !== "file"
            || !["submitting", "unconfirmed"].includes(prior.state) || prior.delivery
            || prior.reviewToken !== value.rejectedReviewToken
            || prior.turnId !== value.approval.turnId || prior.itemId !== value.approval.itemId) return;
        clearTimeout(receiptTimers.current.get(value.requestKey)); receiptTimers.current.delete(value.requestKey);
        decisionLocks.current.delete(value.requestKey);
        setApprovals(previous => previous.map(item => item === prior ? {
          ...value.approval, generation: current, state: "pending",
          error: "补丁已更新，本次选择未发送。请重新核对改动后确认。",
        } : item));
        return;
      }
      if (value.type === "approval-receipt" || value.type === "approval-resolved" || value.type === "approval-error") {
        clearTimeout(receiptTimers.current.get(value.requestKey)); receiptTimers.current.delete(value.requestKey);
        setApprovals(previous => previous.map(item => item.requestKey !== value.requestKey || item.state === "resolved" ? item : {
          ...item, state: value.type === "approval-receipt" ? value.status : value.type === "approval-resolved" ? "resolved" : "unconfirmed",
          error: value.type === "approval-error" ? value.message : undefined,
          delivery: value.type === "approval-receipt" ? value.status : item.delivery,
        }));
        return;
      }
      if (value.type === "question-request") {
        if (questionGeneration.current.get(value.requestKey) !== current && !value.delivery) answerLocks.current.delete(value.requestKey);
        questionGeneration.current.set(value.requestKey, current);
        setQuestions(previous => {
          const prior = previous.find(item => item.requestKey === value.requestKey);
          if (prior?.generation === current && prior.state !== "pending" && !value.delivery) return previous;
          return [...previous.filter(item => item.requestKey !== value.requestKey),
            { ...value, generation: current, state: value.delivery || "pending" }];
        });
        return;
      }
      if (value.type === "question-receipt" || value.type === "question-resolved" || value.type === "question-error") {
        clearTimeout(answerTimers.current.get(value.requestKey)); answerTimers.current.delete(value.requestKey);
        setQuestions(previous => previous.map(item => item.requestKey !== value.requestKey ? item : {
          ...item, state: value.type === "question-receipt" ? value.status : value.type === "question-resolved" ? "resolved" : "unconfirmed",
          delivery: value.type === "question-receipt" ? value.status : item.delivery,
          error: value.type === "question-error" ? value.message : undefined,
        }));
        return;
      }
      let baseline: string[] | undefined;
      if ("itemId" in value) {
        const key = JSON.stringify([value.turnId, value.itemId]);
        if (!baselines.has(key)) baselines.set(key, historyRef.current.historyReady
          ? historyRef.current.messages.flatMap(item => item.id ? [item.id] : []) : undefined);
        baseline = baselines.get(key);
      }
      queued.push({ event: value, time: Date.now(), baseline });
      if (!frame) { frame = requestAnimationFrame(flush); fallback = setTimeout(flush, 250); }
    }
    function closed() {
      if (!alive || ended) return;
      ended = true; clearTimeout(connectDeadline); clearInterval(heartbeat); clearTimeout(watchdog); clearTimeout(fallback);
      if (socketRef.current === socket) socketRef.current = null;
      setApprovals(previous => previous.map(item => item.state === "submitting" ? { ...item, state: "unconfirmed" } : item));
      setQuestions(previous => previous.map(item => item.state === "submitting" ? { ...item, state: "unconfirmed" } : item));
      if (frame) { cancelAnimationFrame(frame); frame = 0; }
      const events = queued; queued = [];
      const next = updateItems(previous => markCodexWatchDisconnected(mergeCodexWatchBatch(previous, events, current), current));
      retainItems(current, next);
      updatePlans(previous => pauseCodexWatchPlans(previous, current));
      if (intent.revision === revision) { intent.revision++; intent.restore = false; }
      if (intent.usage?.generation === current) updateUsage({ ...intent.usage, stale: true });
      setEnabled(false);
      setStatus("disconnected");
    }
    socket.addEventListener("message", message);
    socket.addEventListener("close", closed);
    socket.addEventListener("error", closed);
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(fallback); clearTimeout(watchdog); clearTimeout(connectDeadline); clearInterval(heartbeat);
      const events = queued; queued = [];
      const next = markCodexWatchDisconnected(mergeCodexWatchBatch(itemsRef.current, events, current), current);
      itemsRef.current = next;
      retainItems(current, next);
      updatePlans(previous => pauseCodexWatchPlans(previous, current));
      if (flushRef.current === flush) flushRef.current = null;
      if (intent.usage?.generation === current) updateUsage({ ...intent.usage, stale: true });
      socket.removeEventListener("message", message);
      socket.removeEventListener("close", closed);
      socket.removeEventListener("error", closed);
      if (socketRef.current === socket) socketRef.current = null;
      socket.close();
    };
  }, [active, enabled, client, taskId, sessionId, intent, updateItems, retainItems, setApprovals, updatePlans, updateUsage]);

  const history = useMemo(() => indexCodexHistory(messages), [messages]);
  const visible = useMemo(() => visibleCodexWatch(items, history), [items, history]);
  function decide(approval: WatchApproval, choice: "accept" | "decline" | "cancel") {
    const socket = socketRef.current, key = approval.requestKey;
    const latest = approvalsRef.current.find(item => item.requestKey === key);
    if (!active || status !== "connected" || !socket || approval.state !== "pending" || decisionLocks.current.has(key)
        || latest?.state !== "pending" || latest.reviewToken !== approval.reviewToken || latest.generation !== generation.current
        || (choice === "accept" ? !approval.canAccept : choice !== approval.rejectDecision)) return;
    decisionLocks.current.add(key);
    setApprovals(previous => previous.map(item => item.requestKey === key ? { ...item, state: "submitting", error: undefined } : item));
    const timer = setTimeout(() => {
      receiptTimers.current.delete(key);
      setApprovals(previous => previous.map(item => item.requestKey === key && item.state === "submitting"
        ? { ...item, state: "unconfirmed", error: "回执等待超时，请在原端核验。" } : item));
    }, 15000);
    receiptTimers.current.set(key, timer);
    try { socket.send(JSON.stringify({ type: "approval-decision", requestKey: key, reviewToken: approval.reviewToken, decision: choice, confirm: true })); }
    catch {
      clearTimeout(timer); receiptTimers.current.delete(key);
      setApprovals(previous => previous.map(item => item.requestKey === key ? { ...item, state: "unconfirmed", error: "发送状态未确认，请在原端核验。" } : item));
    }
  }
  const answer = useCallback((question: WatchQuestion, answers: string[], skip: boolean) => {
    const socket = socketRef.current, key = question.requestKey;
    if (!active || status !== "connected" || !socket || question.generation !== generation.current || !question.canAnswer
        || question.state !== "pending" || answerLocks.current.has(key)) return;
    answerLocks.current.add(key);
    setQuestions(previous => previous.map(item => item.requestKey === key ? { ...item, state: "submitting", error: undefined } : item));
    const timer = setTimeout(() => {
      answerTimers.current.delete(key);
      setQuestions(previous => previous.map(item => item.requestKey === key && item.state === "submitting"
        ? { ...item, state: "unconfirmed", error: "回执等待超时，请在原端核验。" } : item));
    }, 15000);
    answerTimers.current.set(key, timer);
    try { socket.send(JSON.stringify({ type: "question-answer", requestKey: key, reviewToken: question.reviewToken, answers, skip, confirm: true })); }
    catch {
      clearTimeout(timer); answerTimers.current.delete(key);
      setQuestions(previous => previous.map(item => item.requestKey === key ? { ...item, state: "unconfirmed", error: "发送状态未确认，请在原端核验。" } : item));
    }
  }, [active, status]);
  return <section aria-label="Codex 原会话实时回复">
    <div className="kb-codex-watch-status">
      {status === "disconnected" ? <><span role="status">实时连接已断开，历史和草稿保留。</span>
          <button type="button" onClick={() => { intent.revision++; intent.restore = false; setEnabled(true); setStatus("connecting"); }}>重新连接</button></>
        : !enabled ? <button type="button" onClick={() => { intent.revision++; intent.restore = false; setEnabled(true); }}>连接原会话实时回复</button>
          : <span role="status">{!active ? "实时连接已暂停，返回对话后恢复" : status === "connected" ? "原会话实时回复已连接" : "正在连接原会话…"}</span>}
      {enabled && <button type="button" onClick={() => { flushRef.current?.(); intent.revision++; intent.restore = false; setEnabled(false); setStatus("idle"); updateItems(previous => markCodexWatchDisconnected(previous, generation.current)); }}>断开实时连接</button>}
      <small>仅在明确操作后发送 · 保密问题及其他权限请求在原窗口处理</small>
    </div>
    {intent.omitted && <small className="kb-history-note">部分较早实时片段未保留，请查看原会话历史。</small>}
    {usage && <RunUsage usage={{ ...usage.usage, source: "codex", scope: "thread" }} snapshot={usage} />}
    {plans.map(plan => <RunPlan key={plan.turnId} plan={plan.plan} ended={plan.ended} paused={plan.stale} truncated={plan.truncated}
      client={client} taskId={taskId} runId={JSON.stringify(["codex-watch", sessionId, plan.turnId])} />)}
    {approvals.map(approval => <CodexWatchApproval key={approval.requestKey} approval={approval}
      connected={active && enabled && status === "connected" && approval.generation === generation.current}
      decide={choice => decide(approval, choice)} />)}
    {questions.map(question => <CodexWatchQuestion key={JSON.stringify([question.requestKey, question.reviewToken])} question={question}
      connected={active && enabled && status === "connected" && question.generation === generation.current}
      client={client} scope={JSON.stringify([taskId, sessionId])} submit={answer} />)}
    {visible.map(item => item.kind === "command"
      ? <CodexWatchCommand key={JSON.stringify([item.turnId, item.itemId, item.generation])} item={item} />
      : item.kind === "files" ? <CodexWatchFiles key={JSON.stringify([item.turnId, item.itemId, item.generation])} item={item} />
      : item.kind === "tool" ? <CodexWatchTool key={JSON.stringify([item.turnId, item.itemId, item.generation])} item={item} />
      : <article key={JSON.stringify([item.turnId, item.itemId, item.generation])}
      className="kb-message assistant" data-kb-message-key={JSON.stringify(["codex-live", item.turnId, item.itemId, item.generation])}>
      <header><small>Codex · {item.kind === "plan" ? "计划" : "回复"}{item.complete ? item.recovered ? " · 原会话回读" : "" : item.stale ? " · 已停止更新" : " · 正在回复"}</small>
        <CopyText text={item.text} label={item.partial || item.truncated ? "复制当前片段" : "复制回复"} />
        <QuoteReply text={item.text} label={item.partial || item.truncated ? "引用当前片段" : "引用回复"} /></header>
      {item.partial && <small className="kb-history-note">接入前的内容暂未显示，完成后将回读完整回复。</small>}
      {item.stale && !item.complete && <small className="kb-history-note">实时片段可能不完整，请以原会话历史为准。</small>}
      {item.truncated && <small className="kb-history-note">回复过长，当前只显示前 100 万字。</small>}
      <StreamingConversationMarkdown text={item.text} streaming={!item.complete && !item.stale} immediate active={active} />
    </article>)}
  </section>;
}

