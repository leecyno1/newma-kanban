import { memo, useEffect, useId, useRef, useState } from "react";
import { LocalSessionError, type BoardRun, type NativeRevertPreview, type NativeRevertReceipt, type createLocalSessionClient } from "./local-session-client";
import { composerStorage } from "./composer-storage";
import { FileReferenceLink, ReferenceRun } from "./FileReferences";

export const RunNativeRevert = memo(function RunNativeRevert({ run, client, available, revision, changed }: {
  run: BoardRun; client: ReturnType<typeof createLocalSessionClient>; available: boolean; revision: number; changed?: () => Promise<void>;
}) {
  const panel = useId(), scope = client.draftScope?.();
  const historyOnly = run.request?.adapter === "codex-native";
  const base = JSON.stringify([scope, run.taskId, run.id]);
  const identity = JSON.stringify([base, revision, run.completedAt]);
  const storage = composerStorage(client, "native-revert", JSON.stringify([run.taskId, run.id]));
  const [open, setOpen] = useState(false), [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ identity: string; value: NativeRevertPreview }>();
  const [local, setLocal] = useState<{ base: string; value?: NativeRevertReceipt }>(() => ({ base, value: run.nativeRevert || storage.read<NativeRevertReceipt>().value }));
  const [loading, setLoading] = useState(false), [working, setWorking] = useState(false);
  const [agreed, setAgreed] = useState(false), [error, setError] = useState("");
  const current = useRef(base), action = useRef(false), operation = useRef<AbortController | null>(null);
  current.current = base;
  const receipt = local.base === base ? local.value : run.nativeRevert;
  const unresolved = receipt?.status === "submitting" || receipt?.status === "unconfirmed";
  const preview = snapshot?.identity === identity ? snapshot.value : undefined;
  const remote = JSON.stringify(run.nativeRevert);
  useEffect(() => {
    current.current = base;
    setLocal({ base, value: run.nativeRevert || storage.read<NativeRevertReceipt>().value });
    setWorking(false); setAttempt(0);
    return () => { current.current = ""; operation.current?.abort(); operation.current = null; action.current = false; };
  }, [base]);
  useEffect(() => { if (run.nativeRevert) setLocal({ base, value: run.nativeRevert }); }, [base, remote]);
  useEffect(() => {
    setSnapshot(undefined); setError(""); setAgreed(false); setLoading(false);
    if (!open || !available || unresolved || receipt?.status === "applied" && !attempt) return;
    const controller = new AbortController();
    const valid = () => !controller.signal.aborted && current.current === base && scope === client.draftScope?.();
    setLoading(true);
    const deadline = setTimeout(() => {
      controller.abort();
      if (current.current === base && scope === client.draftScope?.()) { setLoading(false); setError("预览等待超时，尚未执行；可重新读取。"); }
    }, 15000);
    void client.nativeRevertPreview(run.taskId, run.id, controller.signal).then(value => {
      if (valid()) {
        if (historyOnly && (value.effect !== "history" || value.action !== "undo" || value.files.length))
          throw new Error("撤回影响范围未确认，尚未执行。");
        setSnapshot({ identity, value });
      }
    }).catch(reason => { if (valid()) setError(reason instanceof Error ? reason.message : "原生预览暂不可读"); })
      .finally(() => { clearTimeout(deadline); if (valid()) setLoading(false); });
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [open, available, identity, client, attempt, unresolved, receipt?.status]);

  function record(value: NativeRevertReceipt) {
    storage.save(["submitting", "unconfirmed"].includes(value.status) ? value : undefined);
    if (current.current === base && scope === client.draftScope?.()) {
      setLocal({ base, value }); setAttempt(0); setSnapshot(undefined); setAgreed(false);
    }
  }
  async function operate(readOnly = false) {
    if (action.current || !readOnly && (!available || !preview || !agreed || unresolved) || readOnly && !receipt) return;
    const pending: NativeRevertReceipt = readOnly ? receipt! : { requestId: crypto.randomUUID(),
      previewToken: preview!.previewToken, action: preview!.action, status: "submitting" };
    if (!readOnly && storage.save(pending)) { setError("无法保存核验标记，本次未执行。"); return; }
    action.current = true; setWorking(true); setError("");
    if (!readOnly) setLocal({ base, value: pending });
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 20000);
    operation.current = controller;
    try {
      const value = readOnly ? await client.nativeRevertReceipt(run.taskId, run.id, pending.requestId, controller.signal)
        : await client.applyNativeRevert(run.taskId, run.id, revision,
          { requestId: pending.requestId, previewToken: pending.previewToken, action: pending.action }, controller.signal);
      if (current.current !== base || scope !== client.draftScope?.()) return;
      if (value) record(value);
      else setError("尚未读到原回执，不代表没有执行；请在原 CLI 核验，不要重试写入。");
    } catch (reason) {
      if (current.current !== base || scope !== client.draftScope?.()) return;
      if (readOnly) setError("原回执暂不可读；未重新提交。");
      else {
        const rejected = reason instanceof LocalSessionError && reason.status >= 400 && reason.status < 500;
        record({ ...pending, status: rejected ? "rejected" : "unconfirmed",
          error: rejected ? reason.message : "结果待核验，请读取原回执；不会自动重试。" });
      }
    } finally {
      clearTimeout(deadline);
      if (operation.current === controller) {
        operation.current = null; action.current = false;
        if (current.current === base && scope === client.draftScope?.()) { setWorking(false); void changed?.(); }
      }
    }
  }
  const redo = preview?.action === "redo";
  return <div className="kb-run-branch">
    <button type="button" data-kb-native-revert-trigger data-kb-native-revert-kind={historyOnly ? "history" : "files"} aria-expanded={open} aria-controls={panel}
      disabled={!available && !open && !receipt} onClick={() => setOpen(value => !value)}>{historyOnly ? "撤回此轮上下文" : "撤销／恢复此轮"}</button>
    {open && <div className="kb-branch-confirm" id={panel}>
      <p>{historyOnly ? "Codex 只从后续模型上下文撤回此轮需求、补充和回复；当前文件不变，终端、MCP 和外部系统操作不会恢复。不提供一键恢复已撤回上下文，也不会自动完成或归档任务。"
        : "OpenCode 原生撤销会同时撤回此轮需求、回复和追踪文件；不会撤销终端、MCP 或外部系统操作，也不会自动完成或归档任务。"}</p>
      {receipt && <p role="status">{receipt.status === "applied" ? receipt.action === "undo"
        ? historyOnly ? "此轮已从 Codex 上下文撤回；文件不变，审计记录仍保留。" : "此轮已从 OpenCode 上下文撤销；审计记录仍保留。"
        : "此轮对话和原生文件快照已恢复。"
        : receipt.status === "rejected" ? receipt.error || "本次未执行，请重新预览。"
        : "原生撤销／恢复结果尚未确认，请读取原回执；不要重复提交。"}</p>}
      {unresolved ? <button type="button" disabled={working} onClick={() => void operate(true)}>读取原回执</button>
        : !available ? <small>连接或任务状态已变化；仅最新结束轮次可操作。</small>
        : loading ? <small role="status">{historyOnly ? "正在核对最近一轮上下文…可收起停止等待。" : "正在读取原生快照…可收起停止等待。"}</small>
        : preview ? <>
          <p>{historyOnly ? "仅撤回这一次原生轮次，较早对话保留。继续提问时不会再发送本轮上下文。" : redo ? "恢复会覆盖整个保存快照的当前差异，可能包含撤销后在其他文件中的新编辑。" : "将撤销此轮及本轮已投递补充的消息和文件变更。"}</p>
          <small>{preview.targetLabel} · {historyOnly ? "不改文件" : `${preview.files.length} 个受影响文件`}</small>
          {!historyOnly && preview.files.length > 0 && <ReferenceRun.Provider value={run.id}>
            <small>点击文件名核对；查看的是当前磁盘内容，不是回退前后差异。</small>
            <ul className="kb-checkpoint-files" aria-label="原生撤销涉及文件">{preview.files.map(path => <li key={path}>
              <FileReferenceLink href={path} literal expectedTargetId={run.request.targetId}><code>{path}</code></FileReferenceLink>
            </li>)}</ul>
          </ReferenceRun.Provider>}
          {!historyOnly && !preview.files.length && <small>文件没有差异，仍会改变原生对话上下文。</small>}
          <label><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} />{historyOnly ? "已确认只撤回上下文，文件与外部操作不会恢复" : "已核对对话和文件影响，并停止其他工具编辑此工程"}</label>
          <button type="button" disabled={!agreed || working} onClick={() => void operate()}>{historyOnly ? "确认撤回此轮上下文" : redo ? "确认恢复此轮及快照" : "确认撤销此轮及文件"}</button>
        </> : null}
      {available && !unresolved && !loading && !(historyOnly && receipt?.status === "applied") && <button type="button" onClick={() => setAttempt(value => value + 1)}>{historyOnly ? "重新读取撤回预览" : "重新读取撤销／恢复预览"}</button>}
      {error && <p role="alert" className="kb-inline-error">{error}</p>}
    </div>}
  </div>;
});

