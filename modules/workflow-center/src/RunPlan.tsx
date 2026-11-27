import { memo } from "react";
import type { NativePlan } from "./run-stream-model";
import { useConversationExpansion } from "./conversation-reading";
import { useConversationPlan } from "./ConversationPlan";

const labels = { pending: "待做", in_progress: "进行中", completed: "已完成", cancelled: "已取消" };

export const RunPlan = memo(function RunPlan({ plan, ended, paused = false, truncated = false, client, taskId, runId }: {
  plan?: NativePlan; ended: boolean; paused?: boolean; truncated?: boolean; client: object; taskId: string; runId: string;
}) {
  const [open, setOpen] = useConversationExpansion(client, taskId, JSON.stringify([runId, "plan"]), false);
  const element = useConversationPlan(plan, ended, paused, truncated);
  if (!plan) return null;
  const done = plan.steps.filter(step => step.status === "completed").length;
  const current = !ended && !paused && plan.steps.find(step => step.status === "in_progress");
  const outstanding = plan.steps.some(step => step.status === "pending" || step.status === "in_progress");
  return <details ref={element} className="kb-run-plan" aria-label="原生执行计划" data-kb-history-anchor="plan" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><strong>执行计划</strong><span>{plan.steps.length ? `${done}/${plan.steps.length} 完成` : "暂无步骤"}{truncated ? " · 部分清单" : ""}</span>
      <small title={current ? current.text : undefined}>{paused ? "连接暂停，进度待核验" : current ? current.text : !plan.steps.length ? "当前没有执行步骤" : ended && outstanding ? "本轮结束，仍有未完成项" : "查看步骤"}</small></summary>
    {open && <>
      {plan.explanation && <p>{plan.explanation}</p>}
      {truncated && <small>部分计划内容未展示，请到原端查看完整清单。</small>}
      <ol>{plan.steps.map((step, index) => <li key={index} data-plan-status={step.status} data-ended={ended || undefined}>
        <span>{step.status === "in_progress" && (ended || paused) ? ended ? "未完成" : "待核验" : labels[step.status]}</span><p>{step.text}</p>
      </li>)}</ol>
      <small>{{ codex: "Codex", opencode: "OpenCode", claude: "Claude Code", hermes: "Hermes", qoder: "Qoder" }[plan.source]} 原生记录，仅作进度参考；不代表测试通过，不自动标记任务完成。</small>
    </>}
  </details>;
});
