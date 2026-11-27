import { memo, useEffect, useId, useRef, useState } from "react";
import { LocalSessionError, type BoardRun, type FileCheckpointPreview, type FileCheckpointReceipt, type createLocalSessionClient } from "./local-session-client";
import { composerStorage } from "./composer-storage";
import { FileReferenceLink, ReferenceRun } from "./FileReferences";

export const RunFileCheckpoint = memo(function RunFileCheckpoint({ run, client, available, revision, restoreAvailable = false, changed }: {
  run: BoardRun; client: ReturnType<typeof createLocalSessionClient>; available: boolean; revision: number;
  restoreAvailable?: boolean; changed?: () => Promise<void>;
}) {
  const panelId = useId();
  const [open, setOpen] = useState(false), [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ identity: string; value: FileCheckpointPreview }>();
  const [loading, setLoading] = useState(false), [error, setError] = useState("");
  const [agreed, setAgreed] = useState(false), [working, setWorking] = useState(false), [reading, setReading] = useState(false);
  const scope = client.draftScope?.();
  const base = JSON.stringify([scope, run.taskId, run.id]);
  const storage = composerStorage(client, "file-restore", JSON.stringify([run.taskId, run.id]));
  const [local, setLocal] = useState<{ base: string; value?: FileCheckpointReceipt }>(() => ({ base, value: run.fileRestore || storage.read<FileCheckpointReceipt>().value }));
  const current = useRef(base), action = useRef(false), operation = useRef<AbortController | null>(null);
  current.current = base;
  useEffect(() => {
    current.current = base;
    setWorking(false); setReading(false);
    return () => { current.current = ""; operation.current?.abort(); operation.current = null; action.current = false; };
  }, [base]);
  const remote = JSON.stringify(run.fileRestore);
  useEffect(() => { setLocal({ base, value: run.fileRestore || storage.read<FileCheckpointReceipt>().value }); }, [base, remote]);
  const receipt = local.base === base ? local.value : run.fileRestore;
  const unresolved = receipt?.status === "submitting" || receipt?.status === "unconfirmed";
  const finished = receipt?.status === "restored";
  const identity = JSON.stringify([scope, run.taskId, run.id, run.completedAt, revision]);
  const preview = snapshot?.identity === identity ? snapshot.value : undefined;
  useEffect(() => {
    setSnapshot(undefined); setError(""); setLoading(false); setAgreed(false);
    if (!open || !available || unresolved || finished) return;
    const controller = new AbortController();
    const sameScope = () => scope === client.draftScope?.();
    setLoading(true);
    const deadline = setTimeout(() => {
      controller.abort();
      if (sameScope()) { setLoading(false); setError("预览等待超时，未恢复文件；可重新读取。"); }
    }, 15000);
    void client.fileCheckpointPreview(run.taskId, run.id, controller.signal).then(value => {
      if (!controller.signal.aborted && sameScope()) setSnapshot({ identity, value });
    }).catch(reason => {
      if (!controller.signal.aborted && sameScope()) setError(reason instanceof Error ? reason.message : "检查点暂不可读");
    }).finally(() => { clearTimeout(deadline); if (!controller.signal.aborted && sameScope()) setLoading(false); });
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [open, available, identity, client, attempt, unresolved, finished]);

  function record(value: FileCheckpointReceipt) {
    storage.save(["submitting", "unconfirmed"].includes(value.status) ? value : undefined);
    if (current.current === base && client.draftScope?.() === scope) {
      setLocal({ base, value });
      if (value.status === "rejected") { setSnapshot(undefined); setAgreed(false); }
    }
  }
  async function restore() {
    if (action.current || !available || !restoreAvailable || !preview?.restoreToken || !agreed || unresolved || finished) return;
    const pending: FileCheckpointReceipt = { requestId: crypto.randomUUID(), previewToken: preview.restoreToken, status: "submitting" };
    if (storage.save(pending)) { setError("无法保存本标签页的核验标记，本次未恢复文件。"); return; }
    action.current = true; setWorking(true); setError(""); setLocal({ base, value: pending });
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 20000);
    operation.current = controller;
    try {
      record(await client.restoreFileCheckpoint(run.taskId, run.id, revision, pending.requestId, pending.previewToken, controller.signal));
    } catch (reason) {
      const rejected = reason instanceof LocalSessionError && reason.status >= 400 && reason.status < 500;
      record({ ...pending, status: rejected ? "rejected" : "unconfirmed", error: rejected ? reason.message : "确认结果待核验，请读取恢复回执；不会自动重试。" });
    } finally {
      clearTimeout(deadline);
      if (operation.current === controller) {
        operation.current = null; action.current = false;
        if (current.current === base) { setWorking(false); void changed?.(); }
      }
    }
  }
  async function readReceipt() {
    if (action.current) return;
    action.current = true; setReading(true); setError("");
    const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 15000);
    operation.current = controller;
    try {
      const value = await client.fileCheckpointReceipt(run.taskId, run.id, controller.signal);
      if (current.current !== base || client.draftScope?.() !== scope) return;
      if (value) record(value);
      else setError("尚未读到恢复回执；不代表没有执行，请先在原 CLI 核验，不要重新提交。");
    } catch {
      if (current.current === base) setError("恢复回执暂不可读；未重新提交，请稍后再读取。");
    } finally {
      clearTimeout(deadline);
      if (operation.current === controller) {
        operation.current = null; action.current = false;
        if (current.current === base) { setReading(false); void changed?.(); }
      }
    }
  }
  return <div className="kb-run-branch">
    <button type="button" data-kb-file-checkpoint-trigger disabled={!available && !open && !receipt} aria-expanded={open} aria-controls={panelId}
      onClick={() => setOpen(value => !value)}>文件回退预览</button>
    {open && <div className="kb-branch-confirm" id={panelId}>
      <p>对比此轮首条需求之前的原生文件检查点。只覆盖 Claude 原生追踪的文件，不代表终端、MCP 或外部操作均可撤销；对话历史不会回退。</p>
      {(run.status === "failed" || run.status === "cancelled") && <small>本轮{run.status === "failed" ? "失败" : "已取消"}。恢复文件不会将任务标为完成，也不会重新执行需求。</small>}
      {receipt && <p role="status">{receipt.status === "restored" ? `已恢复 ${receipt.files?.length ?? ""} 个文件至此轮需求之前；对话历史未回退。`
        : receipt.status === "submitting" ? "文件回退已提交，结果尚未确认；可读取恢复回执。"
        : receipt.status === "unconfirmed" ? "文件回退结果待核验；请在原 CLI 核验，不要重复提交。"
        : receipt.error || "本次未恢复文件，请重新预览并确认。"}</p>}
      {receipt?.status === "rejected" && !preview && available && !loading && <button type="button" onClick={() => setAttempt(value => value + 1)}>重新读取预览</button>}
      {unresolved ? <button type="button" disabled={working || reading} onClick={() => void readReceipt()}>{reading ? "正在读取回执…" : "读取恢复回执"}</button>
      : finished ? null : !available ? <small role="status">连接或任务状态已变化，请结束执行并重新核验。</small>
      : loading ? <small role="status">正在读取原生检查点…可收起停止等待。</small>
      : preview ? <>
        <small>{preview.targetLabel} · {preview.files.length} 个文件{preview.insertions === undefined ? "" : ` · 当前新增 ${preview.insertions} 行`}{preview.deletions === undefined ? "" : ` · 当前删除 ${preview.deletions} 行`}</small>
        {preview.files.length ? <ReferenceRun.Provider value={run.id}>
          <small>点击文件名核对；查看的是当前磁盘内容，不是回退前后差异。</small>
          <ul className="kb-checkpoint-files" aria-label="检查点涉及文件">{preview.files.map(path => <li key={path}>
            <FileReferenceLink href={path} literal expectedTargetId={run.request.targetId}><code>{path}</code></FileReferenceLink>
          </li>)}</ul>
        </ReferenceRun.Provider>
          : <small>原生检查点与当前文件没有差异。</small>}
        {restoreAvailable && preview.restoreToken ? <>
          <label><input type="checkbox" checked={agreed} onChange={event => setAgreed(event.target.checked)} />已核对清单并停止其他工具对此工程的编辑，确认覆盖这些文件的当前版本</label>
          <button type="button" disabled={!agreed || working} onClick={() => void restore()}>确认恢复文件</button>
        </> : <small role="status">{preview.restoreNote || "仅预览，未恢复文件；当前连接未开放恢复确认。"}</small>}
        <button type="button" disabled={working} onClick={() => setAttempt(value => value + 1)}>重新读取预览</button>
      </> : null}
      {error && <><p role="alert" className="kb-inline-error">{error}</p>
        {available && !unresolved && !finished && <button type="button" onClick={() => setAttempt(value => value + 1)}>重新读取预览</button>}</>}
    </div>}
  </div>;
});
