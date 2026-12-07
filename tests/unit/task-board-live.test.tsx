// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, act, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import type { BoardSnapshot, BoardTask, LocalMessages, RunEvent } from "../../modules/workflow-center/src/local-session-client";
import * as boardModel from "../../modules/workflow-center/src/task-board-model";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TerminalView", () => ({ default: () => null }));
const originalShowModal = HTMLDialogElement.prototype.showModal;
const originalClose = HTMLDialogElement.prototype.close;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  HTMLDialogElement.prototype.showModal = originalShowModal;
  HTMLDialogElement.prototype.close = originalClose;
});

function makeCardsVisible() {
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private receive: IntersectionObserverCallback) {}
    observe(target: HTMLElement) {
      queueMicrotask(() => { if (target.isConnected) this.receive([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); });
    }
    disconnect() {}
  });
}

it("shows only current assistant output on a visible running card and closes the preview on demand", async () => {
  makeCardsVisible();
  const first = snapshot("running"), client = editableBoard();
  const task = first.tasks[0]!;
  task.running = true;
  task.currentRun = { id: "run-a", status: "running", gatewayTaskId: "gateway-a", request: {} } as BoardTask["currentRun"];
  const watch = vi.fn((_task: string, _run: string, _after: number, _receive: (event: RunEvent) => void,
    _signal: AbortSignal, _synced: () => void) => new Promise<void>(() => {}));
  client.board.mockResolvedValue(first);
  connection.create.mockReturnValue({ ...client, watchRun: watch });
  render(<TaskBoard />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
  const [taskId, run, after, receive, signal, synced] = watch.mock.calls[0]!;
  expect([taskId, run, after]).toEqual([task.id, "run-a", 0]);
  const event = (sequence: number, data: RunEvent["data"], gateway = "gateway-a") => receive({ taskId: gateway, type: "progress", sequence, data });
  act(() => {
    event(1, { kind: "text", text: "上一轮历史内容", itemId: "old" });
    event(2, { kind: "turn", turnId: "current" });
    event(3, { kind: "summary-delta", delta: "合成推理", itemId: "private" });
    event(4, { kind: "tool-output", delta: "合成命令原始输出", itemId: "tool" });
    event(5, { kind: "text-delta", delta: "Running ", itemId: "assistant" });
  });
  expect(screen.queryByRole("group", { name: "助手输出预览" })).toBeNull();
  act(() => {
    event(6, { kind: "text-delta", delta: "checks", itemId: "assistant" });
    event(7, { kind: "text", text: "错来源内容", itemId: "other" }, "wrong-gateway");
    synced();
  });
  const panel = await screen.findByRole("group", { name: "助手输出预览" });
  expect(panel.querySelector("code")?.textContent).toBe("Running checks");
  act(() => event(7, { kind: "text-delta", delta: " complete", itemId: "assistant" }));
  await within(panel).findByText("Running checks complete");
  fireEvent.click(screen.getByLabelText("看板工具"));
  fireEvent.click(screen.getByRole("button", { name: "卡片实时输出" }));
  try {
    expect(signal.aborted).toBe(true);
    expect(screen.queryByRole("group", { name: "助手输出预览" })).toBeNull();
    expect(client.startRun).not.toHaveBeenCalled();
  } finally { window.localStorage?.removeItem("newma.kanban.card-output.v1"); }
});

it("holds the original history as a baseline and clears text when the source changes", async () => {
  makeCardsVisible();
  const first = snapshot("running"), client = editableBoard(), sessionId = "qoder:synthetic";
  const session = { id: sessionId, status: "running", statusReason: "合成任务正在执行" } as LocalMessages["session"];
  first.tasks[0] = { ...first.tasks[0]!, source: "session", session, sessionId, running: true };
  client.board.mockResolvedValue(first);
  const watch = vi.fn((_id: string, _receive: (data: LocalMessages) => void, _signal: AbortSignal,
    _activity: unknown, _limit: number) => new Promise<void>(() => {}));
  connection.create.mockReturnValue({ ...client, watchMessages: watch });
  render(<TaskBoard />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
  const [id, receive, signal, , limit] = watch.mock.calls[0]!;
  expect([id, limit]).toEqual([sessionId, 4]);
  const history = (id: string, text: string, sourceId = "source-a"): LocalMessages => ({ session, historyNote: "", sourceId,
    messages: [{ id, role: "assistant", text }] });
  act(() => receive(history("old", "先前的输出")));
  expect(screen.queryByRole("group", { name: "助手输出预览" })).toBeNull();
  act(() => receive(history("current", "实时写入的输出")));
  await screen.findByText("实时写入的输出");
  act(() => receive(history("current", "同一个会话 ID 的另一份记录", "source-b")));
  expect(screen.queryByRole("group", { name: "助手输出预览" })).toBeNull();
  const next = snapshot("review", 2);
  act(() => client.watchBoard.mock.calls[0]![0](next));
  expect(signal.aborted).toBe(true);
});

it("moves the same card between visible lanes and honors reduced motion", async () => {
  const client = editableBoard();
  const preference = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => preference);
  const cancel = vi.fn();
  const animate = vi.fn(() => ({ finished: new Promise(() => {}), cancel }));
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
  Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.dataset.kbTaskId) {
      const x = { incomplete: 210, running: 390, review: 570 }[this.dataset.kbLane!] ?? 20;
      return new DOMRect(x, 220, 140, 90);
    }
    return new DOMRect(0, 100, 900, 500);
  });
  try {
    connection.create.mockReturnValue(client);
    const view = render(<TaskBoard />);
    fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
    await screen.findByRole("article", { name: "合成状态验收" });
    act(() => client.watchBoard.mock.calls[0]![0](snapshot("running", 2)));
    expect(animate.mock.calls.length).toBe(2);
    expect(animate.mock.calls[0]).toEqual([[{ transform: "translate(-180px, 0px)" }, { transform: "translate(0, 0)" }], expect.objectContaining({ duration: 240 })]);
    expect(screen.getByRole("article", { name: "合成状态验收" }).getAttribute("data-kb-lane")).toBe("running");
    fireEvent.scroll(view.container.querySelector(".kb-cards")!);
    expect(cancel).toHaveBeenCalledTimes(2);
    preference.matches = true;
    act(() => client.watchBoard.mock.calls[0]![0](snapshot("review", 3)));
    expect(animate.mock.calls.length).toBe(2);
    expect(screen.getByRole("article", { name: "合成状态验收" }).getAttribute("data-kb-lane")).toBe("review");
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "animate", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  }
});

function snapshot(lane = "incomplete", revision = 1): BoardSnapshot {
  return { fetchedAt: `2026-10-25T01:00:0${revision}Z`, sessions: [], providers: [], processError: false, limitPerProvider: 200,
    tasks: [{ id: "synthetic-task", title: "合成状态验收", lane, revision, sessionId: null, source: "manual", project: "test", tool: "codex", model: "", description: "test",
      disposition: "active", previousDisposition: "active", manualLane: true, running: false, session: null, createdAt: "", updatedAt: "" }] } as BoardSnapshot;
}

it("subscribes only after connection and updates card state without rereading the page", async () => {
  let receive!: (data: BoardSnapshot) => void;
  let signal!: AbortSignal;
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => snapshot()),
    watchBoard: vi.fn((callback, abortSignal) => { receive = callback; signal = abortSignal; return new Promise(() => {}); }) };
  connection.create.mockReturnValue(client);
  const view = render(<TaskBoard />);
  expect(client.watchBoard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  await act(async () => receive(snapshot("review", 2)));
  await screen.findByRole("button", { name: "确认完成" });
  expect(screen.getByText(/状态自动同步/)).toBeTruthy();
  expect(client.board).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(signal.aborted).toBe(true);
});

it("keeps the user's newer card state while showing a fresher native running status", async () => {
  const first = snapshot("review", 3);
  first.tasks[0] = { ...first.tasks[0]!, source: "session", sessionId: "session-a",
    session: { id: "session-a", status: "idle", statusReason: "等待处理", stateObservedAt: 10 } as BoardSnapshot["sessions"][number] };
  const client = editableBoard(); client.board.mockResolvedValue(first); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const card = await screen.findByRole("article", { name: "合成状态验收" });
  expect(within(card).getByRole("button", { name: "确认完成" })).toBeTruthy();
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  const incoming = structuredClone(first); incoming.fetchedAt = "2026-10-25T01:00:04Z";
  incoming.tasks[0]!.revision = 2;
  incoming.tasks[0]!.session = { ...incoming.tasks[0]!.session!, status: "running", statusReason: "正在执行", stateObservedAt: 11 };
  act(() => client.watchBoard.mock.calls[0]![0](incoming));
  expect(within(card).getByText(/运行中 · 正在执行/)).toBeTruthy();
  expect(within(card).queryByRole("button", { name: "确认完成" })).toBeNull();
  expect(client.changeTasks).not.toHaveBeenCalled();
});

it("does not refilter unchanged cards on each heartbeat, but updates stale status across minutes", async () => {
  const now = Date.parse("2026-10-29T12:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const filters = vi.spyOn(boardModel, "selectTasks");
  const first = snapshot(); first.fetchedAt = new Date(now).toISOString();
  first.tasks[0]!.updatedAt = new Date(now - 7 * 86400000 + 30000).toISOString();
  const client = editableBoard(); client.board.mockResolvedValue(first); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  filters.mockClear();
  const receive = client.watchBoard.mock.calls[0]![0];
  const same = structuredClone(first); same.fetchedAt = new Date(now + 10000).toISOString();
  clock.mockReturnValue(now + 10000);
  act(() => receive(same));
  expect(filters).not.toHaveBeenCalled();
  const later = structuredClone(first); later.fetchedAt = new Date(now + 60000).toISOString();
  clock.mockReturnValue(now + 60000);
  act(() => receive(later));
  expect(screen.getByText("久未动")).toBeTruthy();
  fireEvent.change(screen.getByRole("combobox", { name: "任务范围" }), { target: { value: "stale" } });
  expect(screen.getByRole("article", { name: "合成状态验收" })).toBeTruthy();
});

it("falls back to read-only refresh when the update channel fails", async () => {
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => snapshot()), watchBoard: vi.fn(async () => { throw new Error("stream offline"); }) };
  connection.create.mockReturnValue(client);
  render(<TaskBoard />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  await screen.findByText(/状态每 10 秒核验/);
  expect(client.board.mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(screen.getByRole("article", { name: "合成状态验收" })).toBeTruthy();
});

it("falls back to a read-only refresh when an open update stream stops receiving data", async () => {
  let stalled!: () => void;
  const timeout = vi.spyOn(globalThis, "setTimeout");
  const client = editableBoard(); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  const [receive, signal] = client.watchBoard.mock.calls[0]!;
  act(() => receive(snapshot("review", 2)));
  await screen.findByText(/状态自动同步/);
  const call = timeout.mock.calls.find(([, delay]) => delay === 30000);
  expect(call).toBeDefined(); stalled = call![0] as () => void;
  const updated = snapshot("done", 3); client.board.mockResolvedValue(updated);
  act(() => stalled());
  expect(signal.aborted).toBe(true);
  await screen.findByText(/状态每 10 秒核验/);
  await waitFor(() => expect(client.board).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("button", { name: "确认完成" })).toBeNull());
  expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
  const retry = timeout.mock.calls.findLast(([, delay]) => delay === 30000)![0] as () => void;
  act(() => retry());
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(2));
  act(() => client.watchBoard.mock.calls[1]![0](updated));
  await screen.findByText(/状态自动同步/);
  expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
});

it("uses a short pointer opening but immediate keyboard opening without changing board layout", async () => {
  const show = HTMLDialogElement.prototype.showModal, close = HTMLDialogElement.prototype.close;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  try {
    connection.create.mockReturnValue({ connect: vi.fn(async () => {}), board: vi.fn(async () => snapshot()),
      watchBoard: vi.fn(() => new Promise<void>(() => {})), executionOptions: vi.fn(async () => ({ enabled: false, targets: [], adapters: [], note: "合成无执行" })), taskRuns: vi.fn(async () => ({ runs: [] })) });
    render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
    const card = await screen.findByRole("article", { name: "合成状态验收" });
    fireEvent.click(card, { detail: 1 });
    expect(screen.getByRole("dialog").getAttribute("data-kb-open-motion")).toBe("pointer");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.keyDown(card, { key: "Enter" });
    expect(screen.getByRole("dialog").getAttribute("data-kb-open-motion")).toBe("instant");
    expect(screen.getByLabelText("任务状态矩阵").querySelectorAll(".kb-lane").length).toBe(5);
  } finally { cleanup(); HTMLDialogElement.prototype.showModal = show; HTMLDialogElement.prototype.close = close; }
});

function editableBoard() {
  const scope = "synthetic-board-" + crypto.randomUUID();
  return { draftScope: () => scope, connect: vi.fn(async () => {}), board: vi.fn(async () => snapshot()),
    task: vi.fn(async (_id: string, _signal?: AbortSignal) => snapshot().tasks[0]!),
    watchBoard: vi.fn((_receive: (data: BoardSnapshot) => void, _signal: AbortSignal, _activity?: () => void) => new Promise<void>(() => {})),
    executionOptions: vi.fn(async () => ({ enabled: true, targets: [{ id: "sample", label: "sample", editable: true }],
      adapters: [{ id: "codex-native", label: "Codex", conversation: true, editing: true, models: [] }], note: "synthetic" })),
    taskRuns: vi.fn(async () => ({ runs: [] })), startRun: vi.fn(), changeTasks: vi.fn() };
}

it("uses the same completion guard for drag and batch and leaves approvals in place", async () => {
  const client = editableBoard(), baseline = snapshot("review");
  const ready = { ...baseline.tasks[0]!, currentRun: { status: "completed" } as BoardTask["currentRun"] };
  const waiting: BoardTask = { ...baseline.tasks[0]!, id: "waiting", title: "原会话审批", source: "session", sessionId: "codex:waiting",
    session: { id: "codex:waiting", status: "attention", waitingFor: ["approval"] } as BoardTask["session"] };
  baseline.tasks = [ready, waiting];
  client.board.mockResolvedValue(baseline);
  client.changeTasks.mockResolvedValue({ changed: [{ ...ready, lane: "done", revision: 2 }], skipped: [] });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "原会话审批" });
  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  const approval = screen.getByRole("article", { name: "原会话审批" });
  expect(within(approval).getByRole("button", { name: "查看原会话" })).toBeTruthy();
  const original = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => document.querySelector('[data-kb-drop="done"]') });
  try {
    const grip = within(approval).getByRole("button", { name: "拖动任务" });
    fireEvent(grip, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    fireEvent(window, new MouseEvent("pointerup", { clientX: 20, clientY: 20 }));
    expect(screen.getByRole("status").textContent).toContain("等你审批或回答");
    expect(client.changeTasks).not.toHaveBeenCalled();
  } finally {
    if (original) Object.defineProperty(document, "elementFromPoint", original);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }

  fireEvent.click(screen.getByRole("button", { name: "多选管理" }));
  fireEvent.click(screen.getByRole("button", { name: "全选当前筛选结果" }));
  fireEvent.click(screen.getByRole("button", { name: "批量确认完成" }));
  expect(client.changeTasks).toHaveBeenCalledWith([{ id: ready.id, revision: ready.revision }], "done");
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("已确认完成 1 项；跳过 1 项"));
  const accepted = screen.getByRole("article", { name: ready.title });
  expect(within(accepted).getByText("已由你确认完成")).toBeTruthy();
  expect(accepted.closest('[data-kb-drop="done"]')).toBeTruthy();
  expect(approval.closest('[data-kb-drop="review"]')).toBeTruthy();
});

it("can return a result for more work without completing or archiving", async () => {
  const client = editableBoard(), baseline = snapshot("review");
  const ready = { ...baseline.tasks[0]!, currentRun: { status: "completed" } as BoardTask["currentRun"] };
  baseline.tasks = [ready];
  client.board.mockResolvedValue(baseline);
  client.changeTasks.mockResolvedValue({ changed: [{ ...ready, lane: "incomplete", revision: 2 }], skipped: [] });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.click(await screen.findByRole("button", { name: "退回未完成" }));
  await waitFor(() => expect(screen.getByRole("status").textContent).toContain("已退回未完成 1 项"));
  expect(client.changeTasks).toHaveBeenCalledWith([{ id: ready.id, revision: ready.revision }], "incomplete");
  expect(client.startRun).not.toHaveBeenCalled();
});

it("refreshes a native workspace grant on its own card without waiting for a full board scan", async () => {
  const client = editableBoard(), initial = snapshot();
  const source = { id: "qoder:original", nativeId: "original", tool: "qoder", status: "idle", active: false,
    replySupported: true, replyReason: "", cwd: "/synthetic", title: "合成状态验收", model: "" };
  initial.tasks[0] = { ...initial.tasks[0]!, source: "session", sessionId: source.id, tool: "qoder", session: source as any };
  initial.tasks.push({ ...snapshot().tasks[0]!, id: "other-native-card", title: "其他卡片保持" });
  client.board.mockResolvedValue(initial);
  let state: any = { supported: false, canStart: false, terminal: null, reason: "原工程未授权",
    guidance: { code: "workspace-not-enabled", nextStep: "仅本卡", workspace: "/synthetic" }, authorization: { workspace: "/synthetic", revision: 1 } };
  const grant = vi.fn(async () => {
    state = { supported: true, canStart: true, terminal: null, reason: "", targetId: "sample", revision: 2,
      workspaceAccess: { workspace: "/synthetic", revision: 2 } };
    return state;
  });
  Object.assign(client, { messages: vi.fn(async () => ({ session: source, messages: [] })), models: vi.fn(async () => ({ supported: false, models: [] })),
    agentTerminal: vi.fn(async () => state), setAgentTerminalWorkspaceAccess: grant, startAgentTerminal: vi.fn() });
  client.task.mockResolvedValue({ ...initial.tasks[0]!, revision: 2 });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const other = await screen.findByRole("article", { name: "其他卡片保持" });
  fireEvent.keyDown(screen.getByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }, { timeout: 5000 }), { target: { value: "保留我的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "原生 CLI", exact: true }));
  fireEvent.click(await screen.findByText("如何接入此原会话"));
  let finish!: (value: BoardSnapshot) => void;
  client.board.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  fireEvent.click(screen.getByRole("checkbox", { name: /仅授权本卡/ }));
  fireEvent.click(screen.getByRole("button", { name: "授权本卡原工程" }));
  await waitFor(() => expect(client.task).toHaveBeenCalledOnce());
  expect(client.board).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("article", { name: "其他卡片保持" })).toBe(other);
  await act(async () => finish(initial));
  expect(client.board).toHaveBeenCalledTimes(2);
  fireEvent.click(within(screen.getByRole("dialog", { name: "任务对话" })).getByRole("button", { name: "对话", exact: true }));
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留我的草稿");
  expect(grant).toHaveBeenCalledExactlyOnceWith("synthetic-task", 1, "/synthetic", true);
  expect(client.startRun).not.toHaveBeenCalled();
});

it("opens a newly saved conversation by its own record without rescanning the board", async () => {
  const client = editableBoard();
  const created = vi.fn(async (draft: any) => ({ ...snapshot().tasks[0]!, ...draft, lane: "todo", revision: 1 }));
  Object.assign(client, { createTask: created });
  client.task.mockImplementation(async id => id === "synthetic-task" ? snapshot().tasks[0]! : created.mock.results[0]!.value);
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("button", { name: "新建独立任务" }));
  fireEvent.change(screen.getByRole("textbox", { name: "新任务标题" }), { target: { value: "刚建立的独立任务" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并打开任务" }));
  await waitFor(() => expect(screen.getByRole("dialog", { name: "任务对话" }).querySelector("h2")?.textContent).toBe("刚建立的独立任务"));
  expect(screen.getByRole("article", { name: "刚建立的独立任务" })).toBeTruthy();
  expect(client.task).toHaveBeenCalledTimes(2);
  expect(client.board).toHaveBeenCalledOnce(); expect(created).toHaveBeenCalledOnce(); expect(client.startRun).not.toHaveBeenCalled();
});

it.each(["next", "close"])("cancels a pending new-task open when the user chooses %s", async action => {
  const client = editableBoard(), initial = snapshot();
  initial.tasks.push({ ...initial.tasks[0]!, id: "other-task", title: "另一条任务" });
  client.board.mockResolvedValue(initial);
  const created = vi.fn(async (draft: any) => ({ ...initial.tasks[0]!, ...draft, lane: "todo", revision: 1 }));
  Object.assign(client, { createTask: created });
  let finish!: (task: BoardTask) => void, openingSignal!: AbortSignal;
  client.task.mockImplementation((id, signal) => {
    const existing = initial.tasks.find(task => task.id === id);
    if (existing) return Promise.resolve(existing);
    openingSignal = signal!;
    return new Promise(resolve => { finish = resolve; });
  });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "保留切卡前的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "新建独立任务" }));
  fireEvent.change(screen.getByRole("textbox", { name: "新任务标题" }), { target: { value: "延迟打开的新任务" } });
  fireEvent.click(screen.getByRole("button", { name: "保存并打开任务" }));
  await waitFor(() => expect(openingSignal).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: action === "next" ? "下一条任务" : "关闭对话" }));
  await act(async () => finish(await created.mock.results[0]!.value));
  if (action === "next") expect(screen.getByRole("dialog", { name: "任务对话" }).querySelector("h2")?.textContent).toBe("另一条任务");
  else expect(screen.queryByRole("dialog", { name: "任务对话" })).toBeNull();
  expect(openingSignal.aborted).toBe(true);
  fireEvent.keyDown(screen.getByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  expect((await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留切卡前的草稿");
  expect(client.board).toHaveBeenCalledOnce(); expect(client.startRun).not.toHaveBeenCalled();
});

it("keeps the accepted-run guard when the task read fails and releases it only after a successful retry", async () => {
  const client = editableBoard();
  Object.assign(client, { watchRun: vi.fn(() => new Promise(() => {})) });
  client.startRun.mockImplementation(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "test-gateway", request, error: "", startedAt: "", completedAt: null }));
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "合成需求" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  client.task.mockRejectedValueOnce(Object.assign(Error("SYNTHETIC_REFRESH_FAILURE"), { status: 503 }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }));
  await screen.findByText(/本卡状态同步失败/);
  expect(screen.getByText(/已收到回执，等待本卡状态同步/)).toBeTruthy();
  expect(client.startRun).toHaveBeenCalledTimes(1);
  const [taskId, request] = client.startRun.mock.calls[0]!;
  const updated = snapshot("incomplete", 2);
  updated.tasks[0] = { ...updated.tasks[0]!, running: true, currentRun: { id: request.requestId, taskId, status: "queued", gatewayTaskId: "test-gateway", request, error: "", startedAt: "", completedAt: null } };
  client.task.mockResolvedValueOnce(updated.tasks[0]!);
  fireEvent.click(screen.getByRole("button", { name: "重新刷新状态" }));
  await waitFor(() => expect(screen.queryByText(/已收到回执，等待本卡状态同步/)).toBeNull());
  expect(client.startRun).toHaveBeenCalledTimes(1);
  expect(client.board).toHaveBeenCalledTimes(1);
  expect(client.task).toHaveBeenCalledTimes(2);
});

it("recognizes a verified accepted run superseded by a newer running turn", async () => {
  const client = editableBoard();
  Object.assign(client, { watchRun: vi.fn(() => new Promise(() => {})),
    taskRun: vi.fn(async (taskId: string, id: string) => ({ id, taskId, status: "completed", request: client.startRun.mock.calls[0]![1] })) });
  client.startRun.mockImplementation(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "合成第一轮" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  client.task.mockImplementationOnce(async () => {
    const next = snapshot("running", 4), [taskId, request] = client.startRun.mock.calls[0]!;
    next.tasks[0] = { ...next.tasks[0]!, running: true, currentRun: { id: "newer-run", taskId, status: "running", gatewayTaskId: "new-gateway", request: { ...request, requestId: "newer-run", revision: request.revision + 1 }, error: "", startedAt: "", completedAt: null } };
    return next.tasks[0]!;
  });
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }));
  await waitFor(() => expect((client as typeof client & { taskRun: ReturnType<typeof vi.fn> }).taskRun).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByText(/已收到回执，等待本卡状态同步/)).toBeNull());
  expect(client.startRun).toHaveBeenCalledTimes(1);
  expect((client as typeof client & { taskRun: ReturnType<typeof vi.fn> }).taskRun).toHaveBeenCalledWith("synthetic-task", client.startRun.mock.calls[0]![1].requestId);
  expect(client.board).toHaveBeenCalledTimes(1);
});

it("confirms an accepted run without waiting for a background catalog scan or replacing other cards", async () => {
  const client = editableBoard(), initial = snapshot();
  initial.tasks.push({ ...initial.tasks[0]!, id: "other-card", title: "其他卡片保持" });
  client.board.mockResolvedValue(initial);
  let finishScan!: (value: BoardSnapshot) => void;
  Object.assign(client, { watchRun: vi.fn(() => new Promise(() => {})) });
  client.startRun.mockImplementation(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  client.task.mockImplementation(async id => ({ ...initial.tasks[0]!, id, revision: 2, lane: "running", running: true,
    currentRun: { ...await client.startRun.mock.results[0]!.value } }));
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "只核验本轮" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  client.board.mockImplementationOnce(() => new Promise(resolve => { finishScan = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(client.board).toHaveBeenCalledTimes(2);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }));
  await waitFor(() => expect(client.task).toHaveBeenCalledOnce());
  await waitFor(() => expect(screen.queryByText(/已收到回执，等待本卡状态同步/)).toBeNull());
  expect(screen.queryByText(/本卡状态同步失败/)).toBeNull();
  const card = screen.getByRole("article", { name: "合成状态验收" });
  expect(within(card).getByText("排队中")).toBeTruthy();
  expect(screen.getByRole("article", { name: "其他卡片保持" })).toBeTruthy();
  expect(client.task).toHaveBeenCalledWith("synthetic-task", expect.any(AbortSignal));
  await act(async () => finishScan({ ...initial, fetchedAt: "2026-10-25T02:00:00Z" }));
  expect(within(card).getByText("排队中")).toBeTruthy();
  expect(client.board).toHaveBeenCalledTimes(2);
  expect(client.startRun).toHaveBeenCalledOnce();
});

it("does not release an accepted receipt for a different task returned by the detail endpoint", async () => {
  const client = editableBoard();
  Object.assign(client, { watchRun: vi.fn(() => new Promise(() => {})) });
  client.startRun.mockImplementation(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  client.task.mockImplementation(async () => ({ ...snapshot().tasks[0]!, id: "wrong-card", title: "不能覆盖当前卡", revision: 2,
    currentRun: { ...await client.startRun.mock.results[0]!.value } }));
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "合成身份校验" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }));
  await screen.findByText(/本卡状态同步失败/);
  expect(screen.getByText(/已收到回执，等待本卡状态同步/)).toBeTruthy();
  expect(screen.queryByText("不能覆盖当前卡")).toBeNull();
  expect(client.board).toHaveBeenCalledTimes(1);
  expect(client.startRun).toHaveBeenCalledOnce();
});

it.each(["unmount", "database"] as const)("cancels the targeted receipt read on %s and ignores a late result", async ending => {
  const client = editableBoard();
  let scope = "receipt-db-a-" + crypto.randomUUID(), finish!: (row: BoardTask) => void;
  Object.assign(client, { draftScope: () => scope, watchRun: vi.fn(() => new Promise(() => {})) });
  client.startRun.mockImplementation(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  client.task.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  connection.create.mockReturnValue(client);
  const view = render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "保留隔离" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }));
  await waitFor(() => expect(client.task).toHaveBeenCalledOnce());
  const signal = client.task.mock.calls[0]![1]!;
  if (ending === "unmount") view.unmount();
  else {
    scope = "receipt-db-b-" + crypto.randomUUID();
    const next = snapshot(); next.tasks[0] = { ...next.tasks[0]!, id: "new-db-card", title: "新任务库卡片" };
    client.board.mockResolvedValue(next);
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await screen.findByRole("article", { name: "新任务库卡片" });
  }
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ ...snapshot().tasks[0]!, title: "不能泄露的旧任务", revision: 3,
    currentRun: { ...await client.startRun.mock.results[0]!.value } }));
  expect(screen.queryByText("不能泄露的旧任务")).toBeNull();
  expect(client.startRun).toHaveBeenCalledOnce();
});

it("renews the live watchdog on heartbeat and removes it on close", async () => {
  const timeout = vi.spyOn(globalThis, "setTimeout"), clear = vi.spyOn(globalThis, "clearTimeout");
  const client = editableBoard(); connection.create.mockReturnValue(client);
  const view = render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  const index = timeout.mock.calls.findIndex(([, delay]) => delay === 30000);
  expect(index).toBeGreaterThanOrEqual(0);
  const previous = timeout.mock.results[index]!.value;
  act(() => client.watchBoard.mock.calls[0]![2]!());
  expect(clear).toHaveBeenCalledWith(previous);
  const latestIndex = timeout.mock.calls.findLastIndex(([, delay]) => delay === 30000);
  expect(latestIndex).toBeGreaterThan(index);
  const latest = timeout.mock.results[latestIndex]!.value;
  view.unmount(); expect(clear).toHaveBeenCalledWith(latest);
});

it("keeps the open dialog and draft during a transient read failure, then recovers without sending", async () => {
  const client = editableBoard(); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "KEEP_WHEN_OFFLINE" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  client.board.mockRejectedValueOnce(Object.assign(Error("TEMPORARY_READ"), { status: 503 }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByText(/任务状态待刷新，历史和草稿已保留/);
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("KEEP_WHEN_OFFLINE");
  expect((within(screen.getByRole("dialog")).getByRole("button", { name: "启动任务" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "KEEP_EDITING_OFFLINE" } });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  fireEvent.click(screen.getByRole("button", { name: "刷新任务状态" }));
  await waitFor(() => expect(screen.queryByText(/任务状态待刷新，历史和草稿已保留/)).toBeNull());
  const confirm = await screen.findByRole("checkbox", { name: /确认发送到本卡/ });
  await waitFor(() => expect((confirm as HTMLInputElement).disabled).toBe(false));
  expect((confirm as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("KEEP_EDITING_OFFLINE");
  expect(client.startRun).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("releases a stalled board refresh and keeps the open conversation available for recovery", async () => {
  const client = editableBoard(); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "KEEP_STALLED_DRAFT" } });
  const timeout = vi.spyOn(globalThis, "setTimeout");
  let signal!: AbortSignal;
  client.board.mockImplementationOnce((abortSignal?: AbortSignal) => new Promise((_resolve, reject) => {
    signal = abortSignal!;
    abortSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(signal).toBeInstanceOf(AbortSignal);
  const deadline = timeout.mock.calls.find(([, delay]) => delay === 15000);
  expect(deadline).toBeDefined();
  await act(async () => (deadline![0] as () => void)());
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("任务列表读取超时");
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("KEEP_STALLED_DRAFT");
  expect(screen.getByRole("article", { name: "合成状态验收" })).toBeTruthy();
  expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  expect((input as HTMLTextAreaElement).value).toBe("KEEP_STALLED_DRAFT");
  expect(client.startRun).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("cancels the pending board read when the board is unmounted", async () => {
  const client = editableBoard(); connection.create.mockReturnValue(client);
  const view = render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  const timeout = vi.spyOn(globalThis, "setTimeout"), clear = vi.spyOn(globalThis, "clearTimeout");
  let signal!: AbortSignal;
  client.board.mockImplementationOnce((abortSignal?: AbortSignal) => new Promise((_resolve, reject) => {
    signal = abortSignal!;
    abortSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  expect(signal).toBeInstanceOf(AbortSignal);
  const index = timeout.mock.calls.findIndex(([, delay]) => delay === 15000);
  expect(index).toBeGreaterThanOrEqual(0);
  await act(async () => view.unmount());
  expect(signal.aborted).toBe(true);
  expect(clear).toHaveBeenCalledWith(timeout.mock.results[index]!.value);
  expect(client.startRun).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("does not discard a newer live board because an older refresh failed", async () => {
  const client = editableBoard(); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  let reject!: (error: Error) => void;
  client.board.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  act(() => client.watchBoard.mock.calls[0][0](snapshot("review", 2)));
  await act(async () => reject(Error("OLD_REFRESH_FAILURE")));
  expect(screen.getByRole("button", { name: "确认完成" })).toBeTruthy();
  expect(screen.queryByText(/OLD_REFRESH_FAILURE/)).toBeNull();
});

it("refreshes again after an older read overlaps a card action", async () => {
  const client = editableBoard();
  const initial = snapshot("review", 1);
  initial.tasks.push({ ...initial.tasks[0]!, id: "second-task", title: "另一项任务", lane: "incomplete" });
  client.board.mockResolvedValue(initial);
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const confirm = await screen.findByRole("button", { name: "确认完成" });
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  let resolveOld!: (value: BoardSnapshot) => void;
  client.board.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  const updated = snapshot("done", 2);
  updated.tasks.push({ ...initial.tasks[1]!, lane: "review", revision: 2 });
  let resolveChange!: (value: { changed: BoardSnapshot["tasks"]; skipped: never[] }) => void;
  client.changeTasks.mockImplementationOnce(() => new Promise(resolve => { resolveChange = resolve; }));
  client.board.mockResolvedValue(updated);
  fireEvent.click(confirm);
  await waitFor(() => expect(client.changeTasks).toHaveBeenCalledTimes(1));
  act(() => client.watchBoard.mock.calls[0]![0](updated));
  await act(async () => resolveChange({ changed: [updated.tasks[0]!], skipped: [] }));
  await act(async () => resolveOld(initial));
  await waitFor(() => expect(client.board).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(within(screen.getByRole("article", { name: "另一项任务" })).getByRole("button", { name: "确认完成" })).toBeTruthy());
  expect(within(screen.getByRole("article", { name: "合成状态验收" })).queryByRole("button", { name: "确认完成" })).toBeNull();
  expect(client.changeTasks).toHaveBeenCalledTimes(1);
});

it("replaces the old board on a database change and ignores its previous live stream", async () => {
  const client = editableBoard();
  let scope = "board-a";
  Object.assign(client, { draftScope: () => scope });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledTimes(1));
  const oldStream = client.watchBoard.mock.calls[0]![0];
  const next = snapshot("incomplete", 2);
  next.tasks[0] = { ...next.tasks[0]!, id: "other-task", title: "新任务库" };
  scope = "board-b";
  client.board.mockResolvedValue(next);
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("article", { name: "新任务库" });
  expect(screen.queryByRole("article", { name: "合成状态验收" })).toBeNull();
  act(() => oldStream(snapshot("review", 3)));
  expect(screen.queryByRole("article", { name: "合成状态验收" })).toBeNull();
});

it("does not apply a delayed refresh from a database that has been disconnected", async () => {
  const client = editableBoard();
  let scope = "board-a", resolveOld!: (value: BoardSnapshot) => void;
  Object.assign(client, { draftScope: () => scope });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  client.board.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  scope = "board-b";
  await act(async () => resolveOld(snapshot("review", 2)));
  expect(screen.queryByRole("button", { name: "确认完成" })).toBeNull();
});

it("preserves an unsaved form across a database change but cannot submit it into the new database", async () => {
  const client = { ...editableBoard(), createTask: vi.fn() };
  let scope = "board-a";
  Object.assign(client, { draftScope: () => scope });
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "合成状态验收" });
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  fireEvent.change(screen.getByRole("textbox", { name: "任务标题" }), { target: { value: "未保存的需求" } });
  const next = snapshot("incomplete", 2);
  next.tasks[0] = { ...next.tasks[0]!, id: "new-task", title: "新任务库" };
  client.board.mockResolvedValue(next);
  scope = "board-b";
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("article", { name: "新任务库" });
  expect((screen.getByRole("textbox", { name: "任务标题" }) as HTMLInputElement).value).toBe("未保存的需求");
  fireEvent.click(screen.getByRole("button", { name: "保存任务" }));
  expect(client.createTask).not.toHaveBeenCalled();
  expect(screen.getByText(/任务库已切换，草稿保留/)).toBeTruthy();
});

it("does not send a stale card action when the scope changes before a render", async () => {
  const client = editableBoard();
  let scope = "board-a";
  Object.assign(client, { draftScope: () => scope });
  client.board.mockResolvedValue(snapshot("review", 1));
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const button = await screen.findByRole("button", { name: "确认完成" });
  scope = "board-b";
  fireEvent.click(button);
  expect(client.changeTasks).not.toHaveBeenCalled();
  expect(screen.queryByRole("article", { name: "合成状态验收" })).toBeNull();
});

it("clears inaccessible cards and closes the dialog when authorization fails", async () => {
  const client = editableBoard(); connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.keyDown(await screen.findByRole("article", { name: "合成状态验收" }), { key: "Enter" });
  await screen.findByRole("textbox", { name: "补充需求" });
  client.board.mockRejectedValueOnce(Object.assign(Error("ACCESS_EXPIRED"), { status: 403 }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByText(/ACCESS_EXPIRED/);
  expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.queryByRole("article", { name: "合成状态验收" })).toBeNull();
  expect(screen.getByRole("button", { name: "连接本机" })).toBeTruthy();
});
