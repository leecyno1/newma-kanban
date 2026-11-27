import { useEffect, useRef, useState } from "react";
import { LocalSessionError, type BoardTask, type BranchOptions, type createLocalSessionClient } from "./local-session-client";
import { createReceiptRecords } from "./receipt-records";

type BranchReceipt = { status: "idle" | "pending" | "unconfirmed" } | { status: "created"; id: string };
const useBranchReceipt = createReceiptRecords<BranchReceipt>();

export function SessionBranch({ task, client, changed, openTask, available = true }: {
  task: BoardTask; client: ReturnType<typeof createLocalSessionClient>;
  changed: () => Promise<void>; openTask: (id: string) => void;
  available?: boolean;
}) {
  const [options, setOptions] = useState<BranchOptions>();
  const [confirm, setConfirm] = useState(false);
  const [checking, setChecking] = useState(false), [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const alive = useRef(true), receipt = useBranchReceipt(client, task.id);
  const refreshing = useRef(false);
  const agent = task.tool === "opencode" ? "OpenCode" : task.tool === "claude" ? "Claude" : "Codex";
  const identity = useRef(task.id);
  identity.current = task.id;
  useEffect(() => { if (!available) setConfirm(false); }, [available]);
  useEffect(() => {
    alive.current = true;
    setConfirm(false); setError("");
    if (!expanded) { setOptions(undefined); return () => { alive.current = false; }; }
    const controller = new AbortController();
    setOptions(undefined); setChecking(true);
    void client.branchOptions(task.id, controller.signal).then(value => {
      if (!controller.signal.aborted) {
        setOptions(value);
        if (value.existingTaskId) receipt.set({ status: "created", id: value.existingTaskId });
      }
    }).catch(() => { if (!controller.signal.aborted) setError("分支入口暂不可读，请重新核验"); })
      .finally(() => { if (!controller.signal.aborted) setChecking(false); });
    return () => { alive.current = false; controller.abort(); };
  }, [task.id, task.revision, client, expanded, attempt]);
  async function create() {
    if (!available || checking || !options?.supported || !confirm || (receipt.get() && receipt.get()?.status !== "idle")) return;
    receipt.set({ status: "pending" }); setError("");
    const sourceId = task.id;
    let result: BoardTask;
    try {
      result = await client.createBranch(task.id, options.revision);
      if (!result.id) throw new Error("分支身份未确认");
    } catch (reason) {
      const rejected = reason instanceof LocalSessionError && reason.status >= 400 && reason.status < 500;
      if (receipt.get()?.status !== "created") receipt.set({ status: rejected ? "idle" : "unconfirmed" });
      if (alive.current && identity.current === sourceId) setConfirm(false);
      if (alive.current && identity.current === sourceId) setError((reason instanceof Error ? reason.message : "建立结果未确认") + "；不会自动启动或重复建立。");
      return;
    }
    receipt.set({ status: "created", id: result.id });
    try { await changed(); } catch { if (alive.current && identity.current === sourceId) setError("分支已建立，列表刷新失败，可手动打开已有分支。"); }
    if (alive.current && identity.current === sourceId) openTask(result.id);
  }
  async function refreshProjects() {
    if (!available || checking || refreshing.current) return;
    refreshing.current = true; setChecking(true); setError(""); setConfirm(false);
    const sourceId = task.id;
    try {
      await client.refreshExecutionTargets();
      if (alive.current && identity.current === sourceId) setAttempt(value => value + 1);
    } catch (reason) {
      if (alive.current && identity.current === sourceId) setError(reason instanceof Error ? reason.message : "工程刷新失败，请重试");
    } finally { refreshing.current = false; if (alive.current && identity.current === sourceId) setChecking(false); }
  }
  const status = receipt.value?.status, branchId = receipt.value?.status === "created" ? receipt.value.id : options?.existingTaskId;
  return <details className="kb-native kb-session-branch" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}><summary>在看板中分支续聊</summary>
    <p>保留原会话，另建任务。首次启动时由 {agent} 继承当时已保存的原生上下文，不使用最近 60 条片段拼接；之后两条会话各自推进。</p>
    {branchId ? <button onClick={() => openTask(branchId)}>打开已有分支</button>
      : status === "pending" ? <><small role="status">分支正在建立，请等待结果；切换卡片不会重复提交。</small>
        <button type="button" disabled={!available || checking} onClick={() => setAttempt(value => value + 1)}>核验分支结果</button></>
      : status === "unconfirmed" ? <><small role="status">{checking ? "正在核验分支…" : options ? "尚未查到分支，不能确认创建失败；请稍后再次核验。" : "分支结果待核验，不会重复提交。"}</small>
        <button type="button" disabled={!available || checking} onClick={() => setAttempt(value => value + 1)}>核验分支结果</button></>
      : options?.supported ? <><small>{options.targetLabel} · {agent} 原生 · 默认只读</small>
        <label className="kb-run-confirm"><input type="checkbox" checked={confirm} disabled={!available || checking} onChange={e => setConfirm(e.target.checked)} />确认只建立分支任务，稍后由我启动；原会话不变</label>
        <button disabled={!available || !confirm || checking} onClick={() => void create()}>建立并打开分支</button></>
      : <small>{options?.reason || (error ? "" : "正在核对原工程…")}</small>}
    {!branchId && status !== "pending" && status !== "unconfirmed" && (error || options && !options.supported) && <button type="button" disabled={!available || checking} onClick={() => setAttempt(value => value + 1)}>重新核验分支状态</button>}
    {!branchId && status !== "pending" && status !== "unconfirmed" && options?.targetRefresh && !options.supported && <button type="button" disabled={!available || checking} onClick={() => void refreshProjects()}>刷新原会话工程</button>}
    {error && <p role="alert" className="kb-inline-error">{error}</p>}
  </details>;
}
