import { useEffect, useRef, useState } from "react";
import { LocalSessionError, type BoardRun, type BranchOptions, type CheckpointPosition, type createLocalSessionClient } from "./local-session-client";
import { useCheckpointReceipt } from "./checkpoint-receipt";

type BranchProps = {
  revision: number; client: ReturnType<typeof createLocalSessionClient>; available: boolean;
  changed: () => Promise<void>; openTask: (id: string) => void;
};

export function RunBranch({ run, ...props }: BranchProps & { run: BoardRun }) {
  return <CheckpointBranch {...props} taskId={run.taskId} checkpointId={run.id} tool={run.request.adapter === "opencode-native" ? "opencode" : run.request.adapter === "claude-native" ? "claude" : "codex"} />;
}

export function SourceMessageBranch({ messageId, position, ...props }: BranchProps & {
  taskId: string; messageId: string; position: CheckpointPosition; tool: "claude" | "codex";
}) {
  return <CheckpointBranch {...props} checkpointId={messageId} sourceHistory initialPosition={position} />;
}

/** Both entry points share confirmation/recovery; neither starts execution. */
function CheckpointBranch({ taskId, checkpointId, tool, sourceHistory = false, initialPosition, revision, client, available, changed, openTask }: BranchProps & {
  taskId: string; checkpointId: string; tool: "claude" | "codex" | "opencode"; sourceHistory?: boolean; initialPosition?: CheckpointPosition;
}) {
  const [position, setPosition] = useState<CheckpointPosition | undefined>(initialPosition);
  const [optionSnapshot, setOptionSnapshot] = useState<{ identity: string; value: BranchOptions }>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(true);
  const identity = useRef("");
  const connection = useRef(client);
  const receipt = useCheckpointReceipt(client, JSON.stringify([taskId, checkpointId, sourceHistory, position]));
  connection.current = client;
  identity.current = JSON.stringify([receipt.scope, taskId, checkpointId, sourceHistory, position]);
  const options = optionSnapshot?.identity === identity.current ? optionSnapshot.value : undefined;
  const setOptions = (value?: BranchOptions) => setOptionSnapshot(value ? { identity: identity.current, value } : undefined);
  const sameScope = () => client.draftScope?.() === receipt.scope;
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    setOptions(undefined); setError(""); setLoading(false);
    if (!position || !available) return;
    const controller = new AbortController();
    const afterRejection = receipt.get()?.status === "rejected";
    setLoading(true);
    const deadline = setTimeout(() => {
      controller.abort();
      if (sameScope()) {
        setLoading(false);
        if (receipt.get()?.status !== "created") setError("历史位置读取超时，请重新核验；不会重复创建。");
      }
    }, 10000);
    const read = sourceHistory ? client.sourceBranchOptions : client.checkpointOptions;
    void read(taskId, checkpointId, position, controller.signal).then(value => {
      if (controller.signal.aborted || !sameScope()) return;
      if (value.existingTaskId) { setOptions(value); receipt.set({ status: "created", id: value.existingTaskId }); }
      else if (receipt.get()?.status === "rejected") {
        if (afterRejection) { setOptions(value); receipt.set({ status: "idle" }); }
      } else setOptions(value);
    }).catch(reason => {
      if (!controller.signal.aborted && sameScope() && receipt.get()?.status !== "created") setError(reason instanceof Error ? reason.message : "历史位置暂不可读");
    }).finally(() => { clearTimeout(deadline); if (!controller.signal.aborted && sameScope()) setLoading(false); });
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [taskId, checkpointId, revision, position, client, available, attempt, sourceHistory, receipt.scope]);

  async function open(id: string, source: string) {
    if (!sameScope()) return;
    try {
      await changed();
      if (alive.current && identity.current === source && connection.current === client && sameScope()) openTask(id);
    } catch {
      if (alive.current && identity.current === source && connection.current === client && sameScope()) setError("分支已建立，列表刷新失败；可重试打开，不会再次创建");
    }
  }
  async function createOrOpen() {
    if (!sameScope()) { setError("任务库已切换，请重新核对历史位置；本次未建立。"); return; }
    if (!available || !position || !options?.supported || loading || (receipt.get() && receipt.get()?.status !== "idle")) return;
    const source = identity.current;
    if (!receipt.set({ status: "pending" })) return;
    setError("");
    try {
      const create = sourceHistory ? client.createSourceBranch : client.createCheckpointBranch;
      const result = await create(taskId, checkpointId, position, options.revision);
      if (!result.id) throw Error("分支身份未确认");
      if (receipt.get()?.status === "created") return;
      receipt.set({ status: "created", id: result.id });
      await open(result.id, source);
    } catch (reason) {
      if (receipt.get()?.status === "created") return;
      const rejected = reason instanceof LocalSessionError && [400, 401, 403, 404, 409, 422].includes(reason.status);
      receipt.set({ status: rejected ? "rejected" : "unconfirmed" });
      if (alive.current && identity.current === source && connection.current === client && sameScope()) {
        setOptions(undefined);
        setError((reason instanceof Error ? reason.message : "创建结果待核验") + (rejected ? "；本次未建立，请重新核对后再确认。" : "；请核验结果，不会自动重发。"));
      }
    }
  }
  const receiptStatus = receipt.value?.status;
  const branchId = receipt.value?.status === "created" ? receipt.value.id : options?.existingTaskId;
  const unresolved = receiptStatus === "pending" || receiptStatus === "unconfirmed";
  return <div className="kb-run-branch" aria-label={sourceHistory ? "原历史消息分支" : "历史轮次分支"}>
    {!sourceHistory && <div className="kb-native-toolbar">
      <button type="button" disabled={!available || unresolved} aria-expanded={position === "before"}
        onClick={() => setPosition(position === "before" ? undefined : "before")}>修改并分支</button>
      <button type="button" disabled={!available || unresolved} aria-expanded={position === "after"}
        onClick={() => setPosition(position === "after" ? undefined : "after")}>从此轮继续</button>
    </div>}
    {position && <div className="kb-branch-confirm">
      <p>{sourceHistory
        ? position === "before" ? "从这条需求之前建立分支，原需求放入新卡草稿供你修改。" : "从这条已结束回复建立分支，不包含之后的对话。"
        : position === "before" ? "新分支保留此轮之前的上下文，将本轮需求放入草稿供你修改。" : "新分支保留到此轮结束的上下文，不包含后续轮次。"}
        原对话不变，不回退工程文件；附件和工具权限不会复制。创建后由你发送，才开始执行。</p>
      {sourceHistory && tool === "codex" && <small>Codex 按轮次分支，仅支持每轮首条需求或最终回复；轮中补充不能单独截断。</small>}
      {!sourceHistory && tool === "opencode" && position === "before" && <small>只将首条需求放入新草稿；本轮补充不会自动放入草稿，请按需补充。</small>}
      {branchId ? <button type="button" disabled={!available} onClick={() => void open(branchId, identity.current)}>打开已有分支</button>
      : unresolved ? <><small role="status">{loading ? "正在核验分支…" : "创建结果待核验；不会重复创建，也不会自动启动。"}</small>
        <button type="button" disabled={!available || loading} onClick={() => setAttempt(value => value + 1)}>核验创建结果</button></>
      : receiptStatus === "rejected" ? <small role="status">本次未建立，请重新核对历史位置。</small>
      : loading ? <small role="status">正在核对历史位置…</small> : options?.supported ? <>
        <small>{options.targetLabel} · {tool === "opencode" ? "OpenCode" : tool === "claude" ? "Claude" : "Codex"} · 独立待办卡片</small>
        <button type="button" disabled={!available} onClick={() => void createOrOpen()}>确认创建分支并打开</button>
      </> : <small>{options?.reason || (!available ? "连接恢复后再操作" : "")}</small>}
      {error && <p role="alert" className="kb-inline-error">{error}</p>}
      {receipt.note && <p role="status" className="kb-inline-error">{receipt.note}</p>}
      {!loading && (error || receiptStatus === "rejected") && !unresolved && !branchId && <button type="button" disabled={!available} onClick={() => setAttempt(value => value + 1)}>重新核对历史位置</button>}
    </div>}
  </div>;
}
