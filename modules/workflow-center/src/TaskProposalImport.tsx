import { useLayoutEffect, useRef, useState } from "react";
import { LocalSessionError, type BoardTask } from "./local-session-client";
import type { TaskConversationProps } from "./TaskConversation";
import { CopyText } from "./ConversationCopy";
import { editableProposalTask, matchesProposal, previewProposal, proposalLabels, proposalTemplate } from "./task-edit-proposal";

type Preview = ReturnType<typeof previewProposal>;
type Phase = "input" | "preview" | "checking" | "writing" | "unknown" | "verified";

export function TaskProposalImport({ task, client, available, close, verified }: Pick<TaskConversationProps, "client"> & {
  task: BoardTask; available: boolean; close: () => void; verified: (row: BoardTask) => void;
}) {
  const scope = client.draftScope();
  const [raw, setRaw] = useState("");
  const [phase, setPhase] = useState<Phase>("input");
  const [preview, setPreview] = useState<Preview>();
  const [message, setMessage] = useState("");
  const flight = useRef<AbortController | null>(null);
  const latest = useRef({ task, available });
  useLayoutEffect(() => { latest.current = { task, available }; }, [task, available]);
  useLayoutEffect(() => () => { flight.current?.abort(); flight.current = null; }, [client, scope, task.id]);
  const current = (request: AbortController) => flight.current === request && client.draftScope() === scope;
  const eligible = !!scope && available && editableProposalTask(task);
  const template = scope ? proposalTemplate(task, scope) : "";
  const expired = preview && preview.payload.revision !== task.revision;
  const busy = phase === "checking" || phase === "writing";

  function prepare() {
    setMessage("");
    try {
      if (!eligible) throw Error("当前任务状态待核验。");
      setPreview(previewProposal(raw, task, scope)); setPhase("preview");
    } catch (error) { setMessage((error as Error).message); }
  }

  async function submit(checkOnly: boolean) {
    if (flight.current || !preview || !scope || !available || (checkOnly ? phase !== "unknown" : phase !== "preview" || !eligible || expired)) return;
    const request = new AbortController();
    flight.current = request;
    const deadline = window.setTimeout(() => request.abort(), 15000);
    setPhase("checking"); setMessage("");
    const { payload } = preview;
    let sent = false;
    let readingResult = checkOnly;
    try {
      if (!checkOnly) {
        const fresh = await client.task(task.id, request.signal);
        if (!current(request)) return;
        if (!latest.current.available || latest.current.task.revision !== payload.revision || !editableProposalTask(latest.current.task)
          || fresh.id !== task.id || fresh.revision !== payload.revision || !editableProposalTask(fresh))
          throw Error("任务已变化或状态待核验，请刷新并重新预览。");
        setPhase("writing");
        sent = true;
        const receipt = await client.editTask(payload, request.signal);
        if (!current(request)) return;
        readingResult = true;
        if (!matchesProposal(receipt, payload)) throw Error("写入回执与提案不符。");
      }
      const row = await client.task(task.id, request.signal);
      if (!current(request)) return;
      if (!matchesProposal(row, payload)) throw Error("回读的版本或内容与提案不符。");
      setPhase("verified"); setMessage("已回读当前任务，revision " + row.revision + "，字段与提案一致。");
      verified(row);
    } catch (error) {
      if (!current(request)) return;
      const rejected = error instanceof LocalSessionError && [400, 401, 403, 404, 409, 422].includes(error.status);
      const unknown = readingResult || (sent && !rejected);
      const detail = request.signal.aborted ? "请求超时。"
        : error instanceof LocalSessionError && [401, 403].includes(error.status) ? "当前连接无权执行此操作。"
        : error instanceof Error ? error.message : "请求未完成";
      setPhase(unknown ? "unknown" : "input");
      setMessage(unknown ? "写入结果待核验。" + detail + " 可重新回读当前任务。" : detail);
    } finally {
      window.clearTimeout(deadline);
      if (flight.current === request) flight.current = null;
    }
  }

  return <section className="kb-task-new kb-proposal" aria-label="Agent 提案导入" data-kb-child-layer>
    <header><strong>导入 Agent 提案</strong><button type="button" data-kb-child-layer-close disabled={phase === "writing"}
      onClick={close}>{phase === "verified" || phase === "unknown" ? "关闭" : "取消导入"}</button></header>
    <small>{task.title} · {task.id} · revision {task.revision}</small>
    {phase === "input" && <>
      <details><summary>给 Agent 的提案模板</summary><p>保留任务库、任务 ID 和版本，在 changes 中填写需要修改的字段。</p>
        <pre>{template}</pre><CopyText text={template} label="复制当前任务提案模板" buttonText="复制模板" /></details>
      <label>Agent 返回的 JSON<textarea autoFocus rows={4} maxLength={120000} value={raw}
        onInput={event => { setRaw(event.currentTarget.value); setMessage(""); }} /></label>
      <button type="button" disabled={!eligible || !raw.trim()} onClick={prepare}>预览变更</button>
    </>}
    {preview && phase !== "input" && <><p>提案基于 revision {preview.payload.revision}</p>
      {preview.differences.map(diff => <div key={diff.field}><strong>{proposalLabels[diff.field]}</strong>
        <div>当前值<pre>{diff.before || "（空）"}</pre></div><div>拟写入<pre>{diff.after || "（空）"}</pre></div></div>)}</>}
    {phase === "preview" && <div className="kb-export-controls">
      <button type="button" onClick={() => { setPhase("input"); setMessage(""); }}>返回修改</button>
      <button type="button" className="kb-primary" disabled={!eligible || expired} onClick={() => void submit(false)}>确认写入当前任务</button>
      {expired && <span role="alert">任务版本已变化，请使用新模板。</span>}</div>}
    {busy && <span role="status">{phase === "writing" ? "正在写入并回读…" : "正在核验任务…"}</span>}
    {phase === "unknown" && <button type="button" disabled={!available} onClick={() => void submit(true)}>仅回读核验</button>}
    {message && <p role={phase === "verified" ? "status" : "alert"}>{message}</p>}
  </section>;
}
