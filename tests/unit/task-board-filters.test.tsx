// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import { taskFilterFacets, selectTasks } from "../../modules/workflow-center/src/task-board-model";
import type { BoardTask } from "../../modules/workflow-center/src/local-session-client";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({
  TaskConversation: ({ task }: { task?: BoardTask }) => task ? <div role="dialog" aria-label={task.title} /> : null,
}));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function task(id: string, extra: Partial<BoardTask> = {}): BoardTask {
  return { id, title: id, project: "项目甲", description: "", tool: "codex", lane: "todo", model: "", sessionId: null, session: null,
    source: "manual", disposition: "active", previousDisposition: "active", revision: 1, manualLane: true,
    running: false, createdAt: "", updatedAt: "", ...extra };
}
const tasks = [task("甲待确认", { lane: "review" }), task("甲Qoder", { tool: "qoder" }),
  task("乙待确认", { project: "项目乙", tool: "qoder", lane: "review" }), task("甲归档", { disposition: "archive" })];
async function board(rows = tasks) {
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => ({ tasks: rows, fetchedAt: new Date().toISOString(), sessions: [], providers: [] })),
    watchBoard: vi.fn(() => new Promise<void>(() => {})), changeTasks: vi.fn(), startRun: vi.fn(), reply: vi.fn() };
  connection.create.mockReturnValue(client); render(<TaskBoard />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: rows[0].title }); return client;
}
const select = (name: string, value: string) => fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });

it("counts each facet with the other filters, including archived tasks", () => {
  const filter = { query: "", tool: "codex", project: "项目甲", view: "attention" as const };
  const facets = taskFilterFacets(tasks, filter);
  expect(facets.views).toMatchObject({ active: 1, attention: 1, archive: 1 });
  expect([...facets.tools]).toEqual([["codex", 1]]);
  expect([...facets.projects]).toEqual([["项目甲", { name: "项目甲", count: 1 }]]);
  expect(selectTasks(tasks, filter).map(t => t.id)).toEqual(["甲待确认"]);
  expect(taskFilterFacets(tasks, { ...filter, query: "归档" }).views.archive).toBe(1);
});

it("links project, source and scope without writing task state", async () => {
  const client = await board(); select("筛选项目", "项目甲");
  const scope = screen.getByRole("combobox", { name: "任务范围" });
  expect(within(scope).getByRole("option", { name: "全部任务 · 2" })).toBeTruthy();
  expect(within(scope).getByRole("option", { name: "已归档 · 1" })).toBeTruthy();
  select("筛选Agent", "qoder");
  expect(screen.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual(["甲Qoder"]);
  expect(within(scope).getByRole("option", { name: "需我处理 · 0" })).toBeTruthy();
  select("任务范围", "attention");
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  expect((screen.getByRole("combobox", { name: "筛选Agent" }) as HTMLSelectElement).value).toBe("qoder");
  expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
});

it("resets zero-result filters while retaining grouping and sorting", async () => {
  await board(); fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  fireEvent.click(screen.getByLabelText("看板工具")); select("排序", "title");
  select("筛选项目", "项目甲"); select("筛选Agent", "qoder"); select("任务范围", "archive");
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  expect((screen.getByRole("combobox", { name: "筛选项目" }) as HTMLSelectElement).value).toBe("项目甲");
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByRole("tab", { name: "按进度" }).getAttribute("aria-selected")).toBe("true");
  expect((screen.getByRole("combobox", { name: "排序" }) as HTMLSelectElement).value).toBe("title");
  expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();
});

it("distinguishes equal project names by directory and closes tools with Escape", async () => {
  await board([task("一号", { session: { cwd: "/a/repo" } as BoardTask["session"] }), task("二号", { session: { cwd: "/b/repo" } as BoardTask["session"] })]);
  const project = screen.getByRole("combobox", { name: "筛选项目" });
  expect(within(project).getByRole("option", { name: "项目甲 · a/repo · 1" })).toBeTruthy();
  expect(within(project).getByRole("option", { name: "项目甲 · b/repo · 1" })).toBeTruthy();
  const summary = screen.getByLabelText("看板工具"); fireEvent.click(summary);
  expect(summary.parentElement!.hasAttribute("open")).toBe(true);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(summary.parentElement!.hasAttribute("open")).toBe(false);
  expect(document.activeElement).toBe(summary);
});

it("prioritizes actual waits across projects and inside the review lane without completing or archiving them", async () => {
  const recent = task("最新验收", { project: "A 项目", lane: "review", updatedAt: "2026-11-23T00:00:00Z",
    currentRun: { status: "completed" } as BoardTask["currentRun"] });
  const waiting = task("较早待答", { project: "Z 项目", lane: "review", updatedAt: "2026-11-20T00:00:00Z", running: true,
    currentRun: { status: "running", pendingApprovals: 1 } as BoardTask["currentRun"] });
  const client = await board([recent, waiting]);
  select("任务范围", "attention");
  const cardTitles = () => screen.getAllByRole("article").map(card => card.getAttribute("aria-label"));
  expect(cardTitles()).toEqual([waiting.title, recent.title]);
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(cardTitles()).toEqual([waiting.title, recent.title]);
  const first = screen.getByRole("article", { name: waiting.title });
  expect(within(first).getByText("等你审批或回答 · 1 项")).toBeTruthy();
  fireEvent.click(within(first).getByRole("button", { name: "处理确认" }));
  expect(client.changeTasks).not.toHaveBeenCalled();
  expect(client.startRun).not.toHaveBeenCalled();
  const result = screen.getByRole("article", { name: recent.title });
  expect(within(result).getByText("结果待验收")).toBeTruthy();
  client.changeTasks.mockResolvedValueOnce({ changed: [{ ...recent, lane: "done" }], skipped: [] });
  client.board.mockResolvedValueOnce({ tasks: [{ ...recent, lane: "done" }, waiting], fetchedAt: new Date().toISOString(), sessions: [], providers: [] });
  fireEvent.click(within(result).getByRole("button", { name: "确认完成" }));
  expect(await screen.findByText("已确认完成 1 项")).toBeTruthy();
  expect(client.changeTasks).toHaveBeenCalledExactlyOnceWith([{ id: recent.id, revision: recent.revision }], "done");
  expect(cardTitles()).toEqual([waiting.title]);
});

it("surfaces a verified Claude wait ahead of historical status in both views and opens it read-only", async () => {
  const waiting = task("Claude 正在等回答", { tool: "claude", project: "Z 项目", lane: "review", sessionId: "claude:live", source: "session",
    session: { id: "claude:live", tool: "claude", status: "attention", waitingFor: ["input"] } as BoardTask["session"] });
  const history = task("Claude 历史状态", { tool: "claude", project: "A 项目", lane: "review", sessionId: "claude:old", source: "session",
    session: { id: "claude:old", tool: "claude", status: "unknown" } as BoardTask["session"] });
  const client = await board([history, waiting]);
  select("任务范围", "attention");
  for (const group of ["按项目", "按进度"]) {
    fireEvent.click(screen.getByRole("tab", { name: group }));
    expect(screen.getAllByRole("article").map(node => node.getAttribute("aria-label"))).toEqual([waiting.title, history.title]);
  }
  const live = screen.getByRole("article", { name: waiting.title });
  expect(within(live).getByText("等你审批或回答 · 请在原工具处理")).toBeTruthy();
  expect(within(screen.getByRole("article", { name: history.title })).getByText("状态待核验")).toBeTruthy();
  fireEvent.click(within(live).getByRole("button", { name: "查看原会话" }));
  expect(await screen.findByRole("dialog", { name: waiting.title })).toBeTruthy();
  expect(client.changeTasks).not.toHaveBeenCalled();
  expect(client.startRun).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});
