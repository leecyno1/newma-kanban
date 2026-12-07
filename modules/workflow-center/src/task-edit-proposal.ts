import type { BoardTask, TaskWrite } from "./local-session-client";
import { canOrganize, TOOL_NAMES } from "./task-board-model";

const kind = "kanban.task.edit.v1";
export const proposalLabels = { title: "任务标题", description: "详细需求", project: "项目", tool: "计划执行 Agent", model: "模型偏好" };
type Field = keyof typeof proposalLabels;
const limits = { title: 240, description: 16000, project: 500, tool: 32, model: 200 };
const fields = Object.keys(proposalLabels) as Field[];

export function proposalTemplate(task: BoardTask, boardId: string) {
  return JSON.stringify({ kind, boardId, taskId: task.id, revision: task.revision, changes: { description: task.description } }, null, 2);
}

export function editableProposalTask(task: BoardTask) {
  return task.source === "manual" && task.sessionId === null && task.disposition === "active" && task.running === false
    && ["todo", "incomplete", "review", "done"].includes(task.lane)
    && Number.isSafeInteger(task.revision) && task.revision > 0 && canOrganize(task)
    && (!task.currentRun || ["completed", "failed", "cancelled"].includes(task.currentRun.status))
    && fields.every(field => typeof task[field] === "string");
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function previewProposal(raw: string, task: BoardTask, boardId: string) {
  if (!boardId || !editableProposalTask(task)) throw Error("当前任务状态无法确认或不可编辑。");
  const fence = /^\x60\x60\x60(?:json)?\s*\n([\s\S]*?)\n\x60\x60\x60$/i.exec(raw.trim());
  let data: unknown;
  try { data = JSON.parse(fence?.[1] ?? raw); }
  catch { throw Error("请粘贴一个完整的 JSON 提案。"); }
  if (!record(data) || data.kind !== kind || Object.keys(data).some(key => !["kind", "boardId", "taskId", "revision", "changes"].includes(key)))
    throw Error("提案格式或版本不受支持。");
  if (data.boardId !== boardId || data.taskId !== task.id || data.revision !== task.revision)
    throw Error("提案的任务库、任务 ID 或 revision 与当前卡不符，请重新获取模板。");
  if (!record(data.changes) || Object.keys(data.changes).some(key => !Object.hasOwn(proposalLabels, key)))
    throw Error("changes 只能包含当前任务的需求和执行偏好字段。");
  const payload: TaskWrite & { revision: number } = { id: task.id, revision: task.revision, title: task.title,
    description: task.description, project: task.project, tool: task.tool, model: task.model };
  const differences: { field: Field; before: string; after: string }[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(data.changes, field)) continue;
    const value = data.changes[field];
    if (typeof value !== "string" || [...value].length > limits[field]) throw Error(proposalLabels[field] + "的类型或长度不符。");
    const after = value.trim();
    if (field === "title" && !after) throw Error("任务标题不能为空。");
    if (field === "tool" && !Object.hasOwn(TOOL_NAMES, after)) throw Error("不支持这个 Agent。");
    if (after !== task[field]) differences.push({ field, before: task[field], after });
    payload[field] = after;
  }
  if (!differences.length) throw Error("提案没有改变当前任务。");
  return { payload, differences };
}

export function matchesProposal(row: BoardTask, payload: TaskWrite & { revision: number }) {
  return row.id === payload.id && row.revision === payload.revision + 1 && fields.every(field => row[field] === payload[field]);
}
