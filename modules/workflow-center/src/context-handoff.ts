import type { BoardRun } from "./local-session-client";
import { runLabel } from "./task-board-model";

/** Runs are newest first. Never use an older round to mask a pending latest round. */
export function handoffSource(runs: BoardRun[], adapter: string, targetId: string, current?: BoardRun) {
  if (current && (current.id !== runs[0]?.id || !["completed", "failed", "cancelled"].includes(current.status))) return;
  if (runs[0] && !["completed", "failed", "cancelled"].includes(runs[0].status)) return;
  const source = runs.find(run => !run.request.operation);
  if (!source || !["completed", "failed", "cancelled"].includes(source.status)
    || source.request.adapter === adapter && source.request.targetId === targetId) return;
  return source;
}

function excerpt(text: string | undefined, limit: number) {
  const value = text?.trim() || "";
  if (value.length <= limit) return value;
  // Keep the question's beginning and the conclusion's end; make omissions explicit.
  const half = Math.floor((limit - 40) / 2);
  return value.slice(0, half) + "\n[…内容过长，中段已省略；请回原轮次核对…]\n" + value.slice(-half);
}

export function handoffText(run: BoardRun, agent: string, project: string) {
  const delivered = Object.values(run.inputs || {}).filter(input => input.status === "delivered")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return [
    "## 会话交接（上一轮文本摘录，不是完整原生上下文）",
    `来源：${agent} · ${project} · ${run.startedAt} · ${runLabel(run)}`,
    `轮次：${run.id}`,
    "仅传递以下可见文字；不包含更早历史、附件或工具输出，不继承工具权限。请先核对当前工程与结果，不要仅凭摘录假定工作已完成。",
    run.title && "### 原任务\n" + excerpt(run.title, 240),
    run.description && "### 原任务说明\n" + excerpt(run.description, 1500),
    run.request.text && "### 本轮需求\n" + excerpt(run.request.text, 3000),
    delivered.length > 0 && "### 本轮已投递的补充（不保证全部执行）\n" + excerpt(delivered.map(input => input.text).join("\n\n"), 1500),
    Object.values(run.inputs || {}).some(input => input.status !== "delivered") && "另有未确认投递、排队或未采纳的补充，未纳入本交接；请回原轮次核对。",
    "### 上一轮回复\n" + (excerpt(run.answer, 7000) || "未保存最终回复；不代表没有执行或修改，请回原轮次核对。"),
    run.status !== "completed" && "注意：来源轮次未正常完成，以上内容可能不完整。",
    "### 下一步\n请结合我在本条消息补充的要求继续；不明确之处先询问。",
  ].filter(Boolean).join("\n\n");
}
