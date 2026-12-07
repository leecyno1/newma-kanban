// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import type { BoardSnapshot, BoardTask } from "../../modules/workflow-center/src/local-session-client";
import { taskDescription } from "../../modules/workflow-center/src/task-board-model";

const connection = vi.hoisted(() => ({ create: vi.fn(), conversation: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({ TaskConversation: (props: { task?: BoardTask }) => { connection.conversation(props.task?.id); return null; } }));
const { showModal, close } = HTMLDialogElement.prototype;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  HTMLDialogElement.prototype.showModal = showModal;
  HTMLDialogElement.prototype.close = close;
});

function task(id: string, project: string, lane: BoardTask["lane"] = "todo"): BoardTask {
  return { id, title: id, project, lane, description: "", tool: "codex", model: "", sessionId: null, session: null,
    source: "manual", disposition: "active", previousDisposition: "active", revision: 1, manualLane: true,
    running: false, createdAt: "", updatedAt: "" };
}
async function board(tasks = [task("任务 A", "项目甲"), task("任务 B", "项目乙", "review"), task("任务 C", "项目甲", "incomplete")]) {
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => ({ tasks, fetchedAt: "2026-11-18T00:00:00Z", sessions: [], providers: [] } as unknown as BoardSnapshot)),
    watchBoard: vi.fn(() => new Promise<void>(() => {})), changeTasks: vi.fn(async () => ({ changed: [], skipped: [] })), startRun: vi.fn(),
    setTaskPriority: vi.fn(async (target: BoardTask, priority: BoardTask["priority"]) => ({ id: target.id, revision: target.revision + 1, priority })) };
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  if (tasks.length) await screen.findByRole("article", { name: tasks[0].title });
  else await waitFor(() => expect(document.querySelector(".kb-overview")?.textContent).toMatch(/^0 任务/));
  return client;
}

it("keeps the priority draft when another assessment arrives and requires reviewing the latest values", async () => {
  const current = { ...task("same-task", "项目甲"), title: "同一任务" };
  const client = await board([current]);
  const card = screen.getByRole("article", { name: current.title });
  fireEvent.click(within(card).getByRole("button", { name: "更多操作：" + current.title }));
  fireEvent.click(within(card).getByRole("button", { name: "评估优先级" }));
  const dialog = within(screen.getByRole("dialog", { name: "评估优先级" }));
  const important = dialog.getByRole("combobox", { name: "重要性" }) as HTMLSelectElement;
  fireEvent.change(important, { target: { value: "yes" } });
  client.setTaskPriority.mockRejectedValueOnce(new Error("优先级已被更新"));
  client.board.mockResolvedValue({ ...await client.board.mock.results[0]!.value,
    tasks: [{ ...current, revision: 2, priorityRevision: 1, priority: { important: false, urgent: true, complexity: null } }] });
  fireEvent.click(dialog.getByRole("button", { name: "保存评估" }));
  await dialog.findByText(/最新评估.*一般.*紧急/);
  expect(important.value).toBe("yes");
  expect((dialog.getByRole("button", { name: "保存评估" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(dialog.getByRole("button", { name: "保留我的选择" }));
  fireEvent.click(dialog.getByRole("button", { name: "保存评估" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "评估优先级" })).toBeNull());
  expect(client.setTaskPriority).toHaveBeenLastCalledWith(expect.objectContaining({ id: current.id, priorityRevision: 1 }),
    { important: true, urgent: null, complexity: null });
});

it("preserves the draft and requires acknowledging a changed round before saving", async () => {
  const current = { ...task("round-task", "项目甲"), observedTurnId: "round-a" };
  const client = await board([current]);
  const card = within(screen.getByRole("article", { name: current.title }));
  fireEvent.click(card.getByRole("button", { name: "更多操作：" + current.title }));
  fireEvent.click(card.getByRole("button", { name: "评估优先级" }));
  const dialog = within(screen.getByRole("dialog"));
  const save = dialog.getByRole<HTMLButtonElement>("button", { name: "保存评估" });
  const reason = dialog.getByLabelText<HTMLInputElement>("判断依据（可选）");
  fireEvent.change(reason, { target: { value: "第一轮的依据" } });
  client.setTaskPriority.mockRejectedValueOnce(new Error("会话轮次已变化"));
  client.board.mockResolvedValue({ ...await client.board.mock.results[0]!.value,
    tasks: [{ ...current, revision: 2, observedTurnId: "round-b" }] });
  fireEvent.click(save);
  const confirm = await dialog.findByRole("button", { name: "确认按新轮次评估" });
  expect(reason.value).toBe("第一轮的依据");
  expect(save.disabled).toBe(true);
  fireEvent.click(confirm);
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(client.setTaskPriority).toHaveBeenLastCalledWith(expect.objectContaining({ observedTurnId: "round-b" }),
    expect.objectContaining({ reason: "第一轮的依据" }));
});

it("keeps unassessed tasks out of the four cells and saves priority without moving progress", async () => {
  const live = { ...task("priority-running", "项目甲", "running"), title: "运行中会话", running: true };
  const partial = { ...task("信息不足", "项目甲"), priority: { important: true, urgent: null, complexity: "complex" } } as const;
  const general = { ...task("可延后优化", "项目乙"), priority: { important: false, urgent: false, complexity: "simple" } } as const;
  const client = await board([live, partial, general]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const matrix = screen.getByRole("region", { name: "任务优先级四象限" });
  expect(within(matrix).getAllByRole("heading", { level: 2 }).map(node => node.textContent))
    .toEqual(["重要且缓和", "重要且紧急", "一般且缓和", "一般且紧急"]);
  expect(within(matrix).getAllByRole("article")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "未评估 2" }));
  const card = screen.getByRole("article", { name: live.title });
  fireEvent.click(within(card).getByRole("button", { name: "更多操作：" + live.title }));
  fireEvent.click(within(card).getByRole("button", { name: "评估优先级" }));
  const form = screen.getByRole("dialog", { name: "评估优先级" });
  fireEvent.change(within(form).getByRole("combobox", { name: "重要性" }), { target: { value: "yes" } });
  fireEvent.change(within(form).getByRole("combobox", { name: "紧急性" }), { target: { value: "yes" } });
  fireEvent.click(within(form).getByRole("button", { name: "保存评估" }));
  expect(client.setTaskPriority).toHaveBeenCalledWith(expect.objectContaining({ id: live.id, revision: 1 }),
    { important: true, urgent: true, complexity: null });
  await waitFor(() => expect(within(screen.getByRole("region", { name: "重要且紧急" })).getByRole("article", { name: live.title })).toBeTruthy());
  expect(screen.getByRole("button", { name: "未评估 1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.getByRole("article", { name: live.title }).closest(".lane-running")).toBeTruthy();
  expect(client.changeTasks).not.toHaveBeenCalled();
});

it("opens an all-unassessed board and offers the next card after saving", async () => {
  const first = { ...task("first-task", "项目甲"), title: "第一张" };
  const second = { ...task("second-task", "项目甲"), title: "第二张" };
  await board([first, second]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const list = screen.getByRole("region", { name: "未评估" });
  const card = within(list).getByRole("article", { name: first.title });
  fireEvent.click(within(card).getByRole("button", { name: "更多操作：" + first.title }));
  fireEvent.click(within(card).getByRole("button", { name: "评估优先级" }));
  const dialog = within(screen.getByRole("dialog", { name: "评估优先级" }));
  fireEvent.change(dialog.getByRole("combobox", { name: "重要性" }), { target: { value: "yes" } });
  fireEvent.change(dialog.getByRole("combobox", { name: "紧急性" }), { target: { value: "no" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存并评下一张" }));
  await waitFor(() => expect(within(screen.getByRole("dialog", { name: "评估优先级" })).getByText(second.title)).toBeTruthy());
  expect(within(screen.getByRole("region", { name: "重要且缓和" })).getByRole("article", { name: first.title })).toBeTruthy();
});

it("reveals a search match that only exists among unassessed cards", async () => {
  const assessed = { ...task("已评估", "项目乙"), priority: { important: false, urgent: false, complexity: null } };
  await board([assessed, task("待排期", "项目甲")]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  expect(screen.queryByRole("article", { name: "待排期" })).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "待排期" } });
  expect(within(await screen.findByRole("region", { name: "未评估" })).getByRole("article", { name: "待排期" })).toBeTruthy();
});

it("keeps completed cards out of the default quadrant view and below actionable cards when shown", async () => {
  const priority = { important: true, urgent: true, complexity: null };
  const done = { ...task("昨天完成", "项目甲", "done"), updatedAt: "2026-12-02T10:00:00Z", priority };
  const active = { ...task("仍需处理", "项目甲"), updatedAt: "2026-12-01T10:00:00Z", priority };
  await board([done, active]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const urgent = within(screen.getByRole("region", { name: "重要且紧急" }));
  expect(urgent.queryByRole("article", { name: done.title })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "显示已完成 1" }));
  expect(urgent.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual([active.title, done.title]);
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.getByRole("article", { name: done.title }).closest(".lane-done")).toBeTruthy();
});

it("marks overdue and new-turn assessments for review in their current cell", async () => {
  const priority = { important: true, urgent: false, complexity: null, reason: "关键交付" };
  const due = { ...task("dated-task", "项目甲"), priority: { ...priority, reviewOn: "2000-01-01" } };
  const newTurn = { ...task("new-turn-task", "项目甲"), priority, priorityReviewedWork: "turn:old", observedTurnId: "new" };
  const sameTurn = { ...task("same-turn-task", "项目甲", "review"), priority, priorityReviewedWork: "turn:same", observedTurnId: "same" };
  const later = { ...task("later-due", "项目甲"), priority: { ...priority, reviewOn: "2001-01-01" }, updatedAt: "2026-12-01T10:00:00Z" };
  const partial = { ...task("partial-review", "项目甲"), priority: { ...priority, urgent: null, reviewOn: "2002-01-01" } };
  const client = await board([due, newTurn, sameTurn, later, partial]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const cell = within(screen.getByRole("region", { name: "重要且缓和" }));
  const overdueCard = within(cell.getByRole("article", { name: due.title }));
  expect(overdueCard.getByText("待复核").getAttribute("title")).toBe("复核日期已到");
  expect(within(cell.getByRole("article", { name: newTurn.title })).getByText("待复核").getAttribute("title")).toBe("已进入新一轮");
  expect(within(cell.getByRole("article", { name: sameTurn.title })).queryByText("待复核")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "待复核 4" }));
  expect(cell.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual([due.title, later.title, newTurn.title]);
  expect(within(screen.getByRole("region", { name: "未评估" })).getByRole("article", { name: partial.title })).toBeTruthy();
  fireEvent.click(overdueCard.getByRole("button", { name: "待复核" }));
  const dialog = within(screen.getByRole("dialog", { name: "评估优先级" }));
  const reason = dialog.getByLabelText("判断依据（可选）") as HTMLInputElement;
  const date = dialog.getByLabelText("复核日期（可选）") as HTMLInputElement;
  expect(reason.value).toBe("关键交付");
  expect(date.value).toBe("2000-01-01");
  fireEvent.change(date, { target: { value: "2099-01-01" } });
  fireEvent.click(dialog.getByRole("button", { name: "保存评估" }));
  await screen.findByRole("button", { name: "待复核 3" });
  expect(cell.queryByRole("article", { name: due.title })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.getByRole("article", { name: sameTurn.title })).toBeTruthy();
  expect(client.setTaskPriority).toHaveBeenCalledWith(expect.objectContaining({ id: due.id }), { ...priority, reviewOn: "2099-01-01" });
});

it("submits only the still-visible batch selection after an assessment is refreshed", async () => {
  const priority = { important: true, urgent: true, complexity: null, reviewOn: "2000-01-01" };
  const reviewed = { ...task("另一窗口已复核", "项目甲"), priority };
  const due = { ...task("仍需复核", "项目甲"), priority };
  const done = task("已完成示例", "项目甲", "done");
  const client = await board([reviewed, due, done]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  fireEvent.click(screen.getByRole("button", { name: "显示已完成 1" }));
  fireEvent.click(screen.getByRole("button", { name: "待复核 2" }));
  for (const row of [reviewed, due]) fireEvent.keyDown(screen.getByRole("article", { name: row.title }), { key: " " });
  expect(screen.getByText("已选 2 项")).toBeTruthy();

  const initial = await client.board.mock.results[0]!.value;
  client.board.mockResolvedValue({ ...initial, tasks: [
    { ...reviewed, revision: 2, priorityRevision: 1, priority: { ...priority, reviewOn: "2099-01-01" } }, due, done,
  ] });
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("button", { name: "待复核 1" });
  expect(screen.queryByRole("article", { name: reviewed.title })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "批量确认完成" }));
  await waitFor(() => expect(client.changeTasks).toHaveBeenCalledWith([{ id: due.id, revision: due.revision }], "done"));

  fireEvent.click(screen.getByRole("button", { name: "待复核 1" }));
  expect(within(screen.getByRole("article", { name: reviewed.title }))
    .getByRole<HTMLInputElement>("checkbox", { name: "选择任务：" + reviewed.title }).checked).toBe(false);
});

it("drops a selection when the unassessed section is collapsed", async () => {
  const assessed = { ...task("已评估", "项目甲"), priority: { important: true, urgent: true, complexity: null } };
  const unassessed = task("未评估示例", "项目甲");
  const client = await board([assessed, unassessed]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  fireEvent.click(screen.getByRole("button", { name: "未评估 1" }));
  fireEvent.keyDown(screen.getByRole("article", { name: unassessed.title }), { key: " " });
  expect(screen.getByText("已选 1 项")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "未评估 1" }));
  expect(screen.getByText("已选 0 项")).toBeTruthy();
  for (const name of ["批量确认完成", "归档", "删除"]) {
    const button = screen.getByRole<HTMLButtonElement>("button", { name });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  expect(client.changeTasks).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "未评估 1" }));
  expect(within(screen.getByRole("article", { name: unassessed.title }))
    .getByRole<HTMLInputElement>("checkbox", { name: "选择任务：" + unassessed.title }).checked).toBe(false);
});

it("shows five empty lanes on first use and only remembers an explicit grouping", async () => {
  await board([]);
  const matrix = screen.getByRole("region", { name: "任务状态矩阵" });
  const progress = within(matrix).getByRole("region", { name: "按进度" });
  expect(matrix.classList.contains("kb-progress-empty")).toBe(true);
  expect(matrix.tabIndex).toBe(0);
  expect(within(progress).getAllByRole("heading").map(node => node.textContent)).toEqual(["待办", "未完成", "进行中", "待确认", "已完成"]);
  expect(screen.queryByRole("article")).toBeNull();
  expect(localStorage.getItem("newma.kanban.group.v1")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "按项目" }));
  expect(screen.getByText("没有匹配的会话")).toBeTruthy();
  cleanup();
  await board([]);
  expect(screen.getByRole("tab", { name: "按项目" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByRole("region", { name: "按进度" })).toBeNull();
});

it("keeps the project view when a populated board has no search matches", async () => {
  await board();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "不存在的任务" } });
  expect(await screen.findByText("没有匹配的会话")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "按项目" }).getAttribute("aria-selected")).toBe("true");
});

it("starts with DSH project swimlanes and switches to all five progress columns", async () => {
  const client = await board();
  expect(screen.getByRole("tab", { name: "按项目" }).getAttribute("aria-selected")).toBe("true");
  const project = screen.getByRole("region", { name: "项目甲" });
  expect(within(project).getAllByRole("heading", { level: 2 }).map(node => node.textContent)).toEqual(["项目甲", "待办", "未完成", "进行中", "待确认", "已完成"]);
  expect(within(project).getAllByRole("article")).toHaveLength(2);
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.queryByRole("region", { name: "项目甲" })).toBeNull();
  expect(screen.getByRole("tab", { name: "按进度" }).getAttribute("aria-selected")).toBe("true");
  expect(screen.getByRole("region", { name: "任务状态矩阵" }).classList.contains("kb-progress-empty")).toBe(false);
  expect(document.querySelectorAll(".kb-lane")).toHaveLength(5);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(client.board).toHaveBeenCalledOnce(); expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
  cleanup();
  await board();
  expect(screen.getByRole("tab", { name: "按进度" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "按项目" }));
  expect(within(screen.getByRole("region", { name: "项目乙" })).getByRole("article", { name: "任务 B" }).closest(".lane-review")).toBeTruthy();
});

it("shows a request preview on cards and searches it with matching filter counts", async () => {
  const manual = task("改进看板", "项目甲"); manual.description = "取消二级菜单，增加任务内容";
  const imported = task("原生会话标题", "项目乙");
  imported.session = { cwd: "/test/乙", preview: "导入需求：修复 PDF 预览" } as BoardTask["session"];
  const duplicate = task("同一标题", "项目甲"); duplicate.description = duplicate.title;
  const client = await board([manual, imported, duplicate]);
  expect(within(screen.getByRole("article", { name: manual.title })).getByText(manual.description)).toBeTruthy();
  expect(within(screen.getByRole("article", { name: imported.title })).getByText(imported.session!.preview!)).toBeTruthy();
  expect(screen.getByRole("article", { name: duplicate.title }).querySelector(".kb-card-description")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "PDF" } });
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: imported.title })).toBeTruthy();
  expect(within(screen.getByRole("combobox", { name: "任务范围" })).getByRole("option", { selected: true }).textContent).toMatch(/· 1$/);
  expect(screen.getByRole("tab", { name: "按项目" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
});

it("prefers the editable description, then current request, then source preview", () => {
  const row = task("标题", "项目甲");
  row.session = { preview: "来源需求" } as BoardTask["session"];
  expect(taskDescription(row)).toBe("来源需求");
  row.currentRun = { request: { text: "当前\n需求" } } as BoardTask["currentRun"];
  expect(taskDescription(row)).toBe("当前 需求");
  row.description = "人工描述"; expect(taskDescription(row)).toBe("人工描述");
  row.description = "长".repeat(500); expect(taskDescription(row)).toHaveLength(400);
});

it("keeps selection, search and source filters while changing grouping", async () => {
  const client = await board();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "任务" } });
  fireEvent.change(screen.getByRole("combobox", { name: "筛选Agent" }), { target: { value: "codex" } });
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 A" }));
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect((screen.getByRole("textbox", { name: "搜索任务" }) as HTMLInputElement).value).toBe("任务");
  expect((screen.getByRole("combobox", { name: "筛选Agent" }) as HTMLSelectElement).value).toBe("codex");
  expect((screen.getByRole("checkbox", { name: "选择任务：任务 A" }) as HTMLInputElement).checked).toBe(true);
  expect(client.changeTasks).not.toHaveBeenCalled();
});

it("does not merge different project directories with the same display name", async () => {
  const tasks = [task("一号目录任务", "同名项目"), task("二号目录任务", "同名项目")];
  tasks.forEach((task, index) => { task.session = { cwd: `/test/${index}/repo` } as BoardTask["session"]; });
  await board(tasks);
  const projects = screen.getAllByRole("region", { name: "同名项目" });
  expect(projects).toHaveLength(2);
  projects.forEach((project, index) => expect(within(project).getByRole("article", { name: tasks[index].title })).toBeTruthy());
});

it("sorts the same tasks by title in either presentation", async () => {
  await board([task("Z任务", "项目甲"), task("A任务", "项目甲")]);
  fireEvent.click(screen.getByLabelText("看板工具"));
  fireEvent.change(screen.getByRole("combobox", { name: "排序" }), { target: { value: "title" } });
  expect(screen.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual(["A任务", "Z任务"]);
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual(["A任务", "Z任务"]);
});

it("loads keyboard navigation within the correct project rather than a same-lane neighbour", async () => {
  const client = await board([...Array.from({ length: 20 }, (_, i) => task("甲 " + i, "项目甲")), task("乙 0", "项目乙")]);
  const last = screen.getByRole("article", { name: "甲 11" }); last.focus();
  fireEvent.keyDown(last, { key: "ArrowDown" });
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "甲 12" }));
  expect(within(screen.getByRole("region", { name: "项目甲" })).getAllByRole("article")).toHaveLength(20);
  expect(within(screen.getByRole("region", { name: "项目乙" })).getAllByRole("article")).toHaveLength(1);
  expect(client.startRun).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("follows tile rows within a quadrant and enters the adjacent quadrant at the matching edge", async () => {
  const tasks = Array.from({ length: 16 }, (_, i) => ({
    ...task("网格 " + i, "项目甲"),
    priority: { important: true, urgent: i >= 14, complexity: null },
  }));
  await board(tasks);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  // jsdom does not lay out auto-fill. Supply the resolved grid tracks from a three-column viewport.
  document.querySelectorAll<HTMLElement>(".kb-quadrant > .kb-cards").forEach(list => {
    list.style.gridTemplateColumns = "180px 180px 180px";
  });
  const card = (i: number) => screen.getByRole("article", { name: "网格 " + i });
  function move(from: number, key: string, to: number) {
    card(from).focus();
    fireEvent.keyDown(card(from), { key });
    expect(document.activeElement).toBe(card(to));
  }
  move(0, "ArrowRight", 1);
  move(1, "ArrowDown", 4);
  move(2, "ArrowRight", 14);
  move(14, "ArrowLeft", 2);
  move(10, "ArrowDown", 13);
});

it("enters the visible edge row after adjacent quadrants scroll independently", async () => {
  const tasks = Array.from({ length: 16 }, (_, i) => ({
    ...task("滚动 " + i, "甲"), priority: { important: true, urgent: i >= 8, complexity: null },
  }));
  await board(tasks);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const lists = [...document.querySelectorAll<HTMLElement>(".kb-quadrant > .kb-cards")];
  const bounds = (top: number, height: number) => ({ top, bottom: top + height, height } as DOMRect);
  for (const [column, list] of lists.slice(0, 2).entries()) {
    list.style.gridTemplateColumns = "140px 140px";
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(bounds(200, 120));
    [...list.children].forEach((card, i) => {
      const top = 200 + Math.floor(i / 2) * 60 - (column === 0 ? 60 : 120);
      vi.spyOn(card, "getBoundingClientRect").mockReturnValue(bounds(top, 54));
    });
  }
  const left = screen.getByRole("article", { name: "滚动 3" });
  const right = screen.getByRole("article", { name: "滚动 12" });
  left.focus(); fireEvent.keyDown(left, { key: "ArrowRight" });
  expect(document.activeElement).toBe(right);
  fireEvent.keyDown(right, { key: "ArrowLeft" });
  expect(document.activeElement).toBe(left);
});

it("offers a direct read when the only search hit is a hidden completed task", async () => {
  const done = task("验收唯一结果", "项目甲", "done");
  const client = await board([task("进行中的工作", "项目甲"), done]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const search = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索任务" });
  fireEvent.change(search, { target: { value: "验收唯一" } });
  const hit = screen.getByRole("button", { name: "查看 1 个已完成结果" });
  expect(screen.queryByText("无匹配")).toBeNull();
  expect(screen.queryByRole("button", { name: "显示已完成 1" })).toBeNull();
  expect(screen.getByText("1 项已完成 · 已筛选")).toBeTruthy();
  fireEvent.click(hit);
  expect(connection.conversation).toHaveBeenLastCalledWith(done.id);
  expect(search.value).toBe("验收唯一");
  expect(screen.queryByRole("article", { name: done.title })).toBeNull();
  expect(client.startRun).not.toHaveBeenCalled();
  expect(client.changeTasks).not.toHaveBeenCalled();
});

it("reveals multiple hidden completed results within the existing project and query", async () => {
  await board([task("其他任务", "甲"), task("验收一", "甲", "done"), task("验收二", "甲", "done"), task("验收三", "乙", "done")]);
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const project = screen.getByRole<HTMLSelectElement>("combobox", { name: "筛选项目" });
  fireEvent.change(project, { target: { value: "甲" } });
  const search = screen.getByRole<HTMLInputElement>("textbox", { name: "搜索任务" });
  fireEvent.change(search, { target: { value: "验收" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 2 个已完成结果" }));
  expect(search.value).toBe("验收");
  expect(project.value).toBe("甲");
  expect(screen.getAllByRole("article").map(node => node.getAttribute("aria-label")).sort()).toEqual(["验收一", "验收二"]);
  expect(screen.queryByText("无匹配")).toBeNull();
});

it("shows a single empty search result and restores the quadrant filters", async () => {
  await board();
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  const input = screen.getByRole("textbox", { name: "搜索任务" });
  fireEvent.change(input, { target: { value: "不存在的卡片" } });
  expect(await screen.findByText("无匹配")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  expect(screen.queryByText("无匹配")).toBeNull();
  expect(screen.getAllByRole("article")).toHaveLength(3);
});

it("retains the real organization action when dropping inside a project", async () => {
  const client = await board();
  const project = screen.getByRole("region", { name: "项目乙" });
  const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => project.querySelector('[data-kb-drop="incomplete"]') });
  try {
    const grip = within(screen.getByRole("article", { name: "任务 B" })).getByRole("button", { name: "拖动任务" });
    fireEvent(grip, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    fireEvent(window, new MouseEvent("pointerup", { clientX: 20, clientY: 20 }));
    expect(client.changeTasks).toHaveBeenCalledWith([{ id: "任务 B", revision: 1 }], "incomplete");
    expect(client.startRun).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(document, "elementFromPoint", original);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
});
