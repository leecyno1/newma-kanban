import type { BoardCard } from "./dsh-board-sessions";
import type { BoardTask, TaskPriority } from "./local-session-client";

export const PRIORITY_QUADRANTS = [
  { id: "important-later", title: "重要且缓和", important: true, urgent: false },
  { id: "important-now", title: "重要且紧急", important: true, urgent: true },
  { id: "general-later", title: "一般且缓和", important: false, urgent: false },
  { id: "general-now", title: "一般且紧急", important: false, urgent: true },
] as const;

export const UNASSESSED = "unassessed";
export const EMPTY_PRIORITY: TaskPriority = { important: null, urgent: null, complexity: null };

export function taskQuadrant(task: BoardCard) {
  const priority = task.source === "dsh" ? null : task.priority;
  return PRIORITY_QUADRANTS.find(cell => cell.important === priority?.important && cell.urgent === priority?.urgent)?.id
    ?? UNASSESSED;
}

export function localPriorityDate(now: Date) {
  return [String(now.getFullYear()).padStart(4, "0"), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

export function taskPriorityWork(task: Pick<BoardTask, "currentRun" | "observedTurnId" | "priorityReviewedWork" | "firstStartedRunId">) {
  if (task.currentRun?.id && task.priorityReviewedWork === "before-first-run" && !task.firstStartedRunId)
    return "before-first-run:" + task.currentRun.id;
  return task.currentRun?.id ? "run:" + task.currentRun.id : task.observedTurnId ? "turn:" + task.observedTurnId : null;
}

export function taskPriorityReview(task: BoardTask, today: string) {
  if (!task.priority || task.disposition !== "active" || task.lane === "done") return "";
  const work = taskPriorityWork(task);
  const firstStart = task.priorityReviewedWork === "before-first-run";
  const newWork = firstStart ? !!task.firstStartedRunId : work && task.priorityReviewedWork && work !== task.priorityReviewedWork;
  const due = task.priority.reviewOn && task.priority.reviewOn <= today;
  return [newWork && (firstStart ? "已首次开工" : "已进入新一轮"), due && "复核日期已到"].filter(Boolean).join(" · ");
}
