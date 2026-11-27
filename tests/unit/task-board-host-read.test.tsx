// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({ TaskConversation: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState({}, "", "/"); });

function setup(host = "dsh", origin = "dsh-app://app", strict = false) {
  window.history.replaceState({}, "", "/?host=" + host + "&parentOrigin=" + encodeURIComponent(origin));
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  const client = {
    connect: vi.fn(async (_signal?: AbortSignal) => {}),
    board: vi.fn(async () => ({ fetchedAt: "2026-11-18T00:00:00Z", tasks: [{
      id: "host-task", title: "宿主自动读取任务", project: "验收", lane: "todo", tool: "codex", description: "",
      createdAt: "2026-11-18T00:00:00Z", updatedAt: "2026-11-18T00:00:00Z",
      source: "manual", disposition: "active", manualLane: true, revision: 1, session: null, running: false,
    }], sessions: [], providers: [] })),
    watchBoard: vi.fn(() => new Promise<void>(() => {})),
    startRun: vi.fn(), task: vi.fn(), changeTasks: vi.fn(), reply: vi.fn(),
  };
  connection.create.mockReturnValue(client);
  const view = render(strict ? <React.StrictMode><TaskBoard /></React.StrictMode> : <TaskBoard />);
  const send = (type = "appearance", eventOrigin = origin, source: object = parent) => act(() => {
    window.dispatchEvent(new MessageEvent("message", {
      source: source as Window, origin: eventOrigin, data: { protocol: "kanban:host:v1", type, theme: "dark" },
    }));
  });
  const sendDsh = (data: object, eventOrigin = origin, source: object = parent) => act(() => {
    window.dispatchEvent(new MessageEvent("message", { source: source as Window, origin: eventOrigin,
      data: { protocol: "kanban:dsh-sessions:v1", ...data } }));
  });
  return { client, send, sendDsh, parent, view };
}

it.each([["dsh", "dsh-app://app"], ["desk", "http://127.0.0.1:8911"]])(
  "%s reads after its bound host handshake, without a connect click or execution", async (host, origin) => {
    const { client, send } = setup(host, origin, true);
    expect(client.connect).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "连接本机" })).toBeNull();
    send(); send("probe"); send();
    await screen.findByRole("article", { name: "宿主自动读取任务" });
    expect(client.connect).toHaveBeenCalledOnce();
    expect(client.board).toHaveBeenCalledOnce();
    expect(client.startRun).not.toHaveBeenCalled();
    expect(client.reply).not.toHaveBeenCalled();
    expect(client.changeTasks).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "按项目" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "按进度" })).toBeTruthy();
  },
);

it("rejects query-only identity, wrong source/origin and unrelated execution messages", async () => {
  const { client, send } = setup();
  send("appearance", "null");
  send("probe", "dsh-app://other");
  send("appearance", "dsh-app://app", {});
  send("run");
  expect(client.connect).not.toHaveBeenCalled();
  expect(client.board).not.toHaveBeenCalled();
});

it("preserves manual connection for an independent page even with host query parameters", async () => {
  const { client, send } = setup();
  cleanup();
  vi.restoreAllMocks();
  render(<TaskBoard />);
  send();
  expect(client.connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  expect(client.connect).toHaveBeenCalledOnce();
});

it("does not loop after failure and allows an explicit retry", async () => {
  const { client, send } = setup();
  client.connect.mockRejectedValueOnce(new Error("服务暂不可用"));
  send();
  await screen.findByRole("alert");
  send("probe"); send();
  expect(client.connect).toHaveBeenCalledOnce();
  expect(client.board).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  expect(client.connect).toHaveBeenCalledTimes(2);
});

it("cancels a pending handshake read on unmount and ignores late results", async () => {
  const { client, send, view } = setup();
  let finish!: () => void;
  client.connect.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  send();
  await waitFor(() => expect(client.connect).toHaveBeenCalledOnce());
  const signal = client.connect.mock.calls[0]![0]!;
  view.unmount();
  expect(signal.aborted).toBe(true);
  await act(async () => finish());
  expect(client.board).not.toHaveBeenCalled();
});

it("times out a stalled connection without restarting it", async () => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  const { client, send } = setup();
  client.connect.mockImplementation(signal => new Promise<void>((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
  }));
  send();
  const deadline = timer.mock.calls.find(([, delay]) => delay === 15000)![0] as () => void;
  await act(async () => deadline());
  expect(screen.getByRole("alert").textContent).toContain("看板读取超时");
  send("probe");
  expect(client.connect).toHaveBeenCalledOnce();
  expect(client.board).not.toHaveBeenCalled();
});

it.each(["dsh-app://app", "http://127.0.0.1:18990"])("keeps native DSH cards and navigation scoped to %s", async hostOrigin => {
  const { client, send, sendDsh, parent } = setup("dsh", hostOrigin);
  expect(parent.postMessage.mock.calls.some(([message]) => message.type === "subscribe")).toBe(false);
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  const [subscription, origin] = parent.postMessage.mock.calls.find(([message]) => message.type === "subscribe")!;
  expect(origin).toBe(hostOrigin);
  const { channelId } = subscription;
  const updatedAt = Date.now();
  const rows = [
    { id: "running", title: "同名会话", cwd: "/projects/alpha/demo", running: true, updatedAt },
    { id: "history", title: "同名会话", cwd: "/projects/beta/demo", running: false, updatedAt },
    { id: "archived", title: "DSH 归档会话", cwd: "/projects/alpha/demo", archived: true, updatedAt },
  ];
  const snapshot = { type: "snapshot", channelId, rows };
  sendDsh(snapshot, "dsh-app://other");
  sendDsh(snapshot, origin, {});
  sendDsh({ ...snapshot, channelId: "previous-page" });
  expect(screen.queryByRole("article", { name: "同名会话" })).toBeNull();
  sendDsh(snapshot);
  const cards = screen.getAllByRole("article", { name: "同名会话" });
  expect(cards).toHaveLength(2);
  expect(cards.map(card => card.closest(".kb-project")?.querySelector("small")?.textContent)).toEqual(["/projects/alpha/demo", "/projects/beta/demo"]);
  expect(cards[0]!.closest(".kb-lane")?.classList.contains("lane-running")).toBe(true);
  expect(cards[1]!.closest(".kb-lane")?.classList.contains("lane-incomplete")).toBe(true);
  expect(within(cards[1]!).getByText("状态待核验")).toBeTruthy();
  expect(screen.queryByRole("article", { name: "DSH 归档会话" })).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: "按进度" }));
  expect(document.querySelectorAll(".kb-lane")).toHaveLength(5);
  const sourceFilter = screen.getByRole("combobox", { name: "筛选Agent" });
  expect(within(sourceFilter).getByRole("option", { name: "本机 DSH · 2" })).toBeTruthy();
  fireEvent.change(sourceFilter, { target: { value: "dsh" } });
  expect(screen.queryByRole("article", { name: "宿主自动读取任务" })).toBeNull();
  const range = screen.getByRole("combobox", { name: "任务范围" });
  fireEvent.change(range, { target: { value: "attention" } });
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  sendDsh({ ...snapshot, rows: [{ ...rows[0], waitingFor: "approval" }, rows[1], rows[2]] });
  const waiting = screen.getByRole("article", { name: "同名会话" });
  expect(waiting.closest(".kb-lane")?.classList.contains("lane-review")).toBe(true);
  expect(within(waiting).getByText("等你审批 · 请在 DSH 处理")).toBeTruthy();
  sendDsh(snapshot);
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  fireEvent.change(range, { target: { value: "archive" } });
  expect(screen.getByRole("article", { name: "DSH 归档会话" })).toBeTruthy();
  fireEvent.change(range, { target: { value: "active" } });
  fireEvent.change(screen.getByRole("combobox", { name: "筛选项目" }), { target: { value: "/projects/beta/demo" } });

  const card = screen.getByRole("article", { name: "同名会话" });
  expect(within(card).queryByRole("checkbox")).toBeNull();
  expect(within(card).getAllByRole("button").map(button => button.textContent)).toEqual(["在 DSH 打开"]);
  fireEvent.click(screen.getByRole("button", { name: "多选管理" }));
  fireEvent.keyDown(card, { key: " " });
  fireEvent.click(screen.getByRole("button", { name: "全选当前筛选结果" }));
  expect(screen.getByText("已选 0 项")).toBeTruthy();
  fireEvent.pointerDown(card, { button: 0 });
  fireEvent.click(card);
  expect(parent.postMessage.mock.calls.some(([message]) => message.type === "open-request")).toBe(false);

  fireEvent.keyDown(card, { key: "Enter" });
  const [open, targetOrigin] = parent.postMessage.mock.calls.find(([message]) => message.type === "open-request")!;
  expect(open).toMatchObject({ channelId, nativeId: "history" });
  expect(targetOrigin).toBe(origin);
  const result = { type: "open-result", channelId, requestId: open.requestId, status: "unavailable" };
  sendDsh({ ...result, requestId: "another-request" });
  expect(screen.queryByText(/DSH 无法打开/)).toBeNull();
  sendDsh(result);
  expect(await screen.findByText(/DSH 无法打开/)).toBeTruthy();
  fireEvent.click(within(card).getByRole("button", { name: "在 DSH 打开" }));
  const [retry] = parent.postMessage.mock.calls.at(-1)!;
  expect(retry).toMatchObject({ type: "open-request", nativeId: "history" });
  expect(retry.requestId).not.toBe(open.requestId);
  sendDsh({ ...result, requestId: retry.requestId, status: "accepted" });

  fireEvent.click(within(card).getByRole("button", { name: "在 DSH 打开" }));
  const [pendingOpen] = parent.postMessage.mock.calls.at(-1)!;
  sendDsh({ ...snapshot, rows: null });
  expect(screen.queryByRole("article", { name: "同名会话" })).toBeNull();
  expect(await screen.findByText(/DSH 会话列表正在更新/)).toBeTruthy();
  sendDsh({ ...snapshot, rows: [{ id: "replacement", title: "新连接会话", cwd: "/projects/beta/demo", updatedAt }] });
  const replacement = screen.getByRole("article", { name: "新连接会话" });
  sendDsh({ ...result, requestId: pendingOpen.requestId, status: "busy" });
  expect(screen.queryByText(/DSH 正在打开另一条会话/)).toBeNull();
  expect(screen.queryByRole("article", { name: "同名会话" })).toBeNull();
  fireEvent.click(within(replacement).getByRole("button", { name: "在 DSH 打开" }));
  const [replacementOpen] = parent.postMessage.mock.calls.at(-1)!;
  expect(replacementOpen).toMatchObject({ channelId, type: "open-request", nativeId: "replacement" });
  sendDsh({ ...result, requestId: replacementOpen.requestId, status: "accepted" });
  expect(client.task).not.toHaveBeenCalled();
  expect(client.changeTasks).not.toHaveBeenCalled();
  expect(client.startRun).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not subscribe to the DSH catalog from Desk", async () => {
  const { send, parent } = setup("desk", "http://127.0.0.1:8911");
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  expect(parent.postMessage.mock.calls.some(([message]) => message.protocol === "kanban:dsh-sessions:v1")).toBe(false);
});
