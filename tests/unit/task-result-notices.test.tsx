// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createTaskResultNotices, taskResultMarker } from "../../modules/workflow-center/src/task-result-notices";
import { useTaskResultNotices } from "../../modules/workflow-center/src/use-task-result-notices";
import type { BoardTask, BoardRun, BoardSnapshot } from "../../modules/workflow-center/src/local-session-client";
const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", async original => ({ ...await original<typeof import("../../modules/workflow-center/src/local-session-client")>(), createLocalSessionClient: connection.create }));
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
afterEach(() => { cleanup(); vi.restoreAllMocks(); });
function task(id = "A", status = "running", runId = "run-1") {
  return { id, title: "工程任务" + id, description: "", source: "manual", tool: "codex", model: "", project: "test", lane: status === "running" ? "running" : "review",
    disposition: "active", previousDisposition: "active", revision: 1, manualLane: false, running: status === "running", session: null, sessionId: null, createdAt: "", updatedAt: "",
    currentRun: { id: runId, taskId: id, status, gatewayTaskId: null, request: { targetId: "sample", adapter: "codex-native" }, startedAt: "", completedAt: null } as BoardRun } as BoardTask;
}
it("baselines old results, notifies terminal changes once, and never edits tasks when read", () => {
  const store = createTaskResultNotices(), notify = vi.fn(); store.subscribe(notify);
  store.observe([task("A", "completed"), task("B")]); expect(store.snapshot().size).toBe(0);
  const completed = task("B", "completed"); const before = structuredClone(completed);
  store.observe([task("A", "completed"), completed]); expect([...store.snapshot()]).toEqual(["B"]);
  store.observe([{ ...completed, revision: 99, title: "改名", updatedAt: "new" }]); expect(notify).toHaveBeenCalledTimes(1);
  store.read("B"); expect(store.snapshot().size).toBe(0); expect(completed).toEqual(before);
  store.observe([completed]); expect(store.snapshot().size).toBe(0);
  store.observe([task("B", "running", "run-2")]); expect(store.snapshot().size).toBe(0);
  store.observe([task("B", "failed", "run-2")]); expect([...store.snapshot()]).toEqual(["B"]);
});
it("does not report approval changes, heartbeats, delivered inputs or unseen old tasks as new results", () => {
  const store = createTaskResultNotices(); store.observe([task()]);
  store.observe([{ ...task(), currentRun: { ...task().currentRun!, pendingApprovals: 1 } }, task("new", "completed")]);
  expect(store.snapshot().size).toBe(0);
  const source = { ...task(), currentRun: undefined, session: { id: "source", lastReply: { id: "reply", status: "delivered" } } } as BoardTask;
  expect(taskResultMarker(source)).toBeUndefined();
  store.observe([source]); expect(store.snapshot().size).toBe(0);
});
it("tracks native turn endings without replacing them with an older local reply", () => {
  const store = createTaskResultNotices();
  const source = { ...task(), currentRun: undefined, session: { id: "source", lastTurnId: "turn", lastTurnStatus: "inProgress",
    lastReply: { id: "old", status: "completed" } } } as BoardTask;
  store.observe([source]); expect(taskResultMarker(source)).toBeUndefined();
  store.observe([{ ...source, session: { ...source.session!, lastTurnStatus: "completed" } }]);
  expect([...store.snapshot()]).toEqual(["A"]); store.read("A");
  store.observe([{ ...source, session: { ...source.session!, lastTurnStatus: "completed", stateObservedAt: 99 } }]);
  expect(store.snapshot().size).toBe(0);
});
it("ignores the same completed receipt while Qoder temporarily lacks a turn ID", () => {
  const store = createTaskResultNotices();
  const card = { ...task(), currentRun: undefined, session: { id: "qoder:one", tool: "qoder",
    lastReply: { id: "old", status: "completed" } } } as BoardTask;
  const returned = (id: string) => ({ ...card, session: { ...card.session!, lastTurnId: id, lastTurnStatus: "completed" as const } });
  store.observe([returned("first")]);
  store.observe([card]);
  expect(store.snapshot().size).toBe(0);
  store.observe([returned("first")]);
  expect(store.snapshot().size).toBe(0);
  store.observe([returned("second")]);
  expect([...store.snapshot()]).toEqual(["A"]);
});
it("resets notices on connection/database changes rather than inheriting another scope", () => {
  let scope = "one"; const client = { draftScope: () => scope };
  function Fixture({ tasks }: { tasks: BoardTask[] }) { const { pending } = useTaskResultNotices(client, tasks); return <output>{pending.size}</output>; }
  const view = render(<Fixture tasks={[task()]} />); view.rerender(<Fixture tasks={[task("A", "completed")]} />);
  expect(screen.getByRole("status").textContent).toBe("1");
  scope = "two"; view.rerender(<Fixture tasks={[task("A", "completed")]} />);
  expect(screen.getByRole("status").textContent).toBe("0");
});
it("filters new results and clears only the local notice, with no task mutation or launch", async () => {
  let receive!: (value: BoardSnapshot) => void, sequence = 0;
  const snapshot = (tasks = [task(), task("B", "completed")]) => ({ tasks, sessions: [], providers: [], processError: false, limitPerProvider: 200,
    fetchedAt: new Date(Date.UTC(2026, 10, 11, 0, 0, ++sequence)).toISOString() }) as BoardSnapshot;
  const api = { connect: vi.fn(async () => {}), board: vi.fn(async () => snapshot()), draftScope: () => "result-scope",
    watchBoard: vi.fn((callback) => { receive = callback; return new Promise<void>(() => {}); }),
    executionOptions: vi.fn(async () => ({ enabled: false, targets: [], adapters: [], note: "" })), taskRuns: vi.fn(async () => ({ runs: [] })),
    changeTasks: vi.fn(), startRun: vi.fn() };
  connection.create.mockReturnValue(api); render(<TaskBoard />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "工程任务B" }); await waitFor(() => expect(receive).toBeTypeOf("function"));
  expect(screen.getByRole("button", { name: "结果更新 0" })).toBeTruthy();
  act(() => receive(snapshot([task("A", "completed"), task("B", "completed")])));
  const filter = await screen.findByRole("button", { name: "结果更新 1" });
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "工程任务B" } });
  expect(screen.getByRole("button", { name: "结果更新 0" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "" } });
  expect(screen.getByRole("button", { name: "结果更新 1" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "标记结果已阅：工程任务A" }));
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "工程任务A" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  act(() => receive(snapshot([task("A", "completed", "run-2"), task("B", "completed")])));
  expect(screen.getByRole("button", { name: "结果更新 1" })).toBeTruthy();
  fireEvent.click(filter); expect(screen.queryByRole("article", { name: "工程任务B" })).toBeNull();
  const card = screen.getByRole("article", { name: "工程任务A" });
  fireEvent.click(within(card).getByRole("button", { name: "标记结果已阅：工程任务A" }));
  expect(screen.queryByRole("article")).toBeNull(); expect(document.activeElement).toBe(filter);
  expect(screen.getByText("暂无结果更新")).toBeTruthy();
  expect(screen.getByRole("option", { name: "全部任务 · 0" })).toBeTruthy();
  fireEvent.click(filter); expect(screen.getByRole("article", { name: "工程任务A" })).toBeTruthy();
  act(() => receive(snapshot([task("A", "completed", "run-2"), { ...task("B", "completed", "run-3"), disposition: "archive" }])));
  expect(screen.getByRole("button", { name: "结果更新 0" })).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "任务范围" }), { target: { value: "archive" } });
  expect(screen.getByRole("button", { name: "结果更新 1" })).toBeTruthy();
  expect(screen.getByRole("article", { name: "工程任务B" })).toBeTruthy();
  expect(api.changeTasks).not.toHaveBeenCalled(); expect(api.startRun).not.toHaveBeenCalled(); expect(api.board).toHaveBeenCalledTimes(1);
});
