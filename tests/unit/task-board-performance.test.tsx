// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import { selectTasks, taskSummary } from "../../modules/workflow-center/src/task-board-model";
import type { BoardSnapshot, BoardTask } from "../../modules/workflow-center/src/local-session-client";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/task-board-model", async importOriginal => {
  const actual = await importOriginal<typeof import("../../modules/workflow-center/src/task-board-model")>();
  return { ...actual, selectTasks: vi.fn(actual.selectTasks), taskSummary: vi.fn(actual.taskSummary) };
});
const show = HTMLDialogElement.prototype.showModal, close = HTMLDialogElement.prototype.close;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup(); vi.restoreAllMocks(); vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = show; HTMLDialogElement.prototype.close = close;
});

async function fixture(count = 120, oneLane = false) {
  let receive!: (snapshot: BoardSnapshot) => void;
  const tasks = Array.from({ length: count }, (_, i) => ({
    id: "synthetic-card-" + i, title: "任务 " + i, description: "合成需求", project: "合成工程", tool: "codex", model: "",
    sessionId: null, session: null, source: "manual", disposition: "active", previousDisposition: "active",
    revision: 1, manualLane: true, running: false, createdAt: "", updatedAt: "",
    lane: oneLane ? "todo" : (["todo", "incomplete", "review"] as const)[i % 3],
  } satisfies BoardTask));
  const snapshot = { tasks, fetchedAt: "2026-10-28T00:00:00Z", sessions: [], providers: [], processError: false, limitPerProvider: 200 } as BoardSnapshot;
  const client = { connect: vi.fn(async () => {}), board: vi.fn(async () => structuredClone(snapshot)),
    watchBoard: vi.fn((callback: typeof receive) => { receive = callback; return new Promise<void>(() => {}); }),
    executionOptions: vi.fn(async () => ({ enabled: false, adapters: [], targets: [] })),
    taskRuns: vi.fn(async () => ({ runs: [] })), changeTasks: vi.fn(), startRun: vi.fn(),
  };
  connection.create.mockReturnValue(client);
  render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: oneLane ? "任务 11" : "任务 35" });
  await waitFor(() => expect(client.watchBoard).toHaveBeenCalledOnce());
  vi.mocked(taskSummary).mockClear();
  return { client, tasks, emit: (data: BoardSnapshot = structuredClone(snapshot)) => act(() => receive(data)), snapshot };
}

it("keeps 500 tasks searchable while only preloading one screen per lane", async () => {
  const { client } = await fixture(500);
  expect(screen.getAllByRole("article")).toHaveLength(36);
  expect(screen.getByRole("option", { name: /^全部任务/ }).textContent).toContain("500");
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "任务 499" } });
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: "任务 499" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "" } });
  expect(screen.getAllByRole("article")).toHaveLength(36);
  expect(client.startRun).not.toHaveBeenCalled();
});

it("keeps the matrix and selection stable until Chinese search is committed", async () => {
  const { client } = await fixture(500);
  const input = screen.getByRole("textbox", { name: "搜索任务" });
  fireEvent.change(input, { target: { value: "任务 49" } });
  const card = screen.getByRole("article", { name: "任务 49" });
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 49" }));
  expect(screen.getByText("已选 1 项")).toBeTruthy();
  fireEvent.compositionStart(input);
  fireEvent.change(input, { target: { value: "renwu" } });
  expect((input as HTMLInputElement).value).toBe("renwu");
  expect(screen.getByRole("article", { name: "任务 49" })).toBe(card);
  // 49, 149, 249, 349, 449, and 490–499 match the two independent terms.
  expect(screen.getAllByRole("article")).toHaveLength(15);
  expect(screen.getByText("已选 1 项")).toBeTruthy();
  fireEvent.compositionEnd(input, { target: { value: "任务 499" } });
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: "任务 499" })).toBeTruthy();
  expect(screen.getByText("已选 0 项")).toBeTruthy();
  expect(client.changeTasks).not.toHaveBeenCalled();
  expect(client.startRun).not.toHaveBeenCalled();
});

it("does not scan tasks or render cards for intermediate or cancelled Chinese search", async () => {
  const { client } = await fixture(2000);
  const input = screen.getByRole("textbox", { name: "搜索任务" });
  fireEvent.change(input, { target: { value: "任务 1999" } });
  const card = screen.getByRole("article", { name: "任务 1999" });
  vi.mocked(selectTasks).mockClear(); vi.mocked(taskSummary).mockClear();
  fireEvent.compositionStart(input);
  for (let i = 0; i < 30; i++) fireEvent.change(input, { target: { value: "renwu" + i } });
  expect(selectTasks).not.toHaveBeenCalled(); expect(taskSummary).not.toHaveBeenCalled();
  expect(screen.getByRole("article", { name: "任务 1999" })).toBe(card);
  fireEvent.compositionEnd(input, { target: { value: "任务 1999" } });
  expect(selectTasks).not.toHaveBeenCalled();
  fireEvent.compositionStart(input); fireEvent.change(input, { target: { value: "cancelled" } });
  fireEvent.blur(input);
  expect((input as HTMLInputElement).value).toBe("任务 1999");
  fireEvent.compositionEnd(input, { data: "late" });
  expect((input as HTMLInputElement).value).toBe("任务 1999");
  expect(selectTasks).not.toHaveBeenCalled();
  fireEvent.compositionStart(input); fireEvent.change(input, { target: { value: "next" } });
  fireEvent.compositionEnd(input, { target: { value: "任务 1998" } });
  expect(selectTasks).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("article", { name: "任务 1998" })).toBeTruthy();
  expect(client.changeTasks).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
});

it("applies live task updates to the committed filter during composition", async () => {
  const { emit, snapshot } = await fixture();
  const input = screen.getByRole("textbox", { name: "搜索任务" });
  fireEvent.change(input, { target: { value: "任务 11" } });
  fireEvent.compositionStart(input); fireEvent.change(input, { target: { value: "renwu" } });
  const incoming = structuredClone(snapshot);
  incoming.tasks.find(task => task.id === "synthetic-card-11")!.title = "任务 11 更新";
  emit(incoming);
  expect((input as HTMLInputElement).value).toBe("renwu");
  expect(screen.getByRole("article", { name: "任务 11 更新" })).toBeTruthy();
  fireEvent.compositionEnd(input, { target: { value: "任务 11 更新" } });
  expect(screen.getAllByRole("article")).toHaveLength(1);
});

it("reveals a large lane in bounded frames and limits shift selection to rendered cards", async () => {
  await fixture(240, true);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  fireEvent.click(screen.getByRole("button", { name: "显示全部 240 项" }));
  expect(screen.getAllByRole("article")).toHaveLength(12);
  expect(frames.size).toBe(1);
  const step = () => act(() => { const [id, callback] = frames.entries().next().value!; frames.delete(id); callback(0); });
  step();
  expect(screen.getAllByRole("article")).toHaveLength(24);
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 0" }));
  fireEvent.click(screen.getByRole("article", { name: "任务 23" }), { shiftKey: true });
  expect(screen.getByText("已选 24 项")).toBeTruthy();
  while (frames.size) step();
  expect(screen.getAllByRole("article")).toHaveLength(240);
  expect(screen.queryByRole("button", { name: "显示全部 240 项" })).toBeNull();
});

it("loads the next cards as the user scrolls near a lane end without expanding everything", async () => {
  const { client } = await fixture(240, true);
  const first = screen.getByRole("article", { name: "任务 0" });
  const list = first.closest<HTMLElement>(".kb-cards")!;
  Object.defineProperty(list, "clientHeight", { configurable: true, value: 300 });
  Object.defineProperty(list, "scrollHeight", { configurable: true, value: 1000 });
  list.scrollTop = 200; fireEvent.scroll(list);
  expect(screen.getAllByRole("article")).toHaveLength(12);
  list.scrollTop = 450;
  act(() => { fireEvent.scroll(list); fireEvent.scroll(list); });
  expect(screen.getAllByRole("article")).toHaveLength(24);
  expect(screen.getByRole("article", { name: "任务 0" })).toBe(first);
  expect(screen.getByRole("article", { name: "任务 23" })).toBeTruthy();
  expect(screen.queryByRole("article", { name: "任务 24" })).toBeNull();
  expect(screen.getByRole("button", { name: "显示全部 240 项" })).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 0" }));
  fireEvent.click(screen.getByRole("article", { name: "任务 23" }), { shiftKey: true });
  expect(screen.getByText("已选 24 项")).toBeTruthy();
  expect(client.startRun).not.toHaveBeenCalled();
});

it("cancels pending lane rendering when the user changes the filter", async () => {
  await fixture(240, true);
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrame = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(id => { frames.delete(id); });
  fireEvent.click(screen.getByRole("button", { name: "显示全部 240 项" }));
  expect(frames.size).toBe(1);
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "任务 239" } });
  expect(frames.size).toBe(0);
  expect(screen.getAllByRole("article")).toHaveLength(1);
  expect(screen.getByRole("article", { name: "任务 239" })).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索任务" }), { target: { value: "" } });
  expect(screen.getAllByRole("article")).toHaveLength(12);
  expect(screen.getByRole("button", { name: "显示全部 240 项" })).toBeTruthy();
});

it("does not recompute 120 cards for each new-task title or description keystroke", async () => {
  const { client } = await fixture();
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  const form = screen.getByRole("dialog", { name: "编辑任务需求" });
  for (let i = 1; i <= 20; i++) {
    fireEvent.change(within(form).getByRole("textbox", { name: "任务标题" }), { target: { value: "标题".repeat(i) } });
    fireEvent.change(within(form).getByRole("textbox", { name: "详细需求" }), { target: { value: "需求".repeat(i) } });
  }
  expect(taskSummary).not.toHaveBeenCalled();
  expect(screen.getAllByRole("article")).toHaveLength(36);
  expect(client.startRun).not.toHaveBeenCalled();
});

it("does not rescan every lane on each edit of an unrelated task draft", async () => {
  await fixture();
  fireEvent.click(screen.getByRole("button", { name: "新建任务" }));
  const form = screen.getByRole("dialog", { name: "编辑任务需求" });
  const original = Array.prototype.filter;
  let scans = 0;
  const spy = vi.spyOn(Array.prototype, "filter").mockImplementation(function (this: unknown[], predicate, thisArg) {
    if (this.length === 120 && (this[0] as { id?: string } | undefined)?.id?.startsWith("synthetic-card-")) scans++;
    return original.call(this, predicate, thisArg);
  });
  try {
    for (let i = 1; i <= 10; i++) {
      fireEvent.change(within(form).getByRole("textbox", { name: "任务标题" }), { target: { value: "标题".repeat(i) } });
    }
    expect(scans).toBe(0);
    expect(screen.getAllByRole("article")).toHaveLength(36);
  } finally { spy.mockRestore(); }
});

it("keeps cards untouched on identical live snapshots, but updates a same-revision running/approval change", async () => {
  const { snapshot, emit } = await fixture();
  for (let i = 1; i <= 5; i++) emit({ ...structuredClone(snapshot), fetchedAt: "2026-10-28T00:00:0" + i + "Z" });
  expect(taskSummary).not.toHaveBeenCalled();
  const changed = structuredClone(snapshot);
  changed.fetchedAt = "2026-10-28T00:00:06Z";
  changed.tasks[4] = { ...changed.tasks[4], running: true, lane: "running",
    currentRun: { id: "synthetic", status: "running", pendingApprovals: 1 } as BoardTask["currentRun"] };
  emit(changed);
  // Moving one card also reveals the next previously unmounted card in its lane.
  expect(taskSummary).toHaveBeenCalledTimes(2);
  const card = screen.getByRole("article", { name: "任务 4" });
  expect(card.closest(".kb-lane")?.classList.contains("lane-running")).toBe(true);
  expect(within(card).getByRole("button", { name: "处理确认" })).toBeTruthy();
});

it("updates view totals when live tasks change lane and disposition", async () => {
  const { snapshot, emit } = await fixture();
  expect(screen.getByRole("option", { name: /^全部任务/ }).textContent).toContain("120");
  expect(screen.getByRole("option", { name: /^需我处理/ }).textContent).toContain("40");
  const changed = structuredClone(snapshot);
  changed.tasks[5] = { ...changed.tasks[5], lane: "running", running: true };
  changed.tasks[6] = { ...changed.tasks[6], disposition: "archive" };
  emit(changed);
  expect(screen.getByRole("option", { name: /^全部任务/ }).textContent).toContain("119");
  expect(screen.getByRole("option", { name: /^需我处理/ }).textContent).toContain("39");
  expect(screen.getByRole("option", { name: /^已归档/ }).textContent).toContain("1");
  expect(screen.getByRole("article", { name: "任务 5" }).closest(".kb-lane")?.classList.contains("lane-running")).toBe(true);
});

it("applies a large batch result without repeatedly scanning the returned tasks", async () => {
  const { client, tasks } = await fixture();
  let idReads = 0;
  const changed = tasks.map(task => {
    const row = { ...task, revision: 2, disposition: "archive" as const };
    Object.defineProperty(row, "id", { enumerable: true, get: () => { idReads++; return task.id; } });
    return row;
  });
  client.changeTasks.mockResolvedValueOnce({ changed, skipped: [] });
  fireEvent.click(screen.getByLabelText("看板工具"));
  fireEvent.click(screen.getByRole("button", { name: "多选管理" }));
  fireEvent.click(screen.getByRole("button", { name: "全选当前筛选结果" }));
  fireEvent.click(screen.getByRole("button", { name: "归档" }));
  await screen.findByText("已归档 120 项");
  expect(client.changeTasks).toHaveBeenCalledOnce();
  expect(screen.queryByRole("article", { name: "任务 0" })).toBeNull();
  expect(idReads).toBeLessThan(1000);
});

it("opens and closes a conversation without rerendering the matrix beneath it", async () => {
  await fixture();
  const card = screen.getByRole("article", { name: "任务 0" });
  fireEvent.click(card, { detail: 1 });
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("data-kb-open-motion")).toBe("pointer");
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(taskSummary).not.toHaveBeenCalled();
  expect(screen.getByRole("article", { name: "任务 0" })).toBe(card);
});

it("navigates cards and skips empty lanes without opening, selecting or rerendering them", async () => {
  const { client } = await fixture();
  const card = (index: number) => screen.getByRole("article", { name: "任务 " + index });
  card(0).focus();
  fireEvent.keyDown(card(0), { key: "ArrowDown" }); expect(document.activeElement).toBe(card(3));
  fireEvent.keyDown(card(3), { key: "ArrowRight" }); expect(document.activeElement).toBe(card(4));
  fireEvent.keyDown(card(4), { key: "ArrowRight" }); expect(document.activeElement).toBe(card(5));
  fireEvent.keyDown(card(5), { key: "ArrowLeft" }); expect(document.activeElement).toBe(card(4));
  fireEvent.keyDown(card(4), { key: "ArrowUp" }); expect(document.activeElement).toBe(card(1));
  fireEvent.keyDown(card(1), { key: "ArrowUp" }); expect(document.activeElement).toBe(card(1));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(taskSummary).not.toHaveBeenCalled();
  expect(client.startRun).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("loads one next batch when keyboard navigation reaches the last rendered card", async () => {
  const { client } = await fixture(240, true);
  const last = screen.getByRole("article", { name: "任务 11" }); last.focus();
  fireEvent.keyDown(last, { key: "ArrowDown" });
  expect(screen.getAllByRole("article")).toHaveLength(24);
  expect(document.activeElement).toBe(screen.getByRole("article", { name: "任务 12" }));
  expect(taskSummary).toHaveBeenCalledTimes(12);
  expect(client.startRun).not.toHaveBeenCalled();
});

it("does not take navigation keys from card controls, modifiers or composition", async () => {
  await fixture();
  const card = screen.getByRole("article", { name: "任务 0" });
  const button = within(card).getByRole("button", { name: "启动任务" }); button.focus();
  expect(fireEvent.keyDown(button, { key: "ArrowDown" })).toBe(true);
  expect(document.activeElement).toBe(button);
  card.focus();
  for (const modifiers of [{ shiftKey: true }, { ctrlKey: true }, { metaKey: true }, { altKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    expect(fireEvent.keyDown(card, { key: "ArrowDown", ...modifiers })).toBe(true);
    expect(document.activeElement).toBe(card);
  }
});

it("returns keyboard focus to the task just viewed after switching, without rerendering the matrix", async () => {
  const { client } = await fixture();
  const first = screen.getByRole("article", { name: "任务 0" }); first.focus();
  fireEvent.keyDown(first, { key: "Enter" });
  // Wait for the real lazy conversation module; this assertion measures focus/render reuse, not bundler startup.
  fireEvent.click(await screen.findByRole("button", { name: "下一条任务" }, { timeout: 5000 }));
  const currentTitle = screen.getByRole("dialog", { name: "任务对话" }).querySelector("h2")!.textContent!;
  expect(currentTitle).not.toBe("任务 0");
  fireEvent.keyDown(screen.getByRole("dialog", { name: "任务对话" }), { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByRole("article", { name: currentTitle }));
  expect(taskSummary).not.toHaveBeenCalled(); expect(client.startRun).not.toHaveBeenCalled();
});

it("preserves the original card control on ordinary close and falls back to search if the task leaves the view", async () => {
  const { snapshot, emit, client } = await fixture();
  const card = screen.getByRole("article", { name: "任务 0" }), button = within(card).getByRole("button", { name: "启动任务" });
  button.focus(); fireEvent.click(button);
  fireEvent.click(screen.getByRole("button", { name: "关闭对话" }));
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  const archived = structuredClone(snapshot); archived.tasks[0].disposition = "archive"; archived.tasks[0].revision++;
  emit(archived); expect(screen.queryByRole("article", { name: "任务 0" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭对话" }));
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索任务" }));
  expect((screen.getByRole("combobox", { name: "任务范围" }) as HTMLSelectElement).value).toBe("active");
  expect(client.startRun).not.toHaveBeenCalled();
});

it("only redraws changed selections after batch mode is active and uses the latest selection for range clicks", async () => {
  await fixture();
  fireEvent.click(screen.getByLabelText("看板工具"));
  fireEvent.click(screen.getByRole("button", { name: "多选管理" }));
  vi.mocked(taskSummary).mockClear();
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 0" }));
  expect(taskSummary).toHaveBeenCalledTimes(1);
  vi.mocked(taskSummary).mockClear();
  fireEvent.click(screen.getByRole("article", { name: "任务 6" }), { shiftKey: true });
  expect(taskSummary).toHaveBeenCalledTimes(2);
  for (const i of [0, 3, 6]) expect((screen.getByRole("checkbox", { name: "选择任务：任务 " + i }) as HTMLInputElement).checked).toBe(true);
});

it("keeps menus local and uses the updated revision when organizing a refreshed card", async () => {
  const { client, snapshot, emit } = await fixture();
  fireEvent.click(screen.getByRole("button", { name: "更多操作：任务 0" }));
  expect(taskSummary).toHaveBeenCalledTimes(1);
  const next = structuredClone(snapshot); next.tasks[0].revision = 2; emit(next);
  client.changeTasks.mockResolvedValueOnce({ changed: [], skipped: [] });
  fireEvent.click(within(screen.getByRole("article", { name: "任务 0" })).getByRole("button", { name: "归档" }));
  expect(client.changeTasks).toHaveBeenCalledExactlyOnceWith([{ id: "synthetic-card-0", revision: 2 }], "archive");
});

it("moves a selected group without repainting other cards when the drop target changes", async () => {
  const { client } = await fixture();
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 0" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "选择任务：任务 3" }));
  const descriptor = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  let target: Element | null = null;
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => target });
  try {
    const grip = within(screen.getByRole("article", { name: "任务 0" })).getByRole("button", { name: "拖动任务" });
    fireEvent(grip, new MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    expect(screen.getByText("移动 2 项任务")).toBeTruthy();
    vi.mocked(taskSummary).mockClear();
    for (const lane of ["todo", "incomplete", "review"]) {
      target = document.querySelector('[data-kb-drop="' + lane + '"]');
      fireEvent(window, new MouseEvent("pointermove", { clientX: 20, clientY: 20 }));
    }
    expect(taskSummary).not.toHaveBeenCalled();
    target = document.querySelector('[data-kb-drop="archive"]');
    client.changeTasks.mockResolvedValueOnce({ changed: [], skipped: [] });
    await act(async () => fireEvent(window, new MouseEvent("pointerup", { clientX: 20, clientY: 20 })));
    expect(client.changeTasks).toHaveBeenCalledExactlyOnceWith([
      { id: "synthetic-card-0", revision: 1 }, { id: "synthetic-card-3", revision: 1 },
    ], "archive");
  } finally {
    if (descriptor) Object.defineProperty(document, "elementFromPoint", descriptor);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
});
