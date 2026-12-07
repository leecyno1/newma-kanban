// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: connection.create }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({ TaskConversation: () => null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.localStorage?.removeItem("newma.kanban.group.v1"); window.history.replaceState({}, "", "/"); });

function setup(host = "dsh", origin = "dsh-app://app", strict = false, databaseId?: string) {
  window.history.replaceState({}, "", "/?host=" + host + "&parentOrigin=" + encodeURIComponent(origin));
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  const client = {
    draftScope: () => databaseId,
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

it("keeps original DSH cards available from the unassessed list without offering priority writes", async () => {
  const { send, sendDsh, parent } = setup();
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  const [subscription] = parent.postMessage.mock.calls.find(([message]) => message.type === "subscribe")!;
  sendDsh({ type: "snapshot", channelId: subscription.channelId, rows: [
    { id: "native-priority", title: "DSH 原生会话", running: true, updatedAt: Date.now() },
  ] });
  fireEvent.click(screen.getByRole("tab", { name: "四象限" }));
  expect(screen.getByRole("button", { name: "未评估 2 · 只读 1" }).getAttribute("aria-expanded")).toBe("true");
  const card = within(screen.getByRole("region", { name: "未评估" })).getByRole("article", { name: "DSH 原生会话" });
  expect(within(card).getByText("进行中 · 评估暂不可用")).toBeTruthy();
  expect(within(card).queryByRole("button", { name: /^更多操作/ })).toBeNull();
  fireEvent.click(card);
  expect(parent.postMessage.mock.calls.some(([message]) =>
    message.type === "open-request" && message.nativeId === "native-priority")).toBe(true);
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
  const attention = screen.getByRole("button", { name: /需我处理/ });
  expect(attention.textContent).toMatch(/0$/);
  fireEvent.click(attention);
  expect(attention.getAttribute("aria-pressed")).toBe("true");
  expect((range as HTMLSelectElement).value).toBe("attention");
  expect((sourceFilter as HTMLSelectElement).value).toBe("dsh");
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  sendDsh({ ...snapshot, rows: [{ ...rows[0], waitingFor: "approval" }, rows[1], rows[2]] });
  const waiting = screen.getByRole("article", { name: "同名会话" });
  expect(waiting.closest(".kb-lane")?.classList.contains("lane-review")).toBe(true);
  expect(within(waiting).getByText("等你审批 · 请在 DSH 处理")).toBeTruthy();
  expect(attention.textContent).toMatch(/1$/);
  sendDsh(snapshot);
  expect(screen.queryAllByRole("article")).toHaveLength(0);
  fireEvent.click(attention);
  expect((range as HTMLSelectElement).value).toBe("active");
  fireEvent.change(range, { target: { value: "archive" } });
  expect(attention.getAttribute("aria-pressed")).toBe("false");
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

it("searches older DSH rows with the board filters and discards obsolete pages", async () => {
  const { send, sendDsh, parent } = setup();
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  const message = (type: string) => parent.postMessage.mock.calls.findLast(([data]) => data.type === type)?.[0];
  const subscription = message("subscribe");
  expect(subscription.history).toBe(true);
  const scope = "one";
  const dispatch = (data: object) => sendDsh({ channelId: subscription.channelId, ...data });
  const current = { id: "recent", title: "较近会话", cwd: "/synthetic/other" };
  const old = { id: "older", title: "历史交付报告", cwd: "/synthetic/alpha/demo" };
  const older = { id: "oldest", title: "更早的历史交付报告", cwd: "/synthetic/alpha/demo" };
  const snapshot = { type: "snapshot", rows: [current], hasMore: true, historyScope: scope };
  const reply = (requestId: string, rows: object[], nextCursor?: string, pageScope = scope) =>
    dispatch({ type: "history-page", scope: pageScope, requestId, rows, nextCursor });
  dispatch(snapshot);
  const initial = message("history-request");
  const attention = screen.getByRole("button", { name: /需我处理/ });
  expect(attention.textContent).toContain("已载入 0");
  dispatch({ type: "history-page", scope, requestId: initial.requestId, rows: [current], nextCursor: "500", attentionCount: 1 });
  expect(attention.textContent).toBe("需我处理 1");
  dispatch({ type: "history-attention", scope: "stale", queryId: initial.queryId, attentionCount: 9 });
  expect(attention.textContent).toBe("需我处理 1");
  dispatch({ type: "history-attention", scope, queryId: initial.queryId, attentionCount: 0 });
  expect(attention.textContent).toBe("需我处理 0");
  const search = screen.getByRole("textbox", { name: "搜索任务" });
  fireEvent.change(search, { target: { value: "交付报告" } });
  const filtered = message("history-request");
  expect(filtered.filter).toMatchObject({ query: "交付报告", project: "", view: "active" });
  expect(screen.getByText("正在读取 DSH 历史会话…")).toBeTruthy();
  reply(initial.requestId, [{ ...old, title: "过时的交付报告" }]);
  reply(filtered.requestId, [old], undefined, "another-scope");
  expect(screen.queryByRole("article", { name: /交付报告/ })).toBeNull();
  reply(filtered.requestId, [old], "500");
  expect(screen.getByRole("article", { name: old.title })).toBeTruthy();
  const project = screen.getByRole("combobox", { name: "筛选项目" });
  fireEvent.change(project, { target: { value: old.cwd } });
  const selected = message("history-request");
  expect(selected.filter).toMatchObject({ query: "交付报告", project: old.cwd, view: "active" });
  reply(selected.requestId, [old], "500");
  fireEvent.click(screen.getByRole("button", { name: "加载更早的 DSH 会话" }));
  const more = message("history-request");
  expect(more).toMatchObject({ queryId: selected.requestId, cursor: "500", scope });
  reply(more.requestId, [old, older]);
  expect(screen.getAllByRole("article", { name: old.title })).toHaveLength(1);
  const card = screen.getByRole("article", { name: older.title });
  fireEvent.click(within(card).getByRole("button", { name: "在 DSH 打开" }));
  const open = message("open-request");
  expect(open).toMatchObject({ nativeId: older.id, scope, queryId: selected.requestId });
  dispatch({ type: "open-result", requestId: open.requestId, status: "accepted" });
  dispatch(snapshot);
  expect(screen.getAllByRole("article", { name: older.title })).toHaveLength(1);
  expect(message("history-request")).toEqual(more);

  dispatch({ type: "history-invalidated", scope, queryId: selected.requestId });
  const revalidated = message("history-request");
  expect(revalidated.requestId).not.toBe(selected.requestId);
  expect(screen.queryByRole("article", { name: older.title })).toBeNull();
  dispatch({ type: "snapshot", rows: null });
  reply(revalidated.requestId, [old]);
  expect(screen.queryByRole("article", { name: old.title })).toBeNull();
  expect(screen.queryByText("正在读取 DSH 历史会话…")).toBeNull();
  dispatch({ ...snapshot, historyScope: undefined });
  expect(screen.getByText(/只提供最近更新的 500 条/)).toBeTruthy();
  dispatch({ ...snapshot, attentionAvailable: false });
  expect(attention.textContent).toContain("DSH 待核验");
  dispatch({ ...snapshot, historyScope: undefined });
  expect(screen.queryByRole("button", { name: "加载更早的 DSH 会话" })).toBeNull();
});

it("restores project and source only after the matching database and DSH workspace are ready", async () => {
  const stored = new Map<string, string>();
  vi.spyOn(window, "sessionStorage", "get").mockReturnValue({
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
    removeItem: (key: string) => stored.delete(key),
  } as Storage);
  async function visit(databaseId: string) {
    const { parent, send, sendDsh } = setup("dsh", "dsh-app://app", false, databaseId);
    send();
    await screen.findByRole("article", { name: "宿主自动读取任务" });
    const { channelId } = parent.postMessage.mock.calls.find(([m]) => m.type === "subscribe")![0];
    return (workspace?: string) => sendDsh({ channelId, type: "snapshot", historyScope: "0", filterScope: workspace,
      rows: workspace ? [{ id: "native", title: "原生", cwd: "/test/project" }] : null });
  }
  const selection = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
  const publish = await visit("task-db-A");
  publish("workspace-A");
  fireEvent.change(selection("筛选项目"), { target: { value: "/test/project" } });
  fireEvent.change(selection("筛选Agent"), { target: { value: "dsh" } });
  publish();
  expect(selection("筛选项目").value).toBe("");
  expect(selection("筛选Agent").value).toBe("");
  publish("workspace-B");
  expect(selection("筛选项目").value).toBe("");
  cleanup();
  const reopened = await visit("task-db-A");
  expect(selection("筛选Agent").value).toBe("");
  reopened("workspace-A");
  expect(selection("筛选项目").value).toBe("/test/project");
  expect(selection("筛选Agent").value).toBe("dsh");
  cleanup();
  (await visit("task-db-B"))("workspace-A");
  expect(selection("筛选项目").value).toBe("");
  expect(selection("筛选Agent").value).toBe("");
  cleanup();
  (await visit("task-db-A"))("workspace-A");
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  expect(stored.size).toBe(0);
});

it("keeps an explicit DSH project choice made before the first local catalog arrives", async () => {
  const { client, parent, send, sendDsh } = setup("dsh", "dsh-app://app", false, "pending-db");
  let finish!: () => void;
  client.connect.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  send();
  const { channelId } = parent.postMessage.mock.calls.find(([message]) => message.type === "subscribe")![0];
  sendDsh({ channelId, type: "snapshot", historyScope: "0", filterScope: "pending-host",
    rows: [{ id: "native", title: "原生", cwd: "/test/pending" }] });
  const project = screen.getByRole("combobox", { name: "筛选项目" }) as HTMLSelectElement;
  fireEvent.change(project, { target: { value: "/test/pending" } });
  await act(async () => finish());
  await waitFor(() => expect(client.board).toHaveBeenCalledOnce());
  expect(project.value).toBe("/test/pending");
  expect(screen.getByRole("article", { name: "原生" })).toBeTruthy();
});

it("opens a matching DSH card from the switcher and withdraws disconnected options", async () => {
  const { client, send, sendDsh, parent } = setup();
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  const message = (type: string) => parent.postMessage.mock.calls.findLast(([data]) => data.type === type)?.[0];
  const { channelId } = message("subscribe");
  const publish = (rows: object[] | null) => sendDsh({ type: "snapshot", channelId, rows, hasMore: false });
  const ids = ["session-1111-abcdef123456", "session-2222-123456789abc", "session-3333-123456789abc"];
  publish(ids.map(id => ({ id, title: "同名", cwd: "/tmp/demo" })));
  const cards = screen.getAllByRole("article", { name: "同名" });
  const labels = cards.map(card => document.getElementById(card.getAttribute("aria-describedby") || "")?.textContent);
  expect(new Set(labels).size).toBe(3);
  expect(labels).toContain("abcdef123456");
  const target = screen.getByRole("article", { name: "同名", description: "dsh:" + ids[1] });
  expect(within(target).getByText("dsh:" + ids[1])).toBeTruthy();
  fireEvent.click(within(target).getByRole("button", { name: "在 DSH 打开" }));
  const cardOpen = message("open-request");
  expect(cardOpen.nativeId).toBe(ids[1]);
  sendDsh({ channelId, type: "open-result", requestId: cardOpen.requestId, status: "accepted" });
  const show = () => fireEvent.keyDown(window, { key: "k", metaKey: true });
  show();
  fireEvent.change(screen.getByRole("combobox", { name: "搜索并切换任务" }), { target: { value: "同名" } });
  fireEvent.click(screen.getByRole("option", { name: new RegExp(ids[2]!) }));
  const open = message("open-request");
  expect(open.nativeId).toBe(ids[2]);
  sendDsh({ channelId, type: "open-result", requestId: open.requestId, status: "accepted" });
  show();
  publish(null);
  expect(screen.queryByRole("option", { name: /同名/ })).toBeNull();
  expect(client.startRun).not.toHaveBeenCalled();
  expect(client.task).not.toHaveBeenCalled();
});

it("lets the user retry a timed-out DSH history page without appending a late response", async () => {
  const { send, sendDsh, parent } = setup();
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  const request = (type: string) => parent.postMessage.mock.calls.findLast(([message]) => message.type === type)?.[0];
  const { channelId } = request("subscribe");
  const scope = "hist";
  const dispatch = (data: object) => sendDsh({ channelId, scope, ...data });
  vi.useFakeTimers();
  try {
    dispatch({ type: "snapshot", rows: [], historyScope: scope, hasMore: true });
    const initial = request("history-request");
    dispatch({ type: "history-page", requestId: initial.requestId, rows: [{ id: "first-page" }], nextCursor: "500" });
    fireEvent.click(screen.getByRole("button", { name: "加载更早的 DSH 会话" }));
    const older = request("history-request");
    act(() => vi.advanceTimersByTime(8000));
    const retry = screen.getByRole("button", { name: "重试读取历史" });
    expect(screen.getByRole("article", { name: "first-page" })).toBeTruthy();
    fireEvent.click(retry);
    const repeated = request("history-request");
    expect(repeated).toMatchObject({ cursor: older.cursor, queryId: older.queryId });
    expect(repeated.requestId).not.toBe(older.requestId);
    dispatch({ type: "history-page", requestId: older.requestId, rows: [{ id: "late" }] });
    expect(screen.queryByRole("article", { name: "late" })).toBeNull();
    dispatch({ type: "history-page", requestId: repeated.requestId, rows: [{ id: "retried" }] });
    expect(screen.getByRole("article", { name: "retried" })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("does not subscribe to the DSH catalog from Desk", async () => {
  const { send, parent } = setup("desk", "http://127.0.0.1:8911");
  send();
  await screen.findByRole("article", { name: "宿主自动读取任务" });
  expect(parent.postMessage.mock.calls.some(([message]) => message.protocol === "kanban:dsh-sessions:v1")).toBe(false);
});
