// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TaskBoard } from "../../modules/workflow-center/src/TaskBoard";
import { connectLocalBoardHost, notifyConversationPanel, conversationPanelVisibility } from "../../modules/workflow-center/src/local-board-host";
import { recentSwitchTasks } from "../../modules/workflow-center/src/task-switcher";

const client = vi.hoisted(() => ({ connect: vi.fn(async () => {}), board: vi.fn(), watchBoard: vi.fn(() => new Promise(() => {})) }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: () => client }));
vi.mock("../../modules/workflow-center/src/TaskConversation", () => ({ TaskConversation: ({ task }: any) => task ? <div role="dialog">detail-{task.id}</div> : null }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); window.history.replaceState({}, "", "/"); });

function setupHost(history = false) {
  window.history.replaceState({}, "", "/?host=newma&parentOrigin=http://127.0.0.1:8789&project=workflow-center-suite&workspace=local-test");
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  const reply = (message: any, value: any, overrides: any = {}) => window.dispatchEvent(new MessageEvent("message", {
    source: parent as unknown as Window, origin: "http://127.0.0.1:8789", data: { ...message, type: message.type.replace(/-request$/, "-result"), ...value }, ...overrides,
  }));
  parent.postMessage.mockImplementation((message: any) => {
    if (message.type === "newma:local-board-capabilities-request") queueMicrotask(() => reply(message, { ok: true, capabilities: ["local.tasks.open", ...(history ? ["local.history.open"] : [])] }));
  });
  return { parent, reply };
}

it.each([true, false])("uses only the host's advertised history navigation capability (%s)", async supported => {
  const { parent, reply } = setupHost(supported), available = vi.fn();
  const connection = connectLocalBoardHost(available)!;
  await waitFor(() => expect(available).toHaveBeenCalledWith(true));
  const location = { runId: "saved-run-123", anchor: "text:answer" };
  const opening = connection.open("task-first-123", location), message = parent.postMessage.mock.calls.at(-1)![0];
  expect(message.input).toEqual({ taskId: "task-first-123", ...(supported ? { history: location } : {}) });
  reply(message, { ok: true, result: { opened: true, taskId: "task-first-123" } });
  await expect(opening).resolves.toBe(supported);
  await expect(connection.open("task-first-123", { runId: "native:thread", anchor: "text:answer" })).rejects.toThrow("无效历史位置");
  expect(parent.postMessage).toHaveBeenCalledTimes(2); connection.close();
});
function board() {
  client.board.mockResolvedValue({ tasks: ["task-first-123", "task-second-123"].map(id => ({ id, title: id, sessionId: null, description: "", tool: "codex", model: "", project: "test", lane: "todo", disposition: "active", previousDisposition: "active", source: "manual", running: false, session: null, createdAt: "", updatedAt: "", revision: 1, manualLane: true })), sessions: [], providers: [] });
}

it("local cards navigate to the right pane, with latest click winning and no popup", async () => {
  const { parent, reply } = setupHost(); board(); render(<TaskBoard />);
  await waitFor(() => expect(parent.postMessage).toHaveBeenCalled());
  await act(async () => {});
  fireEvent.click(screen.getByLabelText("看板工具"));
  expect(screen.queryByRole("button", { name: "分屏工作台" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const first = await screen.findByRole("article", { name: "task-first-123" }), second = screen.getByRole("article", { name: "task-second-123" });
  fireEvent.click(first); fireEvent.click(second);
  const requests = parent.postMessage.mock.calls.map(row => row[0]).filter(row => row.type === "newma:local-task-open-request");
  expect(requests.map(row => row.input)).toEqual([{ taskId: "task-first-123" }, { taskId: "task-second-123" }]);
  expect(recentSwitchTasks(client)).toEqual([]);
  await act(async () => { reply(requests[1], { ok: true, result: { opened: true, taskId: "task-second-123" } }); });
  await act(async () => { reply(requests[0], { ok: true, result: { opened: true, taskId: "task-first-123" } }); });
  expect(second.getAttribute("aria-current")).toBe("true"); expect(first.getAttribute("aria-current")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(recentSwitchTasks(client)).toEqual(["task-second-123"]);
});

it("independent mode keeps the existing lightweight dialog", async () => {
  board(); render(<TaskBoard />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.click(screen.getByLabelText("看板工具"));
  expect(screen.getByRole("button", { name: "分屏工作台" })).toBeTruthy();
  fireEvent.click(await screen.findByRole("article", { name: "task-first-123" }));
  expect(screen.getByRole("dialog").textContent).toBe("detail-task-first-123");
});

it("rejects wrong-origin, wrong-task and wrong-type results without a silent retry", async () => {
  const { parent, reply } = setupHost(), available = vi.fn();
  const connection = connectLocalBoardHost(available)!;
  await waitFor(() => expect(available).toHaveBeenCalledWith(true));
  const opening = connection.open("task-first-123");
  const message = parent.postMessage.mock.calls.at(-1)![0];
  reply(message, { ok: true, result: { opened: true, taskId: "task-first-123" } }, { origin: "http://localhost:9999" });
  reply(message, { type: "newma:local-board-capabilities-result", ok: true });
  reply(message, { ok: true, result: { opened: true, taskId: "task-second-123" } });
  await expect(opening).rejects.toThrow("未打开");
  expect(parent.postMessage).toHaveBeenCalledTimes(2); connection.close();
});

it("panel ready messages contain only the requested task identity, never credentials", () => {
  const { parent } = setupHost();
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  notifyConversationPanel("ready");
  expect(parent.postMessage).toHaveBeenCalledWith({ type: "newma:local-conversation-ready", protocol: "newma:local-conversation:v1", taskId: "task-first-123", requestId: "req-first-123" }, "http://127.0.0.1:8789");
});

it("refuses visibility messages unless they satisfy the same local panel contract as ready", () => {
  const { parent } = setupHost();
  const event = (origin: string, taskId: string, requestId: string) => new MessageEvent("message", { source: parent as unknown as Window, origin, data: {
    type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1", taskId, requestId, visible: true,
  } });
  window.history.replaceState({}, "", "/?panelParentOrigin=http://example.com#task=task-first-123&request=req-first-123");
  expect(conversationPanelVisibility(event("http://example.com", "task-first-123", "req-first-123"))).toBeUndefined();
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=bad%20request");
  expect(conversationPanelVisibility(event("http://127.0.0.1:8789", "task-first-123", "bad request"))).toBeUndefined();
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  expect(conversationPanelVisibility(event("http://127.0.0.1:8789", "task-first-123", "req-first-123"))).toBe(true);
});
