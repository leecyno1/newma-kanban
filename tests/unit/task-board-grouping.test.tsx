// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import type { BoardSnapshot, BoardTask } from "../../modules/workflow-center/src/local-session-client";
import { taskDescription } from "../../modules/workflow-center/src/task-board-model";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({ TaskConversation: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function task(id: string, project: string, lane: BoardTask["lane"] = "todo"): BoardTask {
  return { id, title: id, project, lane, description: "", tool: "codex", model: "", sessionId: null, session: null,
    source: "manual", disposition: "active", previousDisposition: "active", revision: 1, manualLane: true,
    running: false, createdAt: "", updatedAt: "" };
}
async function board(tasks = [task("任务 A", "项目甲"), task("任务 B", "项目乙", "review"), task("任务 C", "项目甲", "incomplete")]) {
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => ({ tasks, fetchedAt: "2026-11-18T00:00:00Z", sessions: [], providers: [] } as unknown as BoardSnapshot)),
    watchBoard: vi.fn(() => new Promise<void>(() => {})), changeTasks: vi.fn(async () => ({ changed: [], skipped: [] })), startRun: vi.fn() };
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: tasks[0].title });
  return client;
}

it("starts with DSH project swimlanes and switches to all five progress columns", async () => {
  const client = await board();
  expect(screen.getByRole("tab", { name: "按项目" }).getAttribute("aria-selected")).toBe("true");
  const project = screen.getByRole("region", { name: "项目甲" });
  expect(within(project).getAllByRole("heading", { level: 2 }).map(node => node.textContent)).toEqual(["项目甲", "待办", "未完成", "进行中", "待确认", "已完成"]);
  expect(within(project).getAllByRole("article")).toHaveLength(2);
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(screen.queryByRole("region", { name: "项目甲" })).toBeNull();
  expect(screen.getByRole("tab", { name: "按进度" }).getAttribute("aria-selected")).toBe("true");
  expect(document.querySelectorAll(".kb-lane")).toHaveLength(5);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  fireEvent.click(screen.getByRole("tab", { name: "按项目" }));
  expect(within(screen.getByRole("region", { name: "项目乙" })).getByRole("article", { name: "任务 B" }).closest(".lane-review")).toBeTruthy();
  expect(client.board).toHaveBeenCalledOnce(); expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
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
