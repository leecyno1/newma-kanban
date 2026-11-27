import type { BoardRun, BoardSnapshot, BoardTask, ReplyReceipt, TaskLane } from "./local-session-client";
import type { BoardCard } from "./dsh-board-sessions";
import { sameSnapshotValue } from "./snapshot-equality";

// One viewport plus overscan per lane. More cards arrive on scroll or keyboard navigation.
export const TASK_CARD_BATCH = 12;

export function originalReplyLabel(status: ReplyReceipt["status"]) {
  return status === "running" ? "正在处理投递" : status === "delivered" ? "已投递至原轮次 · 尚非完成结果"
    : status === "completed" ? "原会话已返回" : status === "cancelled" ? "本轮已停止"
    : status === "reviewed" ? "已人工核验 · 投递结果仍未知" : "需要核验发送结果";
}

export function latestReply(local?: ReplyReceipt, native?: ReplyReceipt) {
  if (!local) return native;
  if (!native) return local;
  if (native.id === local.id) {
    const final = ["completed", "cancelled", "delivered", "reviewed"];
    if (final.includes(local.status) && native.status !== local.status) return local;
    if (final.includes(native.status) || native.status === "unconfirmed") {
      // Board summaries omit the reply body; don't erase the full streamed receipt.
      if (local.status === native.status && local.answer && !native.answer) return local;
      return native;
    }
  }
  if (native.id !== local.id && native.sessionId === local.sessionId && local.status !== "running"
    && (native.status === "running" || native.status === "unconfirmed")) return native;
  return Date.parse(native.startedAt || "") > Date.parse(local.startedAt || "") ? native : local;
}

export function mergeBoardSnapshot(current: BoardSnapshot | undefined, incoming: BoardSnapshot): BoardSnapshot {
  if (!current) return incoming;
  if (Date.parse(incoming.fetchedAt) < Date.parse(current.fetchedAt)) return current;
  const old = new Map(current.tasks.map(task => [task.id, task]));
  const tasks = incoming.tasks.map(task => {
    const local = old.get(task.id); old.delete(task.id);
    if (local && local.revision > task.revision) {
      const session = task.session, seen = session?.stateObservedAt;
      if (local.sessionId && local.sessionId === task.sessionId && session?.id === local.sessionId
          && typeof seen === "number" && Number.isFinite(seen) && seen > (local.session?.stateObservedAt || 0)) {
        const running = session.status === "running" || session.lastReply?.status === "running"
          || ["submitting", "queued", "running"].includes(local.currentRun?.status || "");
        return { ...local, session, running };
      }
      return local;
    }
    const session = local?.session, seen = session?.stateObservedAt, incomingSeen = task.session?.stateObservedAt;
    if (local?.sessionId && local.sessionId === task.sessionId && session?.id === local.sessionId
        && task.session?.id === local.sessionId && typeof seen === "number" && Number.isFinite(seen)
        && typeof incomingSeen === "number" && Number.isFinite(incomingSeen) && seen > incomingSeen) {
      // A targeted read and a full-board snapshot can finish in either order.
      // Keep the newer source observation without discarding newer card edits.
      task = { ...task, session, running: session.status === "running" || session.lastReply?.status === "running"
        || ["submitting", "queued", "running"].includes(task.currentRun?.status || "") };
    }
    // A heartbeat can refresh session state without changing the task revision.
    // Reuse only identical DTOs, never revision alone (approvals/running may change).
    return local && sameSnapshotValue(local, task) ? local : task;
  });
  // Tasks are soft-deleted. A snapshot taken just before a save must not erase
  // that newly created task or undo a confirmed archive/change.
  const merged = [...tasks, ...old.values()];
  const unchanged = merged.length === current.tasks.length && merged.every((task, index) => task === current.tasks[index]);
  return { ...incoming, tasks: unchanged ? current.tasks : merged };
}

export const TASK_LANES: { id: TaskLane; title: string; hint: string }[] = [
  { id: "todo", title: "待办", hint: "整理后启动" },
  { id: "incomplete", title: "未完成", hint: "等待继续" },
  { id: "running", title: "进行中", hint: "真实执行状态" },
  { id: "review", title: "待确认", hint: "需要你的决定" },
  { id: "done", title: "已完成", hint: "你已确认完成" },
];
export const TOOL_NAMES: Record<string, string> = { codex: "Codex", claude: "Claude", hermes: "Hermes", qwen: "Qwen", qoder: "Qoder", opencode: "OpenCode", openclaw: "OpenClaw" };
export const BOARD_SOURCE_NAMES = { ...TOOL_NAMES, dsh: "本机 DSH" } as Record<string, string>;
export type BoardView = "active" | "attention" | "stale" | "archive" | "trash";
export function taskTime(task: BoardCard) { return task.source === "dsh" ? task.updatedAt : task.session?.updatedAt || task.updatedAt; }
export function taskDirectory(task: BoardCard) { return task.source === "dsh" ? task.cwd : task.session?.cwd; }
export function taskProjectKey(task: BoardCard) { return taskDirectory(task) || task.project || "未分组"; }
const ACTIVE_RUNS = ["submitting", "queued", "running"];
const ATTENTION = {
  input: { priority: 1, label: "等你审批或回答" },
  sourceInput: { priority: 1, label: "等你审批或回答 · 请在原工具处理" },
  decision: { priority: 2, label: "审批/回答待核验" },
  run: { priority: 2, label: "执行结果待核验" },
  delivery: { priority: 2, label: "投递结果待核验" },
  failed: { priority: 3, label: "执行失败" },
  result: { priority: 4, label: "结果待验收" },
  review: { priority: 5, label: "待确认" },
  unknown: { priority: 6, label: "状态待核验" },
};

export function taskAttention(task: BoardCard): keyof typeof ATTENTION | undefined {
  if (task.disposition !== "active") return;
  if (task.source === "dsh") return task.waitingFor ? "sourceInput" : undefined;
  const { currentRun: run, session } = task;
  if (run && ACTIVE_RUNS.includes(run.status)) {
    if (run.pendingApprovals) return "input"; // The gateway counts both approvals and questions.
    if (run.unconfirmedDecisions) return "decision";
    return;
  }
  if (session?.status === "attention" && session.waitingFor?.some(kind => kind === "approval" || kind === "input")) return "sourceInput";
  if (task.running) return;
  if (run?.status === "unconfirmed") return "run";
  if (session?.lastReply?.status === "unconfirmed") return "delivery";
  if (task.lane === "done" || (task.lane !== "review" && task.manualLane)) return;
  const operationOnly = !!run?.request?.operation;
  if ((!operationOnly && run?.status === "failed") || (!run && session?.lastTurnStatus === "failed")) return "failed";
  if (task.lane !== "review") return;
  if ((!operationOnly && run?.status === "completed") || (!run && (session?.lastReply?.status === "completed"
      || session?.lastTurnStatus === "completed"))) return "result";
  if (session?.lastReply?.status === "delivered") return "delivery";
  if (session?.status === "attention" || session?.status === "unknown" || (task.sessionId && !session)) return "unknown";
  return "review";
}

export function taskAttentionPriority(task: BoardCard) {
  const reason = taskAttention(task);
  return reason ? ATTENTION[reason].priority : Infinity;
}

export function taskPrimaryAction(task: BoardCard, reason = taskAttention(task)) {
  if (task.source === "dsh") return { action: "open", label: "在 DSH 打开" } as const;
  if (task.disposition !== "active") return { action: "restore", label: "恢复" } as const;
  if (reason === "input") return { action: "open", label: "处理确认" } as const;
  if (reason === "sourceInput") return { action: "open", label: "查看原会话" } as const;
  if (reason === "decision") return { action: "open", label: "核验回复" } as const;
  if (reason === "failed") return { action: "open", label: "查看失败" } as const;
  if (reason === "unknown" || reason === "delivery" || reason === "run") return { action: "open", label: "查看状态" } as const;
  if (task.lane === "review" && canOrganize(task)) return { action: "done", label: "确认完成" } as const;
  return { action: "open", label: task.sessionId ? "对话" : task.currentRun ? "查看执行" : "启动任务" } as const;
}
export function isStale(task: BoardCard, time = Date.now()) {
  const last = Date.parse(taskTime(task));
  return !task.running && task.lane !== "done" && Number.isFinite(last) && time - last > 7 * 86400000;
}
export function countTaskViews(tasks: BoardTask[], time = Date.now()): Record<BoardView, number> {
  const counts = { active: 0, attention: 0, stale: 0, archive: 0, trash: 0 };
  for (const task of tasks) {
    if (task.disposition === "archive" || task.disposition === "trash") { counts[task.disposition]++; continue; }
    if (task.disposition !== "active") continue;
    counts.active++;
    if (taskAttention(task)) counts.attention++;
    if (isStale(task, time)) counts.stale++;
  }
  return counts;
}
export function selectTasks<T extends BoardCard>(tasks: T[], filter: { view: BoardView; query?: string; tool?: string; project?: string }, time = Date.now()) {
  const disposition = filter.view === "archive" || filter.view === "trash" ? filter.view : "active";
  const query = filter.query?.trim().toLocaleLowerCase() || "";
  return tasks.filter(t => t.disposition === disposition
    && (filter.view !== "attention" || taskAttention(t))
    && (filter.view !== "stale" || isStale(t, time))
    && (!filter.tool || t.tool === filter.tool)
    && (!filter.project || taskProjectKey(t) === filter.project)
    && (!query || taskSearchText(t).includes(query)));
}

/** Facets ignore their own selection, but share the other active conditions. */
export function taskFilterFacets(tasks: BoardCard[], filter: { view: BoardView; query: string; tool: string; project: string }, time = Date.now()) {
  const views: Record<BoardView, number> = { active: 0, attention: 0, stale: 0, archive: 0, trash: 0 };
  const tools = new Map<string, number>();
  const projects = new Map<string, { name: string; count: number }>();
  const query = filter.query.trim().toLocaleLowerCase();
  for (const task of tasks) {
    if (query && !taskSearchText(task).includes(query)) continue;
    const project = taskProjectKey(task);
    const sourceMatches = !filter.tool || task.tool === filter.tool;
    const projectMatches = !filter.project || project === filter.project;
    const stale = isStale(task, time);
    const attention = taskAttention(task);
    if (sourceMatches && projectMatches) {
      if (task.disposition === "active") {
        views.active++;
        if (attention) views.attention++;
        if (stale) views.stale++;
      } else if (task.disposition === "archive" || task.disposition === "trash") views[task.disposition]++;
    }
    const inView = filter.view === "archive" || filter.view === "trash"
      ? task.disposition === filter.view
      : task.disposition === "active" && (filter.view !== "attention" || attention) && (filter.view !== "stale" || stale);
    if (!inView) continue;
    if (projectMatches) tools.set(task.tool, (tools.get(task.tool) || 0) + 1);
    if (sourceMatches) {
      const existing = projects.get(project);
      if (existing) existing.count++;
      else projects.set(project, { name: task.project || "未分组", count: 1 });
    }
  }
  return { views, tools, projects };
}
export function canOrganize(task: BoardTask) { return !task.running && task.currentRun?.status !== "unconfirmed"
  && !["submitting", "unconfirmed"].includes(task.currentRun?.fileRestore?.status || "")
  && !["submitting", "unconfirmed"].includes(task.currentRun?.nativeRevert?.status || ""); }
export const RUN_LABELS = { submitting: "正在提交", queued: "排队中", running: "正在执行", completed: "结果已返回 · 等待确认", failed: "执行失败", cancelled: "已停止", unconfirmed: "执行结果待核验" };
export function runLabel(run: BoardRun) {
  if (ACTIVE_RUNS.includes(run.status)) {
    const attention = [run.pendingApprovals ? ATTENTION.input.label + " · " + run.pendingApprovals + " 项" : "",
      run.unconfirmedDecisions ? ATTENTION.decision.label + " · " + run.unconfirmedDecisions + " 项" : ""].filter(Boolean);
    if (attention.length) return attention.join("；");
  }
  const labels: Partial<Record<BoardRun["status"], string>> = { completed: "已完成", running: "整理中", failed: "未完成" };
  if (run.request?.operation === "review") return "代码审查 · " + (run.status === "running" ? "审查中" : labels[run.status] || RUN_LABELS[run.status]);
  return run.request?.operation === "compact" ? "上下文整理 · " + (labels[run.status] || RUN_LABELS[run.status]) : RUN_LABELS[run.status];
}
function taskSearchText(task: BoardCard) {
  const fields = [task.title, task.project, taskDirectory(task), BOARD_SOURCE_NAMES[task.tool]];
  if (task.source !== "dsh") fields.push(task.description, taskDescription(task), task.session?.statusReason);
  return fields.join(" ").toLocaleLowerCase();
}
export function taskDescription(task: BoardCard) {
  if (task.source === "dsh") return "";
  const text = [task.description, task.currentRun?.request?.text, task.session?.preview]
    .map(value => (value || "").replace(/\s+/g, " ").trim()).find(Boolean) || "";
  return text === task.title.replace(/\s+/g, " ").trim() ? "" : text.slice(0, 400);
}
export function taskSummary(task: BoardCard, reason = taskAttention(task)) {
  if (task.source === "dsh") {
    if (task.waitingFor) return task.waitingFor === "approval" ? "等你审批 · 请在 DSH 处理" : "等你回答 · 请在 DSH 处理";
    return task.running ? "DSH 正在运行" : "状态待核验";
  }
  if (reason === "input" || reason === "decision") return runLabel(task.currentRun!);
  if (reason) return ATTENTION[reason].label;
  if (task.currentRun?.request?.operation) return runLabel(task.currentRun) + (task.currentRun.status === "completed" ? " · 任务状态保留" : "");
  if (task.currentRun) return (task.lane === "done" ? "你已确认完成 · " : "") + runLabel(task.currentRun);
  if (!task.sessionId) return task.description || "待补充需求 · 尚未关联执行会话";
  if (task.running) return "运行中 · " + (task.session?.statusReason || "原生任务执行中");
  if (task.lane === "done") return "已由你确认完成";
  return task.session?.statusReason || "原会话暂不可见 · 保留任务记录";
}
