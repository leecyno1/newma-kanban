import { useEffect, useRef, useState } from "react";
import type { BoardTask, TaskPriority } from "./local-session-client";
import { EMPTY_PRIORITY, taskPriorityReview, taskPriorityWork } from "./task-priority";

function answerValue(answer: boolean | null) {
  return answer === null ? "" : answer ? "yes" : "no";
}

function fromAnswer(value: string) {
  return value === "" ? null : value === "yes";
}

export function TaskPriorityDialog({ task, latest, priorityDate, writing, canSave, close, save, next }: {
  task: BoardTask; latest?: BoardTask; writing: boolean; canSave: boolean; close: () => void;
  priorityDate: string;
  save: (task: BoardTask, priority: TaskPriority) => Promise<void>;
  next?: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [assessment, setAssessment] = useState(task.priority ?? EMPTY_PRIORITY);
  const [baseRevision, setBaseRevision] = useState(task.priorityRevision ?? 0);
  const [baseWork, setBaseWork] = useState(() => taskPriorityWork(task));
  const [error, setError] = useState("");
  const conflict = !!latest && (latest.priorityRevision ?? 0) !== baseRevision;
  const latestWork = latest ? taskPriorityWork(latest) : null;
  const workChanged = !!latest && latestWork !== baseWork;
  const submitDisabled = writing || !canSave || !latest || conflict || workChanged;
  const savedPriority = latest?.priority ?? EMPTY_PRIORITY;
  const review = latest && taskPriorityReview(latest, priorityDate);
  const acceptLatest = (keepDraft: boolean) => {
    if (!latest) return;
    if (!keepDraft) setAssessment(savedPriority);
    setBaseRevision(latest.priorityRevision ?? 0);
    setError("");
  };
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  return <dialog ref={dialog} className="kb-dialog kb-form-dialog kb-assessment" aria-label="评估优先级" onCancel={event => {
    event.preventDefault();
    if (!writing) close();
  }}>
    <form onSubmit={async event => {
      event.preventDefault();
      if (submitDisabled || !latest) return;
      const advance = (event.nativeEvent as SubmitEvent).submitter?.getAttribute("name") === "next" ? next : undefined;
      setError("");
      try { await save(latest, assessment); (advance ?? close)(); }
      catch (reason) { setError(reason instanceof Error ? reason.message : "保存结果待核验，请刷新"); }
    }}>
      <header><h2>评估优先级</h2><button type="button" aria-label="关闭评估" disabled={writing} onClick={close}>×</button></header>
      <p className="kb-muted">{task.title}</p>
      {review && <p className="kb-priority-review">{review}</p>}
      <div className="kb-assessment-axes">
        <label>重要性
          <select autoFocus aria-label="重要性" value={answerValue(assessment.important)} onChange={event => {
            setAssessment({ ...assessment, important: fromAnswer(event.target.value) });
          }}>
            <option value="">待判断</option><option value="yes">重要</option><option value="no">一般</option>
          </select>
          <small>如果不做，关键交付、用户使用、数据安全或关键下游是否会受到明显影响？</small>
        </label>
        <label>紧急性
          <select aria-label="紧急性" value={answerValue(assessment.urgent)} onChange={event => {
            setAssessment({ ...assessment, urgent: fromAnswer(event.target.value) });
          }}>
            <option value="">待判断</option><option value="yes">紧急</option><option value="no">缓和</option>
          </select>
          <small>等到下次处理，会错过最晚开工时间、让别人继续停工，或让损失扩大吗？</small>
        </label>
      </div>
      <label>复杂度（可选）
        <select aria-label="复杂度" value={assessment.complexity ?? ""} onChange={event => {
          const value = event.target.value;
          setAssessment({ ...assessment, complexity: value === "simple" || value === "complex" ? value : null });
        }}>
          <option value="">未标记</option><option value="simple">简单</option><option value="complex">复杂</option>
        </select>
      </label>
      <div className="kb-form-row">
        <label>判断依据（可选）
          <input maxLength={240} value={assessment.reason ?? ""} onChange={event => {
            setAssessment({ ...assessment, reason: event.target.value || undefined });
          }} />
        </label>
        <label>复核日期（可选）
          <input type="date" min="0001-01-01" max="9999-12-31" value={assessment.reviewOn ?? ""} onChange={event => {
            setAssessment({ ...assessment, reviewOn: event.target.value || undefined });
          }} />
        </label>
      </div>
      {conflict && <div role="status">
        <p className="kb-inline-error">最新评估 · {savedPriority.important == null ? "重要性待判断" : savedPriority.important ? "重要" : "一般"} · {savedPriority.urgent == null ? "紧急性待判断" : savedPriority.urgent ? "紧急" : "缓和"}
          {savedPriority.complexity && (savedPriority.complexity === "complex" ? " · 复杂" : " · 简单")}</p>
        {savedPriority.reason && <p>依据 · {savedPriority.reason}</p>}
        {savedPriority.reviewOn && <p>复核日期 · {savedPriority.reviewOn}</p>}
        <div className="kb-form-end">
          <button type="button" disabled={writing} onClick={() => acceptLatest(false)}>使用最新评估</button>
          <button type="button" disabled={writing} onClick={() => acceptLatest(true)}>保留我的选择</button>
        </div>
      </div>}
      {workChanged && <div role="status">
        <p className="kb-inline-error">{latestWork ? "会话已进入新轮次，请核对当前评估。" : "当前轮次暂未识别，请核对当前评估。"}</p>
        <button type="button" disabled={writing} onClick={() => { setBaseWork(latestWork); setError(""); }}>
          {latestWork ? "确认按新轮次评估" : "确认按当前会话评估"}
        </button>
      </div>}
      {error && !conflict && !workChanged && <p className="kb-inline-error" role="alert">{error}</p>}
      <div className="kb-form-end kb-priority-submit"><span>{canSave && latest ? "" : "刷新连接后可保存"}</span>
        <button className="kb-primary" disabled={submitDisabled}>{writing ? "保存中…" : "保存评估"}</button>
        {next && <button type="submit" name="next" disabled={submitDisabled}>保存并评下一张</button>}
      </div>
    </form>
  </dialog>;
}
