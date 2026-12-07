// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { composerStorage } from "../../modules/workflow-center/src/composer-storage";
import { TaskConversation } from "../../modules/workflow-center/src/TaskConversation";
import { LocalConversationPage } from "../../modules/workflow-center/src/LocalConversationPage";
import { SourceLiveStatus } from "../../modules/workflow-center/src/SourceLiveStatus";
import { SourceLiveApprovalCard } from "../../modules/workflow-center/src/SourceLiveApprovalCard";
import { SourceLiveToolSteps } from "../../modules/workflow-center/src/SourceLiveToolSteps";
import { loadConversationSurface } from "../../modules/workflow-center/src/conversation-surface-loader";
import type { BoardTask, LocalMessages, ReplyReceipt, createLocalSessionClient } from "../../modules/workflow-center/src/local-session-client";

const connection = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", async importOriginal => ({
  ...await importOriginal<typeof import("../../modules/workflow-center/src/local-session-client")>(),
  createLocalSessionClient: connection.create,
}));
const originalShowModal = HTMLDialogElement.prototype.showModal;
const originalClose = HTMLDialogElement.prototype.close;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else Reflect.deleteProperty(navigator, "clipboard");
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  HTMLDialogElement.prototype.showModal = originalShowModal;
  HTMLDialogElement.prototype.close = originalClose;
  window.history.replaceState({}, "", "/");
});

function selectModel(input: HTMLElement, value: string) {
  fireEvent.focus(input); fireEvent.change(input, { target: { value } }); fireEvent.keyDown(input, { key: "Enter" });
}

function task(id: string): BoardTask {
  return { id, title: id, sessionId: `codex:${id}`, description: "", project: "test", tool: "codex", model: "native", lane: "incomplete",
    disposition: "active", previousDisposition: "active", source: "session", createdAt: "", updatedAt: "", revision: 1, manualLane: false, running: false,
    session: { id: `codex:${id}`, tool: "codex", replySupported: true, status: "idle" } as BoardTask["session"] };
}
function details(id: string): LocalMessages {
  return { session: { ...task(id.replace("codex:", "")).session!, id }, messages: [{ role: "assistant", text: `history-${id}` }], historyNote: "synthetic" };
}
function clientFixture() {
  const scope = crypto.randomUUID();
  return { draftScope: () => scope, connect: vi.fn().mockResolvedValue(undefined), task: vi.fn(async id => task(id)),
    sourceProjectFiles: vi.fn(async () => ({ files: ["src/main.ts"], hasMore: false, targetId: "original", targetLabel: "原工程" })),
    projectReference: vi.fn(async () => ({ targetId: "original", targetLabel: "原工程", path: "src/main.ts", line: 2, column: 1,
      text: "first\nsecond", size: 12, modified: "1", editable: false, newline: "lf", bom: false, note: "" })),
    branchOptions: vi.fn().mockResolvedValue({ supported: false, revision: 1, reason: "合成未配置" }),
    messages: vi.fn(async id => details(id)), models: vi.fn().mockResolvedValue({ supported: true, models: [{ id: "model-small", label: "model-small" }], note: "Native model choices" }),
    changeTasks: vi.fn(), receipt: vi.fn(), replyRequest: vi.fn(), reply: vi.fn(), cancelReply: vi.fn() };
}

it("moves between matches in a long original conversation without rebuilding every message element", async () => {
  const client = clientFixture(), row = task("long-search-performance");
  const messages = Array.from({ length: 320 }, (_, index) => ({ id: `long-${index}`, role: "user" as const,
    text: index === 0 || index === 160 ? `needle ${index}` : `message ${index}` }));
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages, sourceId: "synthetic-long" });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  await screen.findByText("needle 0", {}, { timeout: 5000 });
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle" } });
  await screen.findByText("1 / 2 条消息");
  const firstMessage = screen.getByText("needle 0").closest("article");
  expect(firstMessage?.classList.contains("kb-search-current")).toBe(true);
  const map = Array.prototype.map;
  let fullMaps = 0;
  const spy = vi.spyOn(Array.prototype, "map").mockImplementation(function(this: unknown[], callback, thisArg) {
    if (this.length === messages.length && this[0] === messages[0]) fullMaps++;
    return map.call(this, callback, thisArg);
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(await screen.findByText("2 / 2 条消息")).toBeTruthy();
    expect(document.querySelector(".kb-search-current")?.textContent).toContain("needle 160");
    expect(screen.getByText("needle 0").closest("article")).toBe(firstMessage);
    expect(firstMessage?.classList.contains("kb-search-current")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    expect(await screen.findByText("1 / 2 条消息")).toBeTruthy();
    expect(firstMessage?.classList.contains("kb-search-current")).toBe(true);
    expect(fullMaps).toBe(0);
  } finally { spy.mockRestore(); }
});
const props = (client: ReturnType<typeof clientFixture>) => ({
  client: client as unknown as ReturnType<typeof createLocalSessionClient>, close: vi.fn(), changed: vi.fn(async () => {}), organize: vi.fn(async () => {}), notice: "", writing: false,
});

it("locks completion in task details until the native wait has cleared", async () => {
  const client = clientFixture(), row = task("source-completion"), p = props(client);
  const waiting: BoardTask = { ...row, lane: "review",
    session: { ...row.session!, status: "attention", waitingFor: ["input"], lastTurnStatus: "inProgress", lastTurnId: "turn" } };
  const view = render(<TaskConversation {...p} task={waiting} presentation="panel" />);
  const button = await screen.findByRole<HTMLButtonElement>("button", { name: "确认完成" });
  expect(button.disabled).toBe(true);
  expect(button.title).toContain("等你审批或回答");
  fireEvent.click(button);
  expect(p.organize).not.toHaveBeenCalled();
  const finished: BoardTask = { ...waiting, revision: 2,
    session: { ...waiting.session!, status: "idle", waitingFor: [], lastTurnStatus: "completed" } };
  view.rerender(<TaskConversation {...p} task={finished} presentation="panel" />);
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(p.organize).toHaveBeenCalledWith([finished], "done");
});

it.each(["dialog", "panel"] as const)("opens slash actions for an original session in %s without sending or changing its model", async presentation => {
  const client = clientFixture(), row = task("source-slash-" + presentation), p = props(client);
  render(<TaskConversation {...p} task={row} presentation={presentation} />);
  await screen.findByText(`history-${row.sessionId}`);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  await screen.findByRole("combobox", { name: "本次回复模型" });
  fireEvent.keyDown(input, { key: "/" });
  const query = await screen.findByRole("combobox", { name: "查找对话操作" });
  fireEvent.change(query, { target: { value: "/model" } });
  expect(input.value).toBe("/model");
  fireEvent.keyDown(query, { key: "Enter" });
  expect(input.value).toBe("");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("本次回复模型");
  expect(client.reply).not.toHaveBeenCalled(); expect(p.close).not.toHaveBeenCalled();
});

it("preserves slash text on task switch and starts the next original session with a fresh command menu", async () => {
  const client = clientFixture(), row = task("source-slash-switch"), p = props(client);
  const view = render(<TaskConversation {...p} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "/" });
  let query = await screen.findByRole("combobox", { name: "查找对话操作" });
  fireEvent.change(query, { target: { value: "/tmp/旧任务" } });
  const next = task("source-slash-next");
  view.rerender(<TaskConversation {...p} task={next} presentation="panel" />);
  await screen.findByText(`history-${next.sessionId}`);
  expect(screen.queryByRole("combobox", { name: "查找对话操作" })).toBeNull();
  const nextInput = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  expect(nextInput.value).toBe("");
  fireEvent.keyDown(nextInput, { key: "/" });
  query = await screen.findByRole("combobox", { name: "查找对话操作" });
  expect((query as HTMLInputElement).value).toBe("/");
  fireEvent.keyDown(query, { key: "Escape" });
  expect(nextInput.value).toBe("/");
  view.rerender(<TaskConversation {...p} task={row} presentation="panel" />);
  expect((await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("/tmp/旧任务");
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("folds source settings without replacing drafts, model controls or branch state in %s", async presentation => {
  const client = clientFixture(), row = task("compact-source-" + presentation), handlers = props(client);
  client.branchOptions.mockResolvedValue({ supported: true, revision: 1, targetId: "synthetic", targetLabel: "synthetic" } as any);
  render(<TaskConversation {...handlers} task={row} presentation={presentation} openTask={vi.fn()} />);
  await screen.findByText(`history-${row.sessionId}`);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  const model = screen.getByRole("combobox", { name: "本次回复模型" });
  const settings = screen.getByRole("button", { name: "会话设置" });
  expect(settings.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("combobox", { name: "发送快捷键" })).toBeNull();
  expect(client.branchOptions).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "设置切换不丢草稿" } });
  fireEvent.click(settings);
  expect(client.branchOptions).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("在看板中分支续聊"));
  const confirm = await screen.findByRole("checkbox", { name: /确认只建立分支任务/ });
  fireEvent.click(confirm);
  fireEvent.click(settings);
  expect(screen.queryByRole("checkbox", { name: /确认只建立分支任务/ })).toBeNull();
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  expect(screen.getByRole("combobox", { name: "本次回复模型" })).toBe(model);
  expect(input.value).toBe("设置切换不丢草稿");
  fireEvent.click(settings);
  expect(screen.getByRole("checkbox", { name: /确认只建立分支任务/ })).toBe(confirm);
  expect((confirm as HTMLInputElement).checked).toBe(true);
  expect(client.branchOptions).toHaveBeenCalledOnce();
  const shortcut = screen.getByRole("combobox", { name: "发送快捷键" });
  shortcut.focus(); fireEvent.keyDown(shortcut, { key: "Escape" });
  expect(settings.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(settings);
  expect(handlers.close).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
  fireEvent.click(settings);
  input.focus(); fireEvent.keyDown(input, { key: "Escape" });
  expect(settings.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(settings);
  expect(handlers.close).not.toHaveBeenCalled();
});

it("handles a browser dialog cancel inside source settings before closing the conversation", async () => {
  const client = clientFixture(), row = task("compact-cancel"), handlers = props(client);
  render(<TaskConversation {...handlers} task={row} presentation="dialog" />);
  await screen.findByText(`history-${row.sessionId}`);
  const settings = screen.getByRole("button", { name: "会话设置" });
  fireEvent.click(settings);
  screen.getByRole("combobox", { name: "发送快捷键" }).focus();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  expect(settings.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(settings);
  expect(handlers.close).not.toHaveBeenCalled();
});

it("copies the original session resume command only on explicit request", async () => {
  const client = clientFixture(), row = task("resume-copy");
  row.tool = "opencode"; row.sessionId = "opencode:ses_synthetic";
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false, resumeCommand: "opencode --session ses_synthetic" };
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "会话设置" }));
  fireEvent.click(screen.getByText("原会话入口与连接说明"));
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "复制原生续聊命令" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledExactlyOnceWith("opencode --session ses_synthetic"));
  expect(client.reply).not.toHaveBeenCalled();
});

it("starts an explicitly connected idle Codex thread only on send and explains original permissions", async () => {
  const client = clientFixture(), row = task("live-idle");
  row.session = { ...row.session!, replyMode: "live-start" } as BoardTask["session"];
  client.reply.mockResolvedValue({ id: "live-job", sessionId: row.sessionId, status: "delivered", answer: "", error: "" });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  expect(await screen.findByText(/继承原窗口.*权限.*审批.*原窗口/)).toBeTruthy();
  expect(screen.getByText(/模型选择.*原线程.*后续轮次/)).toBeTruthy();
  const picker = await screen.findByRole("combobox", { name: "本次回复模型" });
  await waitFor(() => expect(client.models).toHaveBeenCalled());
  selectModel(picker, "model-small");
  expect(client.reply).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "新的合成需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await waitFor(() => expect(client.reply).toHaveBeenCalledOnce());
  expect(client.reply.mock.calls[0]![3]).toEqual({ mode: "live-start", expectedTurnId: undefined, model: "model-small" });
});

it("does not carry a previously selected resume model into a newly connected Codex thread", async () => {
  const client = clientFixture(), row = task("live-model-scope"), handlers = props(client);
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const picker = await screen.findByRole("combobox", { name: "本次回复模型" });
  await waitFor(() => expect(client.models).toHaveBeenCalled());
  selectModel(picker, "model-small");
  expect((picker as HTMLInputElement).value).toBe("model-small");
  fireEvent.focus(picker);
  fireEvent.change(picker, { target: { value: "unconfirmed-search" } });
  row.session = { ...row.session!, replyMode: "live-start" };
  rendered.rerender(<TaskConversation {...handlers} task={{ ...row }} presentation="panel" />);
  expect((screen.getByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("");
  expect(screen.getByRole("combobox", { name: "本次回复模型" }).getAttribute("aria-expanded")).toBe("false");
  expect(client.reply).not.toHaveBeenCalled();
});

it("identifies cached fallback models when the connected Codex model catalog is unavailable", async () => {
  const client = clientFixture(), row = task("live-model-fallback");
  row.session = { ...row.session!, replyMode: "live-start" };
  client.models.mockResolvedValue({ supported: true, models: [{ id: "cached", label: "Cached" }],
    note: "原端模型目录暂不可读；显示本机缓存，实际可用性由原端确认。" });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  expect(await screen.findByText(/原端模型目录暂不可读.*本机缓存/)).toBeTruthy();
  expect(client.reply).not.toHaveBeenCalled();
});

it("reuses unchanged message normalization while refining a conversation search", async () => {
  const client = clientFixture(), row = task("search-normalization");
  const text = "CACHE_PROBE_" + "A".repeat(20000) + " Needle";
  client.messages.mockResolvedValue({ session: row.session!, messages: [{ id: "one", role: "user", text }], historyNote: "synthetic" });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  await waitFor(() => expect(client.messages).toHaveBeenCalled());
  await screen.findByText(text);
  const original = String.prototype.toLocaleLowerCase;
  let conversions = 0;
  vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, ...args: Parameters<typeof original>) {
    if (String(this).startsWith("CACHE_PROBE_")) conversions++;
    return original.apply(this, args);
  });
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  const search = screen.getByRole("textbox", { name: "搜索当前对话" });
  fireEvent.change(search, { target: { value: "need" } });
  expect(screen.getByText("1 / 1 条消息")).toBeTruthy();
  expect(conversions).toBe(1);
  fireEvent.change(search, { target: { value: "needle" } });
  expect(screen.getByText("1 / 1 条消息")).toBeTruthy();
  expect(conversions).toBe(1);
  fireEvent.click(screen.getByRole("button", { name: "关闭搜索" }));
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle" } });
  expect(conversions).toBe(2);
});

it("does not renormalize an unchanged live tail while a source history gap is being filled", async () => {
  const client = clientFixture(), row = task("gapped-search-cache");
  let receive!: (messages: LocalMessages) => void;
  Object.assign(client, { watchMessages: vi.fn((_sid, callback) => { receive = callback; return new Promise(() => {}); }) });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  const page = (ids: number[], cursor: string | null): LocalMessages => ({ ...details(row.sessionId!), sourceId: "gapped-source", nextCursor: cursor,
    messages: ids.map(id => ({ id: String(id), order: [id, 0], role: "user", text: `GAP_CACHE_${id} needle` })) });
  act(() => receive(page([1], null)));
  act(() => receive(page([20, 21], "head")));
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle" } });
  expect(screen.getByText("1 / 3 条消息")).toBeTruthy();
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留本地草稿" } });
  const original = String.prototype.toLocaleLowerCase;
  let conversions = 0;
  vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string, ...args: Parameters<typeof original>) {
    if (String(this).startsWith("GAP_CACHE_")) conversions++;
    return original.apply(this, args);
  });
  for (let i = 0; i < 5; i++) act(() => receive(page([20, 21], "head")));
  expect(conversions).toBe(0);
  const changed = page([20, 21], "head");
  changed.messages[1]!.text = "GAP_CACHE_21 updated";
  act(() => receive(changed));
  expect(conversions).toBe(1);
  expect(screen.getByText("1 / 2 条消息")).toBeTruthy();
  expect(screen.getByText(/历史可能不完整/)).toBeTruthy();
  expect(input.value).toBe("保留本地草稿");
  expect(client.reply).not.toHaveBeenCalled();
});

it("updates search results when the original live message changes", async () => {
  const client = clientFixture(), row = task("search-freshness");
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_freshness";
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  const base = { status: "idle", historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValueOnce({ ...base, messages: [{ id: "message", role: "assistant", text: "old needle" }] })
      .mockResolvedValue({ ...base, messages: [{ id: "message", role: "assistant", text: "new content" }] }) });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("old needle");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle" } });
  expect(screen.getByText("1 / 1 条消息")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("new content");
  expect(screen.getByText("已加载记录中未找到")).toBeTruthy();
});

it("opens an OpenCode conversation with a verified source view without an extra click", async () => {
  const client = clientFixture(), row = task("auto-source");
  row.tool = "opencode"; row.sessionId = "opencode:ses_auto_source";
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  const read = vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_auto", role: "assistant", text: "自动读取的原端历史" }],
    historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] });
  const send = vi.fn();
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveView: read, sourceLiveSend: send });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  expect(await screen.findByText("自动读取的原端历史")).toBeTruthy();
  expect(read).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();
});

it("allows reading and drafting but never sending when original approvals are unavailable", async () => {
  const client = clientFixture(), row = task("approval-unavailable");
  row.tool = "opencode"; row.sessionId = "opencode:ses_unavailable";
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  const send = vi.fn();
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveSend: send,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "unverified", permissionsAvailable: false,
      messages: [{ id: "msg_a", role: "assistant", text: "仍可查看的历史" }], historyCursor: null,
      messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0, pendingDelivery: false,
      unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("仍可查看的历史");
  const draft = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(draft, { target: { value: "保留草稿" } });
  fireEvent.keyDown(draft, { key: "Enter", ctrlKey: true });
  expect((draft as HTMLTextAreaElement).value).toBe("保留草稿");
  expect(screen.getByText(/待审批列表.*原应用/)).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it("keeps a draft unsent until unreadable delivery state has been checked in the original session", async () => {
  const client = clientFixture(), row = task("bad-recovery"), scope = "board-recovery-ui";
  Object.assign(client, { draftScope: () => scope });
  const key = 'newma.kanban.composer.v1:' + JSON.stringify([scope, "source", JSON.stringify([row.id, row.sessionId])]);
  sessionStorage.setItem(key, "unreadable");
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "new draft" } });
  const send = screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("先到原会话核验");
  expect(sessionStorage.getItem(key)).toBe("unreadable");
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "Enter", metaKey: true });
  expect(client.reply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "已核验，继续" }));
  await waitFor(() => expect(send.disabled).toBe(false));
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("new draft");
  expect(client.reply).not.toHaveBeenCalled();
  sessionStorage.removeItem(key);
});

it("checks configured OpenCode original connection without sending or losing a draft", async () => {
  const client = clientFixture(), row = task("live-status"), handlers = props(client);
  row.tool = "opencode";
  row.sessionId = "opencode:ses_live";
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [{ id: "per_1", permission: "edit", patterns: ["src/a.ts"] }], pendingQuestions: 0 }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "保留我的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText(/原端正在运行/)).toBeTruthy();
  expect(screen.getByText(/1 项待审批/)).toBeTruthy();
  expect((input as HTMLTextAreaElement).value).toBe("保留我的草稿");
  expect(client.reply).not.toHaveBeenCalled();
});

it("loads earlier OpenCode live history without calling the ordinary source and preserves the draft", async () => {
  const client = clientFixture(), row = task("live-history"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_history";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_history", tool: "opencode", replySupported: false };
  const history = vi.fn().mockResolvedValue({ messages: [{ id: "msg_old", role: "user", text: "earlier message" }], nextCursor: null });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_new", role: "assistant", text: "recent message" }],
      historyCursor: "safe_cursor", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "keep draft" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent message");
  client.messages.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "加载更早对话" }));
  await screen.findByText("earlier message");
  expect(history).toHaveBeenCalledWith(row.id, "safe_cursor", expect.any(AbortSignal));
  expect(client.messages).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("keep draft");
});

it("discards a late OpenCode history page when the same card switches its original session", async () => {
  const client = clientFixture(), row = task("live-switch-history"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_first";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_first", tool: "opencode", replySupported: false };
  let finish!: (page: unknown) => void;
  const history = vi.fn((_id: string, _cursor: string, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_new", role: "assistant", text: "first latest" }],
      historyCursor: "safe_cursor", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("first latest");
  fireEvent.click(screen.getByRole("button", { name: "加载更早对话" }));
  const signal = history.mock.calls[0]![2];
  const next = { ...row, sessionId: "opencode:ses_second", session: { ...row.session!, id: "opencode:ses_second", nativeId: "ses_second" } };
  rendered.rerender(<TaskConversation {...handlers} task={next} presentation="panel" />);
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ messages: [{ id: "msg_old", role: "assistant", text: "wrong old session" }], nextCursor: null }));
  expect(screen.queryByText("wrong old session")).toBeNull();
});

it("bridges a live history gap in the conversation without losing the draft", async () => {
  const client = clientFixture(), row = task("live-gap"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_gap";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_gap", tool: "opencode", replySupported: false };
  const base = { status: "idle", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, messages: [{ id: "msg_1", role: "user", text: "original anchor" }], historyCursor: "older" })
    .mockResolvedValue({ ...base, messages: [{ id: "msg_4", role: "assistant", text: "latest window" }], historyCursor: "gap" });
  const history = vi.fn().mockResolvedValue({ messages: [{ id: "msg_1", role: "user", text: "stale anchor" },
    { id: "msg_2", role: "assistant", text: "recovered middle" }], nextCursor: "older" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "keep this" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("original anchor");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("latest window");
  fireEvent.click(screen.getByRole("button", { name: "补齐缺失记录" }));
  await screen.findByText("recovered middle");
  expect(history).toHaveBeenCalledWith(row.id, "gap", expect.any(AbortSignal));
  expect(screen.getByText("original anchor")).toBeTruthy();
  expect(screen.queryByText("stale anchor")).toBeNull();
  expect(screen.getByText("latest window")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "补齐缺失记录" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("keep this");
});

it("updates an existing message while a live history gap is awaiting recovery", async () => {
  const client = clientFixture(), row = task("live-gap-refresh"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_gap_refresh";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_gap_refresh", tool: "opencode", replySupported: false };
  const base = { status: "idle", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, messages: [{ id: "msg_1", role: "user", text: "old anchor" }], historyCursor: "older" })
    .mockResolvedValueOnce({ ...base, messages: [{ id: "msg_4", role: "user", text: "latest window" }], historyCursor: "gap" })
    .mockResolvedValue({ ...base, messages: [{ id: "msg_1", role: "user", text: "updated anchor" }, { id: "msg_4", role: "user", text: "latest window" }], historyCursor: "head" });
  const history = vi.fn().mockResolvedValue({ messages: [{ id: "msg_1", role: "user", text: "old anchor" }, { id: "msg_2", role: "user", text: "recovered middle" }], nextCursor: "older" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("old anchor");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("latest window");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("updated anchor");
  expect(screen.queryByText("old anchor")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "补齐缺失记录" }));
  await screen.findByText("recovered middle");
  expect(screen.getByText("updated anchor")).toBeTruthy();
  expect(screen.queryByText("old anchor")).toBeNull();
});

it("searches older OpenCode live pages and focuses a match without losing the draft", async () => {
  const client = clientFixture(), row = task("live-search"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search", tool: "opencode", replySupported: false };
  const history = vi.fn().mockResolvedValueOnce({ messages: [{ id: "msg_2", role: "user", text: "earlier page" }], nextCursor: "second" })
    .mockResolvedValueOnce({ messages: [{ id: "msg_1", role: "assistant", text: "find this phrase" }], nextCursor: null });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_3", role: "assistant", text: "recent" }],
      historyCursor: "first", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "keep draft" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "find this phrase" } });
  client.messages.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  await screen.findByText("find this phrase");
  expect(history.mock.calls.map(call => call[1])).toEqual(["first", "second"]);
  expect(document.querySelector(".kb-search-current")?.textContent).toContain("find this phrase");
  expect(client.messages).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("keep draft");
});

it("stops OpenCode history search when its query changes and ignores late results", async () => {
  const client = clientFixture(), row = task("live-search-cancel"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_cancel";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_cancel", tool: "opencode", replySupported: false };
  let finish!: (page: unknown) => void;
  const history = vi.fn((_id: string, _cursor: string, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_3", role: "assistant", text: "recent" }],
      historyCursor: "first", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  const input = screen.getByRole("textbox", { name: "搜索当前对话" });
  fireEvent.change(input, { target: { value: "old query" } });
  fireEvent.click(screen.getByRole("button", { name: "持续查找" }));
  const signal = history.mock.calls[0]![2];
  fireEvent.change(input, { target: { value: "new query" } });
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ messages: [{ id: "msg_old", role: "assistant", text: "old query result" }], nextCursor: null }));
  expect(screen.queryByText("old query result")).toBeNull();
});

it("searches through an OpenCode gap and continues into older pages", async () => {
  const client = clientFixture(), row = task("live-search-gap"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_gap";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_gap", tool: "opencode", replySupported: false };
  const base = { status: "idle", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, messages: [{ id: "msg_2", role: "user", text: "anchor" }], historyCursor: "older" })
    .mockResolvedValue({ ...base, messages: [{ id: "msg_5", role: "assistant", text: "latest" }], historyCursor: "gap" });
  const history = vi.fn().mockResolvedValueOnce({ messages: [{ id: "msg_2", role: "user", text: "anchor" },
    { id: "msg_3", role: "assistant", text: "gap content" }], nextCursor: "older" })
    .mockResolvedValueOnce({ messages: [{ id: "msg_1", role: "assistant", text: "needle in older history" }], nextCursor: null });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("anchor");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("latest");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle in older history" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  await screen.findByText("needle in older history");
  expect(history.mock.calls.map(call => call[1])).toEqual(["gap", "older"]);
  expect(screen.getByText("gap content")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "补齐缺失记录" })).toBeNull();
});

it("keeps a newer OpenCode window when it refreshes during an older search", async () => {
  const client = clientFixture(), row = task("live-search-refresh"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_refresh";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_refresh", tool: "opencode", replySupported: false };
  let finish!: (page: unknown) => void;
  const history = vi.fn((_id: string, _cursor: string, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
  const base = { status: "idle", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, messages: [{ id: "msg_3", role: "assistant", text: "recent" }], historyCursor: "first" })
    .mockResolvedValue({ ...base, messages: [{ id: "msg_3", role: "assistant", text: "recent updated" },
      { id: "msg_4", role: "assistant", text: "new live message" }], historyCursor: "new" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "older match" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("new live message");
  await act(async () => finish({ messages: [{ id: "msg_1", role: "user", text: "older match" }], nextCursor: null }));
  expect(await screen.findByText("older match")).toBeTruthy();
  expect(screen.getByText("new live message")).toBeTruthy();
  expect(screen.getByText("recent updated")).toBeTruthy();
});

it("limits one OpenCode older search to five pages and lets it continue", async () => {
  const client = clientFixture(), row = task("live-search-bounded"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_bounded";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_bounded", tool: "opencode", replySupported: false };
  const history = vi.fn();
  for (let i = 0; i < 5; i++) history.mockResolvedValueOnce({ messages: [{ id: `msg_${i}`, role: "user", text: `page ${i}` }], nextCursor: `cursor_${i}` });
  history.mockResolvedValueOnce({ messages: [{ id: "msg_target", role: "assistant", text: "sixth page result" }], nextCursor: null });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_recent", role: "assistant", text: "recent" }],
      historyCursor: "first", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "sixth page result" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  await waitFor(() => expect(history).toHaveBeenCalledTimes(5));
  await waitFor(() => expect((screen.getByRole("button", { name: "搜索更早记录" }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByText("sixth page result")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  expect(await screen.findByText("sixth page result")).toBeTruthy();
  expect(history).toHaveBeenCalledTimes(6);
});

it("stops continuous OpenCode search and discards a late page", async () => {
  const client = clientFixture(), row = task("live-search-stop"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_stop";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_stop", tool: "opencode", replySupported: false };
  let finish!: (page: unknown) => void;
  const history = vi.fn().mockResolvedValueOnce({ messages: [], nextCursor: "second" })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_recent", role: "assistant", text: "recent" }],
      historyCursor: "first", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "needle" } });
  fireEvent.click(screen.getByRole("button", { name: "持续查找" }));
  await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
  const signal = history.mock.calls[1]![2] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: "停止搜索" }));
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ messages: [{ id: "msg_late", role: "assistant", text: "needle late" }], nextCursor: null }));
  expect(screen.queryByText("needle late")).toBeNull();
});

it("warns when OpenCode search cannot inspect truncated message text", async () => {
  const client = clientFixture(), row = task("live-search-truncated"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_search_truncated";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_search_truncated", tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_recent", role: "assistant", text: "visible prefix", truncated: true }],
      historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("visible prefix");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  expect(screen.getByText("部分长消息已截断，搜索仅覆盖可见内容。")).toBeTruthy();
});

it("cancels OpenCode history search when the same card changes its original session", async () => {
  const client = clientFixture(), row = task("live-search-switch"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_first";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_first", tool: "opencode", replySupported: false };
  let finish!: (page: unknown) => void;
  const history = vi.fn((_id: string, _cursor: string, _signal: AbortSignal) => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_recent", role: "assistant", text: "recent" }],
      historyCursor: "first", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "old session" } });
  fireEvent.click(screen.getByRole("button", { name: "搜索更早记录" }));
  const signal = history.mock.calls[0]![2];
  const next = { ...row, sessionId: "opencode:ses_second", session: { ...row.session!, id: "opencode:ses_second", nativeId: "ses_second" } };
  rendered.rerender(<TaskConversation {...handlers} task={next} presentation="panel" />);
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ messages: [{ id: "msg_old", role: "assistant", text: "old session result" }], nextCursor: null }));
  expect(screen.queryByText("old session result")).toBeNull();
});

it("does not rebuild the OpenCode message list when only the original status changes", async () => {
  await loadConversationSurface();
  const client = clientFixture(), row = task("live-stable-list"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_stable";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_stable", tool: "opencode", replySupported: false };
  const messages = Array.from({ length: 100 }, (_, i) => ({ id: `msg_${i}`, role: "user" as const, text: `visible-${i}` }));
  const base = { messagesTruncated: true, historyCursor: "older", permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const latest = messages.map(message => ({ ...message }));
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValueOnce({ ...base, status: "idle", messages })
      .mockResolvedValueOnce({ ...base, status: "busy", messages: latest }) });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByRole("button", { name: "查看 OpenCode 原端" });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("visible-99");
  const anchor = rendered.container.querySelector('[data-kb-message-key="opencode-live:opencode:ses_stable:msg_50"]');
  const map = vi.spyOn(Array.prototype, "map"), some = vi.spyOn(Array.prototype, "some");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("原端正在运行");
  const historyMaps = map.mock.contexts.filter(value => Array.isArray(value) && value.length === 100 && value[0]?.id === "msg_0");
  const historyScans = some.mock.contexts.filter(value => Array.isArray(value) && value.length === 100 && value[0]?.id === "msg_0");
  // One map builds the overlap index; no extra map should recreate the message list.
  expect(historyMaps).toHaveLength(1);
  expect(historyScans).toHaveLength(0);
  expect(rendered.container.querySelector('[data-kb-message-key="opencode-live:opencode:ses_stable:msg_50"]')).toBe(anchor);
});

it.each(["busy", "retry"] as const)("streams only the last assistant message of a %s source and preserves the draft through completion", async status => {
  const client = clientFixture(), row = task("live-markdown-" + status), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_markdown_" + status;
  row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  const base = { messagesTruncated: false, historyCursor: null, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const prior = { id: "previous-answer", role: "assistant", text: "旧回答 **不参与流式更新**" };
  const request = { id: "new-request", role: "user", text: "新问题" };
  const answer = { id: "current-answer", role: "assistant", text: "## 本轮回复\n\n```ts\nconst result = 1;\n```\n\n正文" };
  let complete!: (value: unknown) => void;
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValueOnce({ ...base, status, messages: [prior, request, answer] })
      .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; })) });
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const draft = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(draft, { target: { value: "我还在编辑下一条" } }); draft.focus();
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByRole("heading", { name: "本轮回复" });
  const code = view.container.querySelector("pre code"), current = view.container.querySelector('[data-kb-message-key$=":current-answer"]');
  expect(current?.querySelector('[data-streaming="true"]')).toBeTruthy();
  expect(view.container.querySelector('[data-kb-message-key$=":previous-answer"] [data-streaming]')).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(view.container.querySelector("pre code")).toBe(code);
  expect(current?.querySelector('[data-streaming="true"]')).toBeTruthy();
  act(() => complete({ ...base, status: "idle", messages: [prior, request, { ...answer, text: answer.text + "已完成。" }] }));
  await screen.findByText("原端空闲");
  expect(view.container.querySelector('[data-kb-message-key$=":current-answer"]')).toBe(current);
  expect(view.container.querySelector("pre code")).toBe(code);
  expect(current?.querySelector('[data-streaming="true"]')).toBeNull();
  expect((draft as HTMLTextAreaElement).value).toBe("我还在编辑下一条");
  expect(client.reply).not.toHaveBeenCalled();
});

it("highlights updates to the latest reply paragraph and preserves the Markdown structure", async () => {
  const { default: StreamingMarkdown } = await import("../../modules/workflow-center/src/StreamingMarkdown");
  const initial = "## 正在检查\n\n```ts\nconst result = 1;\n```\n\n读取完毕。";
  const answer = initial + " 正在汇总。";
  const preference = { matches: false };
  vi.stubGlobal("matchMedia", () => preference);
  const cancel = vi.fn(), animate = vi.fn(() => ({ cancel }));
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
  Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
  try {
    const view = render(<StreamingMarkdown text={initial} streaming />);
    const code = view.container.querySelector("pre code");
    expect(code?.textContent).toContain("const result = 1;");
    expect(screen.getByRole("heading", { name: "正在检查" })).toBeTruthy();
    expect(animate).not.toHaveBeenCalled();
    view.rerender(<StreamingMarkdown text={answer} streaming />);
    expect(animate).toHaveBeenCalledOnce();
    expect(animate.mock.contexts[0]).toBe(screen.getByText("读取完毕。 正在汇总。"));
    preference.matches = true;
    const final = answer + "\n\n新段落。";
    view.rerender(<StreamingMarkdown text={final} streaming />);
    expect(screen.getByText("新段落。")).toBeTruthy();
    expect(animate).toHaveBeenCalledOnce();
    view.rerender(<StreamingMarkdown text={final} streaming={false} />);
    expect(cancel).toHaveBeenCalledOnce();
    expect(view.container.querySelector("pre code")).toBe(code);
    expect(view.container.querySelector("[data-streaming]")).toBeNull();
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "animate", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "animate");
    vi.unstubAllGlobals();
  }
});

it("shows tool-only OpenCode steps and updates their state on refresh", async () => {
  const client = clientFixture(), row = task("live-tools"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_tools";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_tools", tool: "opencode", replySupported: false };
  const base = { status: "busy", historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const original = { id: "msg_tools", role: "assistant", text: "", tools: [{ id: "prt_1", name: "bash", status: "running" }] };
  const loadDetail = vi.fn().mockResolvedValue({ name: "bash", status: "running", command: "echo synthetic", output: "synthetic result" });
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveToolDetail: loadDetail,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValueOnce({ ...base, messages: [original] })
      .mockResolvedValue({ ...base, status: "idle", messages: [{ ...original, tools: [{ id: "prt_1", name: "bash", status: "completed" }] }] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看 OpenCode 原端" }));
  const steps = await screen.findByLabelText("工具执行进度");
  expect(within(steps).getByText("终端")).toBeTruthy();
  expect(within(steps).getByText("运行中")).toBeTruthy();
  expect(loadDetail).not.toHaveBeenCalled();
  fireEvent.click(within(steps).getByRole("button", { name: "查看命令和输出" }));
  expect(await within(steps).findByText("synthetic result")).toBeTruthy();
  expect(loadDetail).toHaveBeenCalledWith(row.id, "msg_tools", "prt_1", expect.any(AbortSignal), "tail", undefined);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await within(steps).findByText("已完成")).toBeTruthy();
  expect(within(steps).queryByText("运行中")).toBeNull();
});

it("lets a reader review observed tool steps and return to the live edge", async () => {
  const client = clientFixture(), row = task("live-trace");
  row.tool = "opencode"; row.sessionId = "opencode:ses_trace";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_trace", tool: "opencode", replySupported: false };
  const base = { status: "busy", historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const first = { id: "read-1", name: "read", status: "completed", path: "/private/synthetic/src.ts" };
  const second = { id: "run-1", name: "bash", status: "running" };
  const next = { id: "search-1", name: "grep", status: "running" };
  const snapshot = (tools: unknown[]) => ({ ...base, messages: [{ id: "msg_trace", role: "assistant", text: "正在验证", tools }] });
  const readDetail = vi.fn();
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveToolDetail: readDetail,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValueOnce(snapshot([first, second]))
      .mockResolvedValue(snapshot([first, { ...second, status: "completed" }, next])) });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "查看 OpenCode 原端" }));
  const summary = await screen.findByText("执行轨迹");
  const disclosure = summary.closest("details")!;
  act(() => { disclosure.open = true; fireEvent(disclosure, new Event("toggle")); });
  const trace = within(await screen.findByRole("region", { name: "工具执行轨迹" }));
  const selected = () => trace.getAllByRole("listitem").find(item => item.getAttribute("aria-current") === "step");
  expect(selected()?.textContent).toContain("bash");
  fireEvent.change(trace.getByRole("slider", { name: "查看工具步骤" }), { target: { value: "0" } });
  expect(selected()?.textContent).toContain("read");
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await trace.findByText("grep");
  expect(selected()?.textContent).toContain("read");
  fireEvent.click(trace.getByRole("button", { name: "跟随最新" }));
  expect(selected()?.textContent).toContain("grep");
  expect(disclosure.textContent).not.toContain("/private/synthetic");
  expect(readDetail).not.toHaveBeenCalled();
});

it("reports an evicted trace cursor without silently following the newest step", async () => {
  const { ActivityTrace } = await import("../../modules/workflow-center/src/ActivityTrace");
  const steps = Array.from({ length: 13 }, (_, index) => ({ id: String(index), name: "other", status: "completed" }));
  const { rerender } = render(<ActivityTrace steps={steps.slice(0, 12)} live />);
  const disclosure = screen.getByText("执行轨迹").closest("details")!;
  act(() => { disclosure.open = true; fireEvent(disclosure, new Event("toggle")); });
  const trace = within(await screen.findByRole("region", { name: "工具执行轨迹" }));
  fireEvent.change(trace.getByRole("slider"), { target: { value: "0" } });
  rerender(<ActivityTrace steps={steps.slice(1)} live />);
  expect(trace.getByRole("status").textContent).toContain("已移出最近步骤");
  expect(disclosure.querySelector('[aria-current="step"]')).toBeNull();
  expect(trace.getByText("1. other")).toBeTruthy();
  expect(trace.getByText("12. other")).toBeTruthy();
  fireEvent.click(trace.getByRole("button", { name: "跟随最新" }));
  expect(disclosure.querySelector('[aria-current="step"]')?.textContent).toContain("12. other");
});

it("opens an original OpenCode tool file using the server-bound project target", async () => {
  const client = clientFixture(), row = task("live-tool-file"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_tool_file";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_tool_file", tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", fileTargetId: "project-verified", historyCursor: null,
      messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0, pendingDelivery: false,
      unconfirmedApprovals: [], unconfirmedQuestions: [], messages: [{ id: "msg_tool", role: "assistant", text: "",
        tools: [{ id: "prt_1", name: "read", status: "completed", path: "src/main.ts" }] }] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  fireEvent.click(await screen.findByRole("button", { name: "src/main.ts" }));
  await waitFor(() => expect(client.projectReference).toHaveBeenCalledWith(row.id, encodeURIComponent("src/main.ts"), undefined, expect.any(AbortSignal), "project-verified"));
});

it("shows a tool path without an open button when project file access is unavailable", async () => {
  const client = clientFixture(), row = task("live-tool-no-files"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_no_files";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_no_files", tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", fileTargetId: null, historyCursor: null,
      messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0, pendingDelivery: false,
      unconfirmedApprovals: [], unconfirmedQuestions: [], messages: [{ id: "msg_tool", role: "assistant", text: "",
        tools: [{ id: "prt_1", name: "read", status: "completed", path: "src/main.ts" }] }] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText("src/main.ts")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "src/main.ts" })).toBeNull();
  expect(client.projectReference).not.toHaveBeenCalled();
});

it("clears old tool paths when a live session changes its verified project", async () => {
  const client = clientFixture(), row = task("live-tool-project-change"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_project_change";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_project_change", tool: "opencode", replySupported: false };
  const base = { status: "idle", historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, fileTargetId: "project-a", messages: [{ id: "msg_a", role: "assistant", text: "",
    tools: [{ id: "prt_a", name: "read", status: "completed", path: "src/old.ts" }] }] })
    .mockResolvedValue({ ...base, fileTargetId: "project-b", messages: [{ id: "msg_b", role: "assistant", text: "",
      tools: [{ id: "prt_b", name: "read", status: "completed", path: "src/new.ts" }] }] });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByRole("button", { name: "src/old.ts" });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByRole("button", { name: "src/new.ts" });
  expect(screen.queryByText("src/old.ts")).toBeNull();
});

it("aborts a pending tool file preview if the verified project changes", async () => {
  const client = clientFixture(), row = task("live-tool-preview-change"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_tool_preview_change";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_tool_preview_change", tool: "opencode", replySupported: false };
  let finish!: (value: unknown) => void;
  client.projectReference.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const base = { status: "idle", historyCursor: null, messagesTruncated: false, permissions: [], questions: [], pendingQuestions: 0,
    pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [], messages: [{ id: "msg_tool", role: "assistant", text: "",
      tools: [{ id: "prt_a", name: "read", status: "completed", path: "src/main.ts" }] }] };
  const view = vi.fn().mockResolvedValueOnce({ ...base, fileTargetId: "project-a" }).mockResolvedValue({ ...base, fileTargetId: "project-b" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveView: view,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  fireEvent.click(await screen.findByRole("button", { name: "src/main.ts" }));
  const signal = client.projectReference.mock.calls[0]![3] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await waitFor(() => expect(signal.aborted).toBe(true));
  await act(async () => finish({ targetId: "project-a", targetLabel: "旧工程", path: "src/main.ts", line: 1, column: 1, text: "stale preview" }));
  expect(screen.queryByText("stale preview")).toBeNull();
});

it("renders unknown OpenCode tool fields safely and indicates the latest-30 limit", () => {
  render(<SourceLiveToolSteps tools={[{ id: "prt_unknown", name: "toString", status: "constructor" as never }]} truncated />);
  expect(screen.getByText("其他工具")).toBeTruthy();
  expect(screen.getByText("状态未知")).toBeTruthy();
  expect(screen.getByText("仅显示最近 30 个工具步骤。")).toBeTruthy();
});

it("loads tool output only when requested and discards late output after closing", async () => {
  let finish!: (value: { name: "bash"; status: "completed"; command: string; output: string }) => void;
  const load = vi.fn((_message: string, _part: string, _signal: AbortSignal) => new Promise<{ name: "bash"; status: "completed"; command: string; output: string }>(resolve => { finish = resolve; }));
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByText(/可能包含敏感信息/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  expect(load).toHaveBeenCalledTimes(1);
  const signal = load.mock.calls[0]![2];
  fireEvent.click(screen.getByRole("button", { name: "收起命令和输出" }));
  expect(signal.aborted).toBe(true);
  await act(async () => finish({ name: "bash", status: "completed", command: "synthetic command", output: "stale output" }));
  expect(screen.queryByText("stale output")).toBeNull();
});

it("shows a failed terminal's bounded error only after explicitly opening its details", async () => {
  const load = vi.fn().mockResolvedValue({ name: "bash", status: "error", error: "<script>synthetic error</script>", errorTruncated: true });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "error" }]} messageId="msg_1" loadDetail={load} />);
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByText(/可能包含敏感信息/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  expect(await screen.findByText("<script>synthetic error</script>")).toBeTruthy();
  expect(screen.getByText("错误（已截断）")).toBeTruthy();
  expect(screen.queryByText("原端尚无可显示内容。")).toBeNull();
  expect(document.querySelector("script")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "收起命令和输出" }));
  expect(screen.queryByText("<script>synthetic error</script>")).toBeNull();
});

it("loads a failed file tool's error only when requested and clears it if the step changes", async () => {
  const load = vi.fn().mockResolvedValue({ name: "read", status: "error", error: "<script>read failed</script>" });
  const running = [{ id: "prt_read", name: "read", status: "running" as const }];
  const failed = [{ id: "prt_read", name: "read", status: "error" as const }];
  const view = render(<SourceLiveToolSteps tools={failed} messageId="msg_1" loadDetail={load} />);
  expect(load).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "查看错误详情" }));
  expect(await screen.findByText("<script>read failed</script>")).toBeTruthy();
  expect(document.querySelector("script")).toBeNull();
  view.rerender(<SourceLiveToolSteps tools={running} messageId="msg_1" loadDetail={load} />);
  expect(screen.queryByText("<script>read failed</script>")).toBeNull();
  expect(screen.queryByRole("button", { name: "查看错误详情" })).toBeNull();
});

it("does not show a detail from a different tool identity", async () => {
  const load = vi.fn().mockResolvedValue({ name: "edit", status: "error", error: "wrong tool secret" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_read", name: "read", status: "error" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看错误详情" }));
  expect(await screen.findByText(/更新失败/)).toBeTruthy();
  expect(screen.queryByText("wrong tool secret")).toBeNull();
});

it("reads a completed file tool's output only on demand and pages backwards", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "read", status: "completed", output: "<script>latest</script>", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor_1" })
    .mockResolvedValueOnce({ name: "read", status: "completed", output: "earlier output", outputTruncated: true, outputWindow: "page", previousCursor: null });
  render(<SourceLiveToolSteps tools={[{ id: "prt_read", name: "read", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByText(/可能包含敏感信息/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看输出详情" }));
  expect(await screen.findByText("<script>latest</script>")).toBeTruthy();
  expect(document.querySelector("script")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  expect(await screen.findByText("earlier output")).toBeTruthy();
  expect(load.mock.calls[1]?.[4]).toBe("cursor_1");
  fireEvent.click(screen.getByRole("button", { name: "收起输出详情" }));
  expect(screen.queryByText("earlier output")).toBeNull();
});

it("does not automatically open a successful output after a failed tool changes status", async () => {
  const load = vi.fn().mockResolvedValue({ name: "read", status: "error", error: "old failure" });
  const failed = [{ id: "prt_read", name: "read", status: "error" as const }];
  const completed = [{ id: "prt_read", name: "read", status: "completed" as const }];
  const view = render(<SourceLiveToolSteps tools={failed} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看错误详情" }));
  await screen.findByText("old failure");
  view.rerender(<SourceLiveToolSteps tools={completed} messageId="msg_1" loadDetail={load} />);
  expect(screen.queryByText("old failure")).toBeNull();
  expect(screen.getByRole("button", { name: "查看输出详情" })).toBeTruthy();
  expect(load).toHaveBeenCalledTimes(1);
});

it("shows a completed edit's recorded diff only on demand", async () => {
  const load = vi.fn().mockResolvedValue({ name: "edit", status: "completed", outputKind: "diff", outputPath: "src/example.txt", output: "@@ -1 +1 @@\n-old\n+new\n" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_edit", name: "edit", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  expect(load).not.toHaveBeenCalled();
  expect(screen.getByText(/可能包含敏感信息/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看修改差异" }));
  expect(await screen.findByText("原端记录的修改差异")).toBeTruthy();
  expect(screen.getByText("原端记录文件：src/example.txt")).toBeTruthy();
  expect(await screen.findByText("old")).toBeTruthy();
  expect(screen.getByText("new")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "收起修改差异" }));
  expect(screen.queryByText("原端记录的修改差异")).toBeNull();
});

it("does not treat an unverified tool output as an edit diff", async () => {
  const load = vi.fn().mockResolvedValue({ name: "edit", status: "completed", output: "unverified content" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_edit", name: "edit", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看修改差异" }));
  expect(await screen.findByText(/更新失败/)).toBeTruthy();
  expect(screen.queryByText("unverified content")).toBeNull();
});

it("labels and pages partial edit diffs without presenting them as complete", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "edit", status: "completed", outputKind: "diff", outputPath: "src/example.txt", output: "partial tail", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor_1" })
    .mockResolvedValueOnce({ name: "edit", status: "completed", outputKind: "diff", outputPath: "src/example.txt", output: "partial earlier", outputTruncated: true, outputWindow: "page", previousCursor: null });
  render(<SourceLiveToolSteps tools={[{ id: "prt_edit", name: "edit", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看修改差异" }));
  expect(await screen.findByText("原端记录的修改差异（仅末尾）")).toBeTruthy();
  expect(screen.getByText("partial tail").tagName).toBe("PRE");
  fireEvent.click(screen.getByRole("button", { name: "查看更早差异" }));
  expect(await screen.findByText("原端记录的修改差异（较早片段）")).toBeTruthy();
  expect(screen.getByText("partial earlier").tagName).toBe("PRE");
});

it("renders verified diff pages with native hunk line numbers", async () => {
  const load = vi.fn().mockResolvedValue({ name: "edit", status: "completed", outputKind: "diff", outputPath: "src/example.txt",
    output: "+new-5\n+new-6\n", outputTruncated: true, outputWindow: "tail", outputStart: 40,
    startsMidLine: false, endsMidLine: false, hunkContext: { oldLine: 1, newLine: 5, oldRemaining: 0, newRemaining: 2 } });
  render(<SourceLiveToolSteps tools={[{ id: "prt_edit", name: "edit", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看修改差异" }));
  expect(await screen.findByText("原端记录的修改差异（仅末尾）")).toBeTruthy();
  expect(screen.getByText("new-5")).toBeTruthy();
  expect(screen.getByText("new-6")).toBeTruthy();
  expect(screen.getByText("5")).toBeTruthy();
  expect(screen.getByText("6")).toBeTruthy();
});

it("falls back to raw text when a diff page's hunk context is invalid", async () => {
  const load = vi.fn().mockResolvedValue({ name: "edit", status: "completed", outputKind: "diff", outputPath: "src/example.txt",
    output: "+unverified\n", outputTruncated: true, outputWindow: "tail", outputStart: 40,
    startsMidLine: false, endsMidLine: false, hunkContext: { oldLine: -1, newLine: 5, oldRemaining: 0, newRemaining: 1 } });
  render(<SourceLiveToolSteps tools={[{ id: "prt_edit", name: "edit", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看修改差异" }));
  expect(await screen.findByText("片段行号未确认，按原文显示。")).toBeTruthy();
  expect(screen.getByText("+unverified").tagName).toBe("PRE");
});

it("shows a bounded tool snapshot as text and removes it on task change", async () => {
  const load = vi.fn().mockResolvedValue({ name: "bash", status: "completed", command: "<script>synthetic</script>", output: "synthetic output", outputTruncated: true });
  const tools = [{ id: "prt_1", name: "bash", status: "completed" as const }];
  const { rerender } = render(<SourceLiveToolSteps key="task-a" tools={tools} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  expect(await screen.findByText("<script>synthetic</script>")).toBeTruthy();
  expect(screen.getByText("输出（已截断）")).toBeTruthy();
  expect(document.querySelector("script")).toBeNull();
  rerender(<SourceLiveToolSteps key="task-b" tools={tools} messageId="msg_1" loadDetail={load} />);
  expect(screen.queryByText("synthetic output")).toBeNull();
});

it("shows the latest end of long output and lets users inspect its beginning", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "last output", outputTruncated: true, outputWindow: "tail" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "first output", outputTruncated: true, outputWindow: "head" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  expect(await screen.findByText("输出（仅末尾）")).toBeTruthy();
  expect(screen.getByText("中间内容请在原端查看。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "查看开头" }));
  expect(await screen.findByText("first output")).toBeTruthy();
  expect(screen.getByText("输出（仅开头）")).toBeTruthy();
  expect(load.mock.calls[1]![3]).toBe("head");
});

it("opens earlier output pages without polling and can return to latest", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "running", output: "latest page", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor-one" })
    .mockResolvedValueOnce({ name: "bash", status: "running", output: "middle page", outputTruncated: true, outputWindow: "page", previousCursor: "cursor-two" })
    .mockResolvedValueOnce({ name: "bash", status: "running", output: "latest again", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor-three" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "running" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("latest page");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  expect(await screen.findByText("middle page")).toBeTruthy();
  expect(load.mock.calls[1]![4]).toBe("cursor-one");
  expect(screen.getByText("输出（较早片段）")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "返回最新输出" }));
  expect(await screen.findByText("latest again")).toBeTruthy();
});

it("navigates from older output pages back toward newer pages", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "latest", outputTruncated: true, outputWindow: "tail", previousCursor: "one" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "middle", outputTruncated: true, outputWindow: "page", previousCursor: "two" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "oldest", outputTruncated: true, outputWindow: "page", previousCursor: null })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "middle again", outputTruncated: true, outputWindow: "page", previousCursor: "two" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "new latest", outputTruncated: true, outputWindow: "tail", previousCursor: "new-one" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("latest");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText("middle");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText("oldest");
  fireEvent.click(screen.getByRole("button", { name: "查看较新输出" }));
  expect(await screen.findByText("middle again")).toBeTruthy();
  expect(load.mock.calls[3]![4]).toBe("one");
  fireEvent.click(screen.getByRole("button", { name: "查看较新输出" }));
  expect(await screen.findByText("new latest")).toBeTruthy();
  expect(load.mock.calls[4]![4]).toBeUndefined();
  expect(screen.queryByRole("button", { name: "查看较新输出" })).toBeNull();
});

it("discards an in-flight newer-page result when returning to latest", async () => {
  let finish!: (value: { name: "bash"; status: string; output: string; outputWindow: "page" }) => void;
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "latest", outputTruncated: true, outputWindow: "tail", previousCursor: "one" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "middle", outputTruncated: true, outputWindow: "page", previousCursor: "two" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "oldest", outputTruncated: true, outputWindow: "page", previousCursor: null })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "fresh latest", outputTruncated: true, outputWindow: "tail", previousCursor: "new" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("latest");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText("middle");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText("oldest");
  fireEvent.click(screen.getByRole("button", { name: "查看较新输出" }));
  const oldSignal = load.mock.calls[3]![2] as AbortSignal;
  fireEvent.click(screen.getByRole("button", { name: "返回最新输出" }));
  expect(oldSignal.aborted).toBe(true);
  await screen.findByText("fresh latest");
  await act(async () => finish({ name: "bash", status: "completed", output: "stale middle", outputWindow: "page" }));
  expect(screen.queryByText("stale middle")).toBeNull();
});

it("does not repeatedly navigate a non-advancing output cursor", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "latest", outputTruncated: true, outputWindow: "tail", previousCursor: "one" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "older", outputTruncated: true, outputWindow: "page", previousCursor: "one" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("latest");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText("older");
  expect((screen.getByRole("button", { name: "查看更早输出" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("输出位置未前进，请返回最新后重试。")).toBeTruthy();
});

it("does not poll a historical output page and discards it when its cursor expires", async () => {
  vi.useFakeTimers();
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "running", output: "latest", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor-one" })
    .mockResolvedValueOnce({ name: "bash", status: "running", output: "historic", outputTruncated: true, outputWindow: "page", previousCursor: "cursor-two" })
    .mockRejectedValueOnce({ status: 409 });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "running" }]} messageId="msg_1" loadDetail={load} />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" })); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "查看更早输出" })); });
  expect(screen.getByText("historic")).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
  expect(load).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "查看更早输出" })); });
  expect(screen.queryByText("historic")).toBeNull();
  expect(screen.getByRole("button", { name: "返回最新输出" })).toBeTruthy();
});

it("does not treat an older service response as a verified output page", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "current", outputTruncated: true, outputWindow: "tail", previousCursor: "cursor-one" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "wrong page", outputTruncated: true });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("current");
  fireEvent.click(screen.getByRole("button", { name: "查看更早输出" }));
  await screen.findByText(/更新失败/);
  expect(screen.queryByText("wrong page")).toBeNull();
});

it("refreshes an expanded terminal snapshot when its status changes and on demand", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "running", output: "first snapshot" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "completed snapshot" })
    .mockResolvedValueOnce({ name: "bash", status: "completed", output: "refreshed snapshot" });
  const props = { messageId: "msg_1", loadDetail: load };
  const { rerender } = render(<SourceLiveToolSteps {...props} tools={[{ id: "prt_1", name: "bash", status: "running" }]} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("first snapshot");
  rerender(<SourceLiveToolSteps {...props} tools={[{ id: "prt_1", name: "bash", status: "completed" }]} />);
  expect(await screen.findByText("completed snapshot")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "刷新命令和输出" }));
  expect(await screen.findByText("refreshed snapshot")).toBeTruthy();
});

it("polls an expanded running step without overlap and pauses in the background", async () => {
  vi.useFakeTimers();
  let finish!: (value: { name: "bash"; status: string; output: string }) => void;
  const load = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ name: "bash", status: "running", output: "next snapshot" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "running" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ name: "bash", status: "running", output: "first snapshot" }); });
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(load).toHaveBeenCalledTimes(2);
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  fireEvent(document, new Event("visibilitychange"));
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(load).toHaveBeenCalledTimes(2);
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  fireEvent(document, new Event("visibilitychange"));
  expect(load).toHaveBeenCalledTimes(3);
});

it("times out a stalled detail read and ignores a late result after retry", async () => {
  vi.useFakeTimers();
  let finish!: (value: { name: "bash"; status: string; output: string }) => void;
  const load = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ name: "bash", status: "completed", output: "new snapshot" });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  const signal = load.mock.calls[0]![2] as AbortSignal;
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(signal.aborted).toBe(true);
  expect(screen.getByText(/更新失败/)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "刷新命令和输出" })); });
  expect(screen.getByText("new snapshot")).toBeTruthy();
  await act(async () => { finish({ name: "bash", status: "completed", output: "late snapshot" }); });
  expect(screen.queryByText("late snapshot")).toBeNull();
});

it("removes the prior snapshot when its source identity can no longer be verified", async () => {
  const load = vi.fn().mockResolvedValueOnce({ name: "bash", status: "completed", output: "old private snapshot" })
    .mockRejectedValueOnce({ status: 409 });
  render(<SourceLiveToolSteps tools={[{ id: "prt_1", name: "bash", status: "completed" }]} messageId="msg_1" loadDetail={load} />);
  fireEvent.click(screen.getByRole("button", { name: "查看命令和输出" }));
  await screen.findByText("old private snapshot");
  fireEvent.click(screen.getByRole("button", { name: "刷新命令和输出" }));
  await screen.findByText(/更新失败/);
  expect(screen.queryByText("old private snapshot")).toBeNull();
});

it("shows tool-only records loaded from older OpenCode history", async () => {
  const client = clientFixture(), row = task("live-old-tools"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_old_tools";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_old_tools", tool: "opencode", replySupported: false };
  const history = vi.fn().mockResolvedValue({ messages: [{ id: "msg_old", role: "assistant", text: "",
    tools: [{ id: "prt_read", name: "read", status: "completed" }] }], nextCursor: null });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveHistory: history,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_new", role: "assistant", text: "recent" }],
      historyCursor: "older", messagesTruncated: true, permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("recent");
  fireEvent.click(screen.getByRole("button", { name: "加载更早对话" }));
  const steps = await screen.findByLabelText("工具执行进度");
  expect(within(steps).getByText("读取文件")).toBeTruthy();
  expect(within(steps).getByText("已完成")).toBeTruthy();
});

it("blocks the composer while a disappeared original question has an unknown receipt", async () => {
  const client = clientFixture(), row = task("question-unconfirmed"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_question";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_question", tool: "opencode", replySupported: false };
  const send = vi.fn();
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], questions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: ["que_1"] }), sourceLiveSend: send });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "继续" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText(/回答结果待核验；问题消失/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("answers an original question through the selected conversation", async () => {
  const client = clientFixture(), row = task("live-question-integration"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_question_integration";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_question_integration", tool: "opencode", replySupported: false };
  const answer = vi.fn().mockResolvedValue({ status: "delivered", sessionId: "ses_question_integration", questionId: "que_integration" });
  const question = { id: "que_integration", canAnswer: true, reviewToken: "e".repeat(64), questions: [
    { header: "方向", question: "选一个方向", options: [{ label: "A", description: "第一种" }], multiple: false, custom: false }] };
  Object.assign(client, { draftScope: () => "question-integration", sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [], questions: [question], pendingQuestions: 1,
      pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLiveQuestion: answer });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText("选一个方向")).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/A第一种/));
  fireEvent.click(screen.getByRole("button", { name: "提交回答" }));
  await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  expect(answer.mock.calls[0]).toEqual([row.id, 1, "que_integration", expect.any(String), [["A"]], false, "e".repeat(64)]);
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not send with an older source service that cannot report question receipts", async () => {
  const client = clientFixture(), row = task("question-legacy"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_legacy";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_legacy", tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], pendingQuestions: 0,
      pendingDelivery: false, unconfirmedApprovals: [] }), sourceLiveSend: vi.fn() });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "继续" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText(/无法核验问题回执/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
});

it("does not reuse a live snapshot when the same card points to a different original session", async () => {
  const client = clientFixture(), row = task("same-card"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_first";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_first", tool: "opencode", replySupported: false };
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [{ id: "msg_first", role: "assistant", text: "旧原端快照" }], permissions: [],
      pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLiveSend: vi.fn() });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText("旧原端快照")).toBeTruthy();
  const next = { ...row, sessionId: "opencode:ses_second", session: { ...row.session!, id: "opencode:ses_second", nativeId: "ses_second" } };
  rendered.rerender(<TaskConversation {...handlers} task={next} presentation="panel" />);
  expect(screen.queryByText("旧原端快照")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "继续" } });
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
});

it("ignores late original connection status when switching cards", async () => {
  const client = clientFixture(), first = task("live-first"), second = task("live-second"), handlers = props(client);
  for (const row of [first, second]) {
    row.tool = "opencode"; row.sessionId = `opencode:ses_${row.id}`;
    row.session = { ...row.session!, id: row.sessionId, tool: "opencode", replySupported: false };
  }
  let resolve!: (value: unknown) => void;
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn(() => new Promise(done => { resolve = done; })) });
  const rendered = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  rendered.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  await act(async () => resolve({ status: "busy", messages: [], permissions: [], pendingQuestions: 0 }));
  expect(screen.queryByText(/原端正在运行/)).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps the original-session draft and does not send when the connection has no draft scope", async () => {
  const client = clientFixture(), row = task("missing-draft-scope"), handlers = props(client);
  Object.assign(client, { draftScope: () => undefined });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "保留我的需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  expect(await screen.findByText(/当前连接无法保存投递记录，本次未发送/)).toBeTruthy();
  expect((input as HTMLTextAreaElement).value).toBe("保留我的需求");
  expect(client.reply).not.toHaveBeenCalled();
});

it("sends a live OpenCode message from the existing composer and preserves an unknown receipt for verification", async () => {
  const client = clientFixture(), row = task("live-send"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_live";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_live", tool: "opencode", replySupported: false };
  const view = { status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [], messagesTruncated: false };
  const liveSend = vi.fn().mockResolvedValue({ status: "unconfirmed", sessionId: "ses_live", messageId: "msg_1" });
  const liveCheck = vi.fn().mockResolvedValue({ status: "delivered", sessionId: "ses_live", messageId: "msg_1" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveView: vi.fn().mockResolvedValue(view),
    sourceLiveSend: liveSend, sourceLiveReconcile: liveCheck });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "继续优化" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText(/原端空闲/);
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(liveSend).toHaveBeenCalledTimes(1));
  await screen.findByText(/上次投递待核验/);
  expect((input as HTMLTextAreaElement).value).toBe("继续优化");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await waitFor(() => expect(liveCheck).toHaveBeenCalledTimes(1));
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
  expect(liveSend).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["initial", "verification"])("preserves the original CLI draft when %s receipt is unconfirmed", async when => {
  const client = clientFixture(), row = task(`unknown-native-${when}`), handlers = props(client);
  Object.assign(client, { draftScope: () => `unknown-native-scope-${when}` });
  const unknown: ReplyReceipt = { id: `receipt-${when}`, sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "原工具结果未知" };
  if (when === "initial") client.reply.mockResolvedValue(unknown);
  else client.reply.mockRejectedValue(Error("连接中断"));
  client.replyRequest.mockResolvedValue(unknown);
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "请继续处理" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  if (when === "verification") {
    fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
    await waitFor(() => expect(client.replyRequest).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "核验投递" })).toBeTruthy());
  }
  expect(input.value).toBe("请继续处理");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(client.reply).toHaveBeenCalledTimes(1);
  view.unmount();
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  expect((await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("请继续处理");
  expect(screen.getByText(/上次投递待核验/)).toBeTruthy();
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("lets the user record manual review of an unknown original CLI delivery without resending", async () => {
  const client = clientFixture(), row = task("manual-original-review"), handlers = props(client);
  const unknown: ReplyReceipt = { id: "review-job", sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "未知" };
  client.reply.mockResolvedValue(unknown);
  const review = vi.fn(async () => ({ ...unknown, status: "reviewed", reviewNote: "已核对原会话" }));
  Object.assign(client, { draftScope: () => "manual-original-review", reviewReply: review });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留原消息" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  fireEvent.click(screen.getByRole("button", { name: "人工核验投递" }));
  expect(review).not.toHaveBeenCalled();
  expect(screen.getByText(/系统仍无法确认是否送达/)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "核验记录" }), { target: { value: "已核对原会话" } });
  fireEvent.click(screen.getByRole("button", { name: "确认已核验" }));
  await waitFor(() => expect(review).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(/已人工核验，系统未确认投递结果/)).toBeTruthy();
  expect(input.value).toBe("保留原消息");
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("keeps a failed manual review blocked and preserves its draft", async () => {
  const client = clientFixture(), row = task("manual-review-failed"), handlers = props(client);
  client.reply.mockResolvedValue({ id: "review-failed-job", sessionId: row.sessionId, status: "unconfirmed", answer: "", error: "未知" });
  const review = vi.fn().mockRejectedValue(Error("原会话仍被占用"));
  Object.assign(client, { draftScope: () => "manual-review-failed", reviewReply: review });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "原草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  fireEvent.click(screen.getByRole("button", { name: "人工核验投递" }));
  fireEvent.change(screen.getByRole("textbox", { name: "核验记录" }), { target: { value: "核对过" } });
  fireEvent.click(screen.getByRole("button", { name: "确认已核验" }));
  expect(await screen.findByText(/原会话仍被占用/)).toBeTruthy();
  expect(input.value).toBe("原草稿");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("allows explicit review of an unreserved original request after a 404 without resending", async () => {
  const client = clientFixture(), row = task("review-missing-original"), handlers = props(client);
  client.reply.mockRejectedValue(Error("连接中断"));
  client.replyRequest.mockRejectedValue(Object.assign(Error("没有回执"), { status: 404 }));
  const reviewMissing = vi.fn(async () => ({ id: "missing-job", sessionId: row.sessionId!, status: "reviewed", source: "local-unreserved", reviewNote: "已核对原端", answer: "", error: "" }));
  Object.assign(client, { draftScope: () => "review-missing-original", reviewMissingReply: reviewMissing });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "原始内容" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  expect(screen.queryByRole("button", { name: "人工核验未记录请求" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  fireEvent.click(await screen.findByRole("button", { name: "人工核验未记录请求" }));
  expect(screen.getByText(/服务端没有预留回执/)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "核验记录" }), { target: { value: "已核对原端" } });
  fireEvent.click(screen.getByRole("button", { name: "确认已核验" }));
  await waitFor(() => expect(reviewMissing).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(/已人工核验，系统未确认投递结果/)).toBeTruthy();
  expect(screen.getByText(/服务端原无预留回执/)).toBeTruthy();
  expect(input.value).toBe("原始内容");
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("reviews a previously observed receipt without overwriting the next draft or reviving stale status", async () => {
  const client = clientFixture(), row = task("manual-observed-review"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "observed-job", sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "连接中断" };
  row.session = { ...row.session!, lastReply: receipt };
  const review = vi.fn(async () => ({ ...receipt, status: "reviewed", reviewNote: "已检查" }));
  Object.assign(client, { draftScope: () => "manual-observed-review", reviewReply: review });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "下一条" } });
  fireEvent.click(await screen.findByRole("button", { name: "人工核验投递" }));
  fireEvent.change(screen.getByRole("textbox", { name: "核验记录" }), { target: { value: "已检查" } });
  fireEvent.click(screen.getByRole("button", { name: "确认已核验" }));
  expect(await screen.findByText(/已人工核验，系统未确认投递结果/)).toBeTruthy();
  expect(review).toHaveBeenCalledWith(row.sessionId, { receiptId: "observed-job" }, "已检查");
  expect(input.value).toBe("下一条");
  expect(client.reply).not.toHaveBeenCalled();
  expect(screen.queryByText(/上次投递待核验/)).toBeNull();
});

it("keeps an unrelated pending request when reviewing an older unconfirmed receipt", async () => {
  const client = clientFixture(), row = task("two-unknown-reviews"), handlers = props(client);
  client.reply.mockRejectedValue(Error("连接中断"));
  const old: ReplyReceipt = { id: "older-job", sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "旧回执未知" };
  const review = vi.fn(async () => ({ ...old, status: "reviewed", reviewNote: "已检查旧回执" }));
  Object.assign(client, { draftScope: () => "two-unknown-reviews", reviewReply: review });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "新的待核验请求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  row.session = { ...row.session!, lastReply: old };
  rendered.rerender(<TaskConversation {...handlers} task={{ ...row }} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "人工核验已有回执" }));
  fireEvent.change(screen.getByRole("textbox", { name: "核验记录" }), { target: { value: "已检查旧回执" } });
  fireEvent.click(screen.getByRole("button", { name: "确认已核验" }));
  await waitFor(() => expect(review).toHaveBeenCalledWith(row.sessionId, { receiptId: "older-job" }, "已检查旧回执"));
  expect(await screen.findByText(/已人工核验，系统未确认投递结果/)).toBeTruthy();
  expect(screen.getByText(/上次投递待核验/)).toBeTruthy();
  expect(input.value).toBe("新的待核验请求");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("uses one review action when the visible receipt belongs to the pending request", async () => {
  const client = clientFixture(), row = task("matching-unknown-review"), handlers = props(client);
  client.reply.mockRejectedValue(Error("连接中断"));
  Object.assign(client, { draftScope: () => "matching-unknown-review", reviewReply: vi.fn() });
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "请求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  const requestId = client.reply.mock.calls[0]![2] as string;
  const matching: ReplyReceipt = { id: "matching-job", sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "" };
  client.replyRequest.mockResolvedValue(matching);
  row.session = { ...row.session!, lastReply: matching };
  view.rerender(<TaskConversation {...handlers} task={{ ...row }} presentation="panel" />);
  await waitFor(() => expect(client.replyRequest).toHaveBeenCalledWith(row.sessionId, requestId, expect.any(AbortSignal)));
  await waitFor(() => expect(screen.getAllByRole("button", { name: "人工核验投递" })).toHaveLength(1));
  expect(screen.queryByRole("button", { name: "人工核验已有回执" })).toBeNull();
  expect(screen.queryByRole("button", { name: "人工核验当前请求" })).toBeNull();
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("offers separate review choices if the receipt identity lookup stalls", async () => {
  const timers = vi.spyOn(window, "setTimeout");
  const client = clientFixture(), row = task("review-link-stalled"), handlers = props(client);
  client.reply.mockRejectedValue(Error("连接中断"));
  let signal!: AbortSignal;
  client.replyRequest.mockImplementation((_sid, _id, incoming) => { signal = incoming; return new Promise(() => {}); });
  Object.assign(client, { draftScope: () => "review-link-stalled", reviewReply: vi.fn() });
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "保留" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/上次投递待核验/);
  row.session = { ...row.session!, lastReply: { id: "old-job", sessionId: row.sessionId!, status: "unconfirmed", answer: "", error: "" } };
  view.rerender(<TaskConversation {...handlers} task={{ ...row }} presentation="panel" />);
  await waitFor(() => expect(signal).toBeTruthy());
  const timeout = timers.mock.calls.findLast(([, delay]) => delay === 12000)?.[0] as (() => void) | undefined;
  expect(timeout).toBeTypeOf("function");
  act(() => timeout?.());
  expect(signal.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "人工核验已有回执" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "人工核验当前请求" })).toBeTruthy();
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("selects an original OpenCode model for the next message without changing the original session globally", async () => {
  const client = clientFixture(), row = task("live-model"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_model";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_model", tool: "opencode", replySupported: false };
  const models = vi.fn().mockResolvedValue({ supported: true, models: [{ id: "synthetic/b", label: "Model B" }], note: "原端模型" });
  const send = vi.fn().mockResolvedValue({ status: "delivered", sessionId: "ses_model", messageId: "msg_model" });
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveModels: models,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }),
    sourceLiveSend: send });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText(/原端空闲/);
  const picker = await screen.findByRole("combobox", { name: "本次回复模型" });
  fireEvent.focus(picker);
  fireEvent.click(await screen.findByRole("option", { name: "Model B synthetic/b" }));
  expect(send).not.toHaveBeenCalled();
  const input = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "只用本轮模型" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0]![4]).toBe("synthetic/b");
  expect(models).toHaveBeenCalledWith(row.id, expect.any(AbortSignal));
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps selected OpenCode model and draft when the original provider disappears", async () => {
  const client = clientFixture(), row = task("live-model-removed"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_removed";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_removed", tool: "opencode", replySupported: false };
  const models = vi.fn().mockResolvedValueOnce({ supported: true, models: [{ id: "synthetic/b", label: "Model B" }], note: "原端模型" })
    .mockResolvedValue({ supported: false, models: [], note: "原端服务已断开" });
  const send = vi.fn().mockRejectedValue(Object.assign(new Error("所选模型不再可用"), { status: 409 }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveModels: models,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLiveSend: send });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText(/原端空闲/);
  const picker = await screen.findByRole("combobox", { name: "本次回复模型" });
  fireEvent.focus(picker);
  fireEvent.click(await screen.findByRole("option", { name: "Model B synthetic/b" }));
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留这份草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText(/已选模型：synthetic\/b/);
  expect(input.value).toBe("保留这份草稿");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not leak a late OpenCode model catalog to another card", async () => {
  const client = clientFixture(), first = task("models-first"), second = task("models-second"), handlers = props(client);
  for (const [row, native] of [[first, "ses_first"], [second, "ses_second"]] as const) {
    row.tool = "opencode"; row.sessionId = `opencode:${native}`;
    row.session = { ...row.session!, id: row.sessionId, nativeId: native, tool: "opencode", replySupported: false };
  }
  let finish!: (value: unknown) => void;
  const read = vi.fn((id: string) => id === first.id ? new Promise(resolve => { finish = resolve; })
    : Promise.resolve({ supported: true, models: [{ id: "second/model", label: "Second model" }], note: "" }));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveModels: read, sourceLiveView: vi.fn() });
  const rendered = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await waitFor(() => expect(read).toHaveBeenCalledWith(first.id, expect.any(AbortSignal)));
  rendered.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  await waitFor(() => expect(read).toHaveBeenCalledWith(second.id, expect.any(AbortSignal)));
  await act(async () => finish({ supported: true, models: [{ id: "first/model", label: "First model" }], note: "" }));
  const picker = screen.getByRole("combobox", { name: "本次回复模型" });
  fireEvent.focus(picker);
  expect(await screen.findByRole("option", { name: "Second model second/model" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "First model first/model" })).toBeNull();
});

it("keeps a late live receipt on its own card when switching sessions", async () => {
  const client = clientFixture(), first = task("live-late-first"), second = task("live-late-second"), handlers = props(client);
  for (const [row, native] of [[first, "ses_first"], [second, "ses_second"]] as const) {
    row.tool = "opencode"; row.sessionId = `opencode:${native}`;
    row.session = { ...row.session!, id: row.sessionId, nativeId: native, tool: "opencode", replySupported: false };
  }
  let finish!: (value: unknown) => void;
  Object.assign(client, { sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }),
    sourceLiveSend: vi.fn(() => new Promise(resolve => { finish = resolve; })) });
  const rendered = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "first text" } });
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText(/原端空闲/);
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  rendered.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  const next = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(next, { target: { value: "second draft" } });
  await act(async () => finish({ status: "delivered", sessionId: "ses_first", messageId: "msg_1" }));
  expect(next.value).toBe("second draft");
  expect(client.reply).not.toHaveBeenCalled();
});

it("refreshes the original OpenCode conversation after sending and while it is running", async () => {
  const client = clientFixture(), row = task("live-refresh"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_refresh";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_refresh", tool: "opencode", replySupported: false };
  const snapshot = (status: string, text: string, pendingDelivery: boolean) => ({ status, pendingDelivery,
    messages: [...(text === "旧原端消息" ? [] : [{ id: "msg_new", role: "user", text: "开始" }]), { id: "msg_1", role: "assistant", text }], permissions: [], pendingQuestions: 0, unconfirmedApprovals: [], unconfirmedQuestions: [], messagesTruncated: false });
  const read = vi.fn().mockResolvedValueOnce(snapshot("idle", "旧原端消息", false))
    .mockResolvedValueOnce(snapshot("busy", "正在处理", true)).mockResolvedValue(snapshot("idle", "原端最终答复", false));
  Object.assign(client, { sourceLiveConfigured: () => true, sourceLiveView: read,
    sourceLiveSend: vi.fn().mockResolvedValue({ status: "delivered", sessionId: "ses_refresh", messageId: "msg_new" }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByText("旧原端消息");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "开始" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText("正在处理");
  await waitFor(() => expect(screen.queryByText(/已提交，等待原会话回读/)).toBeNull());
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  await screen.findByText("原端最终答复", {}, { timeout: 6000 });
  expect(read).toHaveBeenCalledTimes(3);
  expect(client.reply).not.toHaveBeenCalled();
});

it("releases a stalled read of the original OpenCode status without sending", async () => {
  vi.useFakeTimers();
  const client = { sourceLiveView: vi.fn(() => new Promise(() => {})) } as unknown as ReturnType<typeof createLocalSessionClient>;
  render(<SourceLiveStatus taskId="card" sessionId="opencode:ses_card" revision={1} client={client} onView={vi.fn()} resetKey={0} refreshKey={0} disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await act(async () => vi.advanceTimersByTime(10000));
  expect(screen.getByRole("alert").textContent).toContain("超时");
  expect((screen.getByRole("button", { name: "查看 OpenCode 原端" }) as HTMLButtonElement).disabled).toBe(false);
});

it("polls only an opened original session and pauses while the page is hidden", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: true });
  const client = { sourceLiveView: read } as unknown as ReturnType<typeof createLocalSessionClient>;
  render(<SourceLiveStatus taskId="card" sessionId="opencode:ses_card" revision={1} client={client} onView={vi.fn()} resetKey={0} refreshKey={0} disabled={false} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" })));
  expect(read).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  await act(async () => vi.advanceTimersByTime(6000));
  expect(read).toHaveBeenCalledTimes(1);
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  await act(async () => vi.advanceTimersByTime(3000));
  expect(read).toHaveBeenCalledTimes(2);
});

it("refreshes an idle original session so another IDE starting work is observed", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValue({ status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false });
  const client = { sourceLiveView: read } as unknown as ReturnType<typeof createLocalSessionClient>;
  render(<SourceLiveStatus taskId="card" sessionId="opencode:ses_card" revision={1} client={client} onView={vi.fn()} resetKey={0} refreshKey={0} disabled={false} />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" })));
  await act(async () => vi.advanceTimersByTime(10000));
  expect(read).toHaveBeenCalledTimes(2);
});

it("shows the original tool request and sends only an explicitly reviewed one-time decision", async () => {
  const client = clientFixture(), row = task("live-approval"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_approval";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_approval", tool: "opencode", replySupported: false };
  const token = "a".repeat(64);
  const approval = { id: "per_1", permission: "bash", patterns: ["git status"], command: "git status", details: '{"command":"git status"}',
    detailsTruncated: false, detailsIncomplete: false, canApprove: true, reviewToken: token };
  const answer = vi.fn().mockResolvedValue({ status: "delivered", sessionId: "ses_approval", permissionId: "per_1" });
  Object.assign(client, { draftScope: () => "approval-test", sourceLiveConfigured: () => true, sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [approval], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLivePermission: answer });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect((await screen.findByLabelText("拟执行命令")).textContent).toBe("git status");
  expect(answer).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "允许本次" }));
  await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
  expect(answer.mock.calls[0]![0]).toBe(row.id);
  expect(answer.mock.calls[0]![2]).toBe("per_1");
  expect(answer.mock.calls[0]![4]).toBe("once");
  expect(answer.mock.calls[0]![5]).toBe(token);
  await screen.findByText(/已发送本次允许/);
});

it("does not allow a truncated original approval or retry an unknown decision", async () => {
  const client = clientFixture(), row = task("live-approval-unknown"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_approval_unknown";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_approval_unknown", tool: "opencode", replySupported: false };
  const approval = { id: "per_2", permission: "edit", patterns: ["a.ts"], details: "部分差异",
    detailsTruncated: true, detailsIncomplete: false, canApprove: false, reviewToken: "b".repeat(64) };
  const answer = vi.fn().mockResolvedValue({ status: "unconfirmed", sessionId: "ses_approval_unknown", permissionId: "per_2" });
  Object.assign(client, { draftScope: () => "approval-test", sourceLiveConfigured: () => true, sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [approval], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLivePermission: answer });
  const rendered = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText(/部分差异/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "允许本次" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
  await screen.findByText(/结果待核验/);
  rendered.rerender(<TaskConversation {...handlers} task={undefined} presentation="panel" />);
  rendered.rerender(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  expect(await screen.findByText(/结果待核验/)).toBeTruthy();
  expect(answer).toHaveBeenCalledTimes(1);
});

it("does not submit an original approval when its receipt cannot be saved", async () => {
  const client = clientFixture(), row = task("live-approval-storage"), handlers = props(client);
  row.tool = "opencode"; row.sessionId = "opencode:ses_storage";
  row.session = { ...row.session!, id: row.sessionId, nativeId: "ses_storage", tool: "opencode", replySupported: false };
  const approval = { id: "per_storage", permission: "bash", patterns: [], command: "pwd", details: "pwd", detailsTruncated: false,
    detailsIncomplete: false, canApprove: true, reviewToken: "c".repeat(64) };
  const answer = vi.fn();
  Object.assign(client, { draftScope: () => "approval-storage", sourceLiveConfigured: () => true,
    sourceLiveModels: vi.fn().mockResolvedValue({ supported: false, models: [], note: "" }),
    sourceLiveView: vi.fn().mockResolvedValue({ status: "busy", messages: [], permissions: [approval], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] }), sourceLivePermission: answer });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  await screen.findByLabelText("拟执行命令");
  vi.spyOn(Object.getPrototypeOf(window.sessionStorage), "setItem").mockImplementation(() => { throw new Error("storage unavailable"); });
  fireEvent.click(screen.getByRole("button", { name: "允许本次" }));
  expect(await screen.findByText(/无法保存审批回执，本次未提交/)).toBeTruthy();
  expect(answer).not.toHaveBeenCalled();
});

it("stops waiting for a stalled original approval without resubmitting it", async () => {
  vi.useFakeTimers();
  const send = vi.fn(() => new Promise(() => {}));
  const client = { draftScope: () => "approval-timeout", sourceLivePermission: send } as unknown as ReturnType<typeof createLocalSessionClient>;
  const approval = { id: "per_wait", permission: "bash", patterns: [], command: "pwd", details: "pwd", detailsTruncated: false,
    detailsIncomplete: false, canApprove: true, reviewToken: "d".repeat(64) };
  render(<SourceLiveApprovalCard approval={approval} taskId="wait-task" sessionId="opencode:ses_wait" revision={1} client={client} disabled={false} refresh={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "允许本次" }));
  await act(async () => vi.advanceTimersByTime(15000));
  expect(screen.getByText(/审批结果待核验/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许本次" })).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it("does not offer approval decisions when an acknowledged original request reappears", () => {
  const send = vi.fn();
  const client = { draftScope: () => "approval-acknowledged", sourceLivePermission: send } as unknown as ReturnType<typeof createLocalSessionClient>;
  const approval = { id: "per_again", permission: "bash", patterns: [], command: "pwd", details: "pwd", detailsTruncated: false,
    detailsIncomplete: false, canApprove: true, reviewToken: "f".repeat(64), deliveryStatus: "acknowledged" as const };
  render(<SourceLiveApprovalCard approval={approval} taskId="card" sessionId="opencode:ses_wait" revision={1} client={client} disabled={false} refresh={vi.fn()} />);
  expect(screen.getByText(/已人工解除等待，审批结果仍不确定/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "允许本次" })).toBeNull();
  expect(screen.queryByRole("button", { name: "拒绝" })).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("restores the visible dialog position synchronously after showModal, including reopening a reading position", () => {
  // Closed dialogs have no scrollable layout. Model that boundary without
  // delivering ResizeObserver/animation frames that would hide a first-paint jump.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
    const box = this.querySelector<HTMLElement>(".kb-messages")!;
    let top = 0;
    Object.defineProperties(box, {
      clientHeight: { configurable: true, value: 200 },
      scrollHeight: { configurable: true, value: 1000 },
      scrollTop: { configurable: true, get: () => top, set: (value: number) => { top = Math.max(0, Math.min(800, value)); } },
    });
  };
  const client = clientFixture(), row = task("first-paint"), handlers = props(client);
  client.messages.mockImplementation(() => new Promise(() => {}));
  const view = render(<TaskConversation {...handlers} task={row} />);
  const box = () => view.container.querySelector<HTMLElement>(".kb-messages")!;
  expect(box().scrollTop).toBe(800);
  fireEvent.wheel(box(), { deltaY: -480 }); box().scrollTop = 320; fireEvent.scroll(box());
  view.rerender(<TaskConversation {...handlers} task={undefined} />);
  view.rerender(<TaskConversation {...handlers} task={row} />);
  expect(box().scrollTop).toBe(320);
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps source-session controls uniquely keyed while opening actions and switching tasks", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const client = clientFixture(), row = task("keyed-source"), handlers = props(client);
  render(<TaskConversation {...handlers} task={row} tasks={[row]} openTask={vi.fn()} presentation="panel" />);
  await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "快速切换任务" }));
  expect(screen.getByRole("dialog", { name: "快速切换任务" })).toBeTruthy();
  expect(error.mock.calls.some(call => call.some(arg => String(arg).includes("same key")))).toBe(false);
});

it.each(["dialog", "panel"] as const)("selects source models in %s without sending and preserves the draft", async presentation => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("model-source-" + presentation)} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "只准备下一轮，不自动发送" } });
  await screen.findByRole("combobox", { name: "本次回复模型" });
  fireEvent.keyDown(input, { key: "m", ctrlKey: true, shiftKey: true });
  fireEvent.click(await screen.findByRole("option", { name: "model-small model-small" }));
  expect((screen.getByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect(document.activeElement).toBe(input);
  expect((input as HTMLTextAreaElement).value).toBe("只准备下一轮，不自动发送");
  expect(client.reply).not.toHaveBeenCalled(); expect(handlers.close).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("stops an owned source reply with the %s shortcut without locking the draft or treating a stop request as completion", async presentation => {
  const client = clientFixture(), row = task("stop-source"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "source-stop-reply", sessionId: row.sessionId!, status: "running", answer: "partial", error: "", canStop: true };
  row.session = { ...row.session!, lastReply: receipt };
  let finish!: (value: ReplyReceipt) => void, receive!: (value: ReplyReceipt) => void;
  client.cancelReply.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { watchReceipt: vi.fn((_id, callback) => { receive = callback; return new Promise(() => {}); }) });
  handlers.changed.mockRejectedValue(Error("refresh unavailable"));
  render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "next draft" } });
  expect(fireEvent.keyDown(input, { key: ".", ctrlKey: true })).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "停止中…" }));
  expect(client.cancelReply).toHaveBeenCalledTimes(1);
  fireEvent.change(input, { target: { value: "keep editing while stopping" } });
  expect((input as HTMLTextAreaElement).disabled).toBe(false);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => finish({ ...receipt, stopRequested: true, canStop: false }));
  expect(screen.queryByText(/本轮已停止/)).toBeNull();
  expect((screen.getByRole("button", { name: "停止中…" }) as HTMLButtonElement).disabled).toBe(true);
  act(() => receive({ ...receipt, status: "cancelled", canStop: false, stopRequested: true }));
  await screen.findByText(/本轮已停止/);
  expect(screen.getByLabelText("本轮回复").textContent).toContain("部分回复");
  expect((input as HTMLTextAreaElement).value).toBe("keep editing while stopping");
  expect(client.reply).not.toHaveBeenCalled();
  expect(handlers.organize).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("requests interruption of the verified original Codex turn in %s without discarding the draft", async presentation => {
  const client = clientFixture(), row = task("codex-live-stop-" + presentation), handlers = props(client);
  row.session = { ...row.session!, status: "running", replyMode: "steer", liveTurnId: "turn-1", liveCanInterrupt: true };
  let finish!: (value: { taskId: string; sessionId: string; turnId: string; status: "requested" }) => void;
  const interrupt = vi.fn(() => new Promise<typeof finish extends (value: infer V) => void ? V : never>(resolve => { finish = resolve; }));
  Object.assign(client, { interruptCodexLive: interrupt });
  render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "保留下一轮草稿" } });
  expect(fireEvent.keyDown(input, { key: ".", ctrlKey: true })).toBe(false);
  expect(interrupt).toHaveBeenCalledOnce();
  expect(interrupt.mock.calls[0]).toEqual([row.id, row.revision, "turn-1", expect.any(AbortSignal)]);
  expect((screen.getByRole("button", { name: "停止中…" }) as HTMLButtonElement).disabled).toBe(true);
  expect((input as HTMLTextAreaElement).value).toBe("保留下一轮草稿");
  await act(async () => finish({ taskId: row.id, sessionId: row.sessionId!, turnId: "turn-1", status: "requested" }));
  await screen.findByText(/已请求原端停止/);
  expect(screen.queryByText(/本轮已停止/)).toBeNull();
  expect(client.reply).not.toHaveBeenCalled(); expect(handlers.organize).not.toHaveBeenCalled();
});

it("keeps an uncertain original stop scoped to its turn and never retries it automatically", async () => {
  const client = clientFixture(), first = task("codex-live-unknown"), second = task("codex-live-other"), handlers = props(client);
  first.session = { ...first.session!, status: "attention", liveTurnId: "turn-1", liveCanInterrupt: true, replySupported: false };
  const interrupt = vi.fn().mockRejectedValue(Error("连接中断"));
  Object.assign(client, { interruptCodexLive: interrupt });
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "停止原会话" }));
  await screen.findByText(/停止结果未确认/);
  expect(interrupt).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "再次请求停止" })).toBeTruthy();
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  expect(screen.queryByText(/停止结果未确认/)).toBeNull();
  expect(screen.queryByRole("button", { name: "停止原会话" })).toBeNull();
  expect(interrupt).toHaveBeenCalledOnce();
});

it("does not apply a late original-stop response to another conversation", async () => {
  const client = clientFixture(), first = task("codex-live-late"), second = task("codex-live-next"), handlers = props(client);
  first.session = { ...first.session!, status: "running", replyMode: "steer", liveTurnId: "turn-1", liveCanInterrupt: true };
  let finish!: (value: { taskId: string; sessionId: string; turnId: string; status: "requested" }) => void;
  const interrupt = vi.fn(() => new Promise<typeof finish extends (value: infer V) => void ? V : never>(resolve => { finish = resolve; }));
  Object.assign(client, { interruptCodexLive: interrupt });
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "停止原会话" }));
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "另一个任务的草稿" } });
  await act(async () => finish({ taskId: first.id, sessionId: first.sessionId!, turnId: "turn-1", status: "requested" }));
  expect(screen.queryByText(/已请求原端停止/)).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("另一个任务的草稿");
  expect(handlers.changed).not.toHaveBeenCalled();
});

it("routes the stop shortcut only to its focused conversation panel", async () => {
  const first = clientFixture(), second = clientFixture(), a = task("stop-scope-a"), b = task("stop-scope-b");
  for (const [client, row] of [[first, a], [second, b]] as const) {
    row.session = { ...row.session!, lastReply: { id: "reply-" + row.id, sessionId: row.sessionId!, status: "running", answer: "", error: "", canStop: true } };
    client.cancelReply.mockImplementation(() => new Promise(() => {}));
    Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  }
  render(<><TaskConversation {...props(first)} task={a} presentation="panel" /><TaskConversation {...props(second)} task={b} presentation="panel" /></>);
  const panels = screen.getAllByRole("region", { name: "任务对话" });
  const input = await within(panels[1]!).findByRole("textbox", { name: "补充需求" });
  input.focus(); fireEvent.keyDown(input, { key: ".", metaKey: true });
  expect(second.cancelReply).toHaveBeenCalledExactlyOnceWith("reply-" + b.id);
  expect(first.cancelReply).not.toHaveBeenCalled();
  expect(within(panels[0]!).getByRole("button", { name: "停止回复" })).toBeTruthy();
  expect(document.activeElement).toBe(input);
});

it("offers read-only verification for an invalid stop receipt and never resends the stop automatically", async () => {
  const client = clientFixture(), row = task("stop-verify"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "stop-verify-reply", sessionId: row.sessionId!, status: "running", answer: "", error: "", canStop: true };
  row.session = { ...row.session!, lastReply: receipt };
  Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  client.cancelReply.mockResolvedValue({ ...receipt, id: "wrong-round", status: "cancelled" });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "停止回复" }));
  await screen.findByText(/停止回执与当前轮次不一致/);
  expect(screen.queryByText(/本轮已停止/)).toBeNull();
  client.receipt.mockResolvedValue({ ...receipt, status: "completed", answer: "finished before stop", canStop: false });
  fireEvent.click(screen.getByRole("button", { name: "核验本轮状态" }));
  await screen.findByText("原会话已返回");
  expect(screen.queryByText(/本轮已停止/)).toBeNull();
  expect(client.cancelReply).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps a late stop response scoped to the original card and hides stopping for external owners", async () => {
  const client = clientFixture(), first = task("stop-first"), second = task("external-owner"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "stop-first-reply", sessionId: first.sessionId!, status: "running", answer: "", error: "", canStop: true };
  first.session = { ...first.session!, lastReply: receipt };
  second.session = { ...second.session!, lastReply: { ...receipt, id: "foreign-reply", sessionId: second.sessionId!, canStop: false, mode: "steer" } };
  let finish!: (value: ReplyReceipt) => void;
  client.cancelReply.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.click(await screen.findByRole("button", { name: "停止回复" }));
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  const input = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "second draft" } });
  expect(screen.queryByRole("button", { name: "停止回复" })).toBeNull();
  await act(async () => finish({ ...receipt, status: "cancelled", canStop: false }));
  expect(screen.queryByText(/本轮已停止/)).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("second draft");
  expect(handlers.changed).not.toHaveBeenCalled();
  view.rerender(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await screen.findByText(/本轮已停止/);
});

it("streams the original reply in place, preserves drafts and yields to the matching native history", async () => {
  const client = clientFixture(), row = task("stream-original"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "stream-reply", sessionId: row.sessionId!, status: "running", answer: "", error: "", startedAt: "2026-10-27T10:00:00Z" };
  row.session = { ...row.session!, lastReply: receipt };
  let receive!: (value: ReplyReceipt) => void, history!: (value: LocalMessages) => void;
  Object.assign(client, {
    watchReceipt: vi.fn((_id, callback) => { receive = callback; return new Promise(() => {}); }),
    watchMessages: vi.fn((_id, callback) => { history = callback; callback(details(row.sessionId!)); return new Promise(() => {}); }),
  });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "next prompt" } });
  await waitFor(() => expect(receive).toBeTypeOf("function"));
  act(() => receive({ ...receipt, answer: "Live partial" }));
  await waitFor(() => expect(screen.getByLabelText("本轮回复").textContent).toContain("Live partial"));
  const surface = screen.getByLabelText("本轮回复");
  act(() => receive({ ...receipt, answer: "Live complete" }));
  expect(screen.getByLabelText("本轮回复")).toBe(surface);
  expect((input as HTMLTextAreaElement).value).toBe("next prompt");
  // A matching old message is not evidence this new turn reached native history.
  act(() => history({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "Live complete", timestamp: "2026-10-26T10:00:00Z" }] }));
  expect(screen.getByLabelText("本轮回复")).toBe(surface);
  act(() => history({ ...details(row.sessionId!), messages: [
    { role: "assistant", text: "Live complete", timestamp: "invalid" },
    { role: "user", text: "Live complete", timestamp: "2026-10-28T10:00:00Z" },
  ] }));
  expect(screen.getByLabelText("本轮回复")).toBe(surface);
  act(() => receive({ ...receipt, status: "completed", answer: "Live complete" }));
  await waitFor(() => expect(handlers.changed).toHaveBeenCalledOnce());
  act(() => history({ ...details(row.sessionId!), messages: [
    { role: "assistant", text: "Live complete", timestamp: "2026-10-27T10:00:01Z" },
    { role: "assistant", text: " Live complete ", timestamp: "2026-10-26T10:00:00Z" },
  ] }));
  await waitFor(() => expect(screen.queryByLabelText("本轮回复")).toBeNull());
  expect(client.reply).not.toHaveBeenCalled();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("next prompt");
});

it.each(["dialog", "panel"] as const)("copies the current source reply while it is streaming in %s", async presentation => {
  const client = clientFixture(), row = task("copy-stream-" + presentation), handlers = props(client);
  const receipt: ReplyReceipt = { id: "copy-stream-reply", sessionId: row.sessionId!, status: "running", answer: "部分内容", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  let receive!: (value: ReplyReceipt) => void;
  Object.assign(client, { watchReceipt: vi.fn((_id, callback) => { receive = callback; return new Promise(() => {}); }) });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  const response = await screen.findByLabelText("本轮回复");
  act(() => receive({ ...receipt, answer: "部分内容 + 最新内容" }));
  fireEvent.click(within(response).getByRole("button", { name: "复制回复" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("部分内容 + 最新内容"));
  expect(await within(response).findByText("已复制")).toBeTruthy();
  expect(client.reply).not.toHaveBeenCalled();
});

it("warns when a source reply preview and its copy omit earlier content", async () => {
  const client = clientFixture(), row = task("truncated-source"), handlers = props(client);
  const receipt = { id: "truncated-reply", sessionId: row.sessionId!, status: "running", answer: "末尾内容",
    answerTruncated: true, error: "" } as ReplyReceipt;
  row.session = { ...row.session!, lastReply: receipt };
  Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const response = await screen.findByLabelText("本轮回复");
  expect(within(response).getByText(/仅显示回复末尾/)).toBeTruthy();
  expect(within(response).getByRole("button", { name: "复制回复末尾" })).toBeTruthy();
  const input = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.keyDown(input, { key: "k", ctrlKey: true, shiftKey: true });
  const search = await screen.findByRole("combobox", { name: "查找对话操作" });
  fireEvent.change(search, { target: { value: "复制回复" } });
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("末尾内容"));
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("copies the latest visible reply through the keyboard action menu in %s", async presentation => {
  const client = clientFixture(), row = task("copy-action-" + presentation), handlers = props(client);
  const receipt: ReplyReceipt = { id: "copy-action-reply", sessionId: row.sessionId!, status: "running", answer: "最新流式回复", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "仍未发送的草稿" } });
  await screen.findByLabelText("本轮回复");
  fireEvent.keyDown(input, { key: "k", ctrlKey: true, shiftKey: true });
  const search = await screen.findByRole("combobox", { name: "查找对话操作" });
  fireEvent.change(search, { target: { value: "复制回复" } });
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: "Enter" });
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("最新流式回复"));
  expect((input as HTMLTextAreaElement).value).toBe("仍未发送的草稿");
  expect(client.reply).not.toHaveBeenCalled();
});

it("reports clipboard failure without resending or clearing the draft", async () => {
  const client = clientFixture(), row = task("copy-error"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "copy-error-reply", sessionId: row.sessionId!, status: "running", answer: "部分回复", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  Object.assign(client, { watchReceipt: vi.fn(() => new Promise(() => {})) });
  const writeText = vi.fn(async () => { throw Error("denied"); });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "保留草稿" } });
  fireEvent.click(within(await screen.findByLabelText("本轮回复")).getByRole("button", { name: "复制回复" }));
  expect(await screen.findByText("复制失败，请手动选择")).toBeTruthy();
  expect(writeText).toHaveBeenCalledTimes(1);
  expect((input as HTMLTextAreaElement).value).toBe("保留草稿");
  expect(client.reply).not.toHaveBeenCalled();
});

it("rejects wrong-session and late receipt events when switching cards", async () => {
  const client = clientFixture(), first = task("stream-first"), second = task("stream-second"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "stream-first-reply", sessionId: first.sessionId!, status: "running", answer: "", error: "" };
  first.session = { ...first.session!, lastReply: receipt };
  let receive!: (value: ReplyReceipt) => void, signal!: AbortSignal;
  Object.assign(client, { watchReceipt: vi.fn((_id, callback, abortSignal) => { receive = callback; signal = abortSignal; return new Promise(() => {}); }) });
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await waitFor(() => expect(receive).toBeTypeOf("function"));
  act(() => receive({ ...receipt, sessionId: second.sessionId!, answer: "WRONG_SESSION" }));
  expect(screen.queryByText("WRONG_SESSION")).toBeNull();
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  expect(signal.aborted).toBe(true);
  act(() => receive({ ...receipt, answer: "LATE_FIRST_REPLY" }));
  expect(screen.queryByText("LATE_FIRST_REPLY")).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
});

it("falls back to receipt reads after stream loss without replaying a reply", async () => {
  const client = clientFixture(), row = task("stream-fallback"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "fallback-reply", sessionId: row.sessionId!, status: "running", answer: "", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  Object.assign(client, { watchReceipt: vi.fn().mockRejectedValue(Error("offline")) });
  client.receipt.mockResolvedValue({ ...receipt, status: "unconfirmed", answer: "Partial only", error: "lost exit receipt" });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await waitFor(() => expect(screen.getByLabelText("本轮回复").textContent).toContain("Partial only"));
  expect(screen.getByLabelText("本轮回复").textContent).toContain("结果待核验");
  expect(screen.getByText(/原任务可能仍在执行/).textContent).toContain("不会继承原会话");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(client.receipt).toHaveBeenCalledWith(receipt.id, expect.any(AbortSignal));
  expect(client.reply).not.toHaveBeenCalled();
});

it("checks a stalled original reply without resending or losing the next draft", async () => {
  const timeout = vi.spyOn(globalThis, "setTimeout");
  const client = clientFixture(), row = task("receipt-stall"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "receipt-stall-reply", sessionId: row.sessionId!, status: "running", answer: "初始", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  let receive!: (value: ReplyReceipt) => void, streamSignal!: AbortSignal, activity!: () => void;
  Object.assign(client, { watchReceipt: vi.fn((_id, callback, signal, onActivity) => { receive = callback; streamSignal = signal; activity = onActivity; return new Promise(() => {}); }) });
  client.receipt.mockResolvedValue({ ...receipt, answer: "核验后的回复" });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留下一轮草稿" } });
  const initial = timeout.mock.calls.filter(([, delay]) => delay === 30000).length;
  act(() => activity());
  expect(timeout.mock.calls.filter(([, delay]) => delay === 30000).length).toBe(initial + 1);
  const watchdog = timeout.mock.calls.findLast(([, delay]) => delay === 30000)?.[0] as (() => void) | undefined;
  expect(watchdog).toBeDefined();
  act(() => watchdog!());
  expect(streamSignal.aborted).toBe(true);
  await waitFor(() => expect(client.receipt).toHaveBeenCalledTimes(1));
  expect((client.receipt.mock.calls[0]![1] as AbortSignal).aborted).toBe(false);
  await waitFor(() => expect(screen.getByLabelText("本轮回复").textContent).toContain("核验后的回复"));
  act(() => receive({ ...receipt, answer: "旧流迟到的内容" }));
  expect(screen.getByLabelText("本轮回复").textContent).not.toContain("旧流迟到的内容");
  expect(input.value).toBe("保留下一轮草稿"); expect(client.reply).not.toHaveBeenCalled();
});

it("refreshes the original reply after returning from the background even when the old read never settles", async () => {
  const client = clientFixture(), row = task("receipt-resume"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "receipt-resume-reply", sessionId: row.sessionId!, status: "running", answer: "", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  let finishOld!: (value: ReplyReceipt) => void, finishCurrent!: (value: ReplyReceipt) => void;
  Object.assign(client, { watchReceipt: vi.fn().mockRejectedValue(Error("stream offline")) });
  client.receipt.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishCurrent = resolve; }));
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await waitFor(() => expect(client.receipt).toHaveBeenCalledTimes(1));
  const oldSignal = client.receipt.mock.calls[0]![1] as AbortSignal;
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "未发的下一轮草稿" } });
  act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange")); });
  expect(oldSignal.aborted).toBe(true);
  act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: false }); document.dispatchEvent(new Event("visibilitychange")); });
  await waitFor(() => expect(client.receipt).toHaveBeenCalledTimes(2));
  await act(async () => finishOld({ ...receipt, answer: "旧回复" }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 2100)); });
  expect(client.receipt).toHaveBeenCalledTimes(2);
  await act(async () => finishCurrent({ ...receipt, answer: "最新回复" }));
  expect(screen.getByLabelText("本轮回复").textContent).toContain("最新回复");
  expect(input.value).toBe("未发的下一轮草稿");
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["history", "receipt"] as const)("recovers a stalled %s read without applying its late result or resending", async kind => {
  const timeout = vi.spyOn(globalThis, "setTimeout"), interval = vi.spyOn(globalThis, "setInterval");
  const client = clientFixture(), row = task("read-stall-" + kind), handlers = props(client);
  const receipt: ReplyReceipt = { id: "read-stall-reply", sessionId: row.sessionId!, status: "running", answer: "初始", error: "" };
  let resolveOld!: (value: any) => void;
  const old = new Promise(resolve => { resolveOld = resolve; });
  if (kind === "receipt") {
    row.session = { ...row.session!, lastReply: receipt };
    Object.assign(client, { watchReceipt: vi.fn().mockRejectedValue(Error("offline")) });
    client.receipt.mockImplementationOnce(() => old).mockResolvedValue({ ...receipt, answer: "新回执" });
  } else {
    Object.assign(client, { watchMessages: vi.fn().mockRejectedValue(Error("offline")) });
    client.messages.mockImplementationOnce(() => old).mockResolvedValue({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "新历史" }] });
  }
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留草稿" } });
  const read = kind === "receipt" ? client.receipt : client.messages;
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  const oldSignal = read.mock.calls[0]![1] as AbortSignal;
  const expiry = timeout.mock.calls.findLast(([, delay]) => delay === 15000)?.[0] as (() => void) | undefined;
  expect(expiry).toBeDefined(); act(() => expiry!());
  expect(oldSignal.aborted).toBe(true);
  if (kind === "history") expect(screen.getByRole("alert").textContent).toContain("原会话读取超时，正在继续核验");
  const tick = interval.mock.calls.findLast(([, delay]) => delay === (kind === "receipt" ? 2000 : 5000))?.[0] as (() => void) | undefined;
  expect(tick).toBeDefined(); act(() => tick!());
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await screen.findByText(kind === "receipt" ? "新回执" : "新历史");
  if (kind === "history") expect(screen.queryByText(/原会话读取超时，正在继续核验/)).toBeNull();
  await act(async () => resolveOld(kind === "receipt" ? { ...receipt, answer: "过期回执" } : { ...details(row.sessionId!), messages: [{ role: "assistant", text: "过期历史" }] }));
  expect(screen.queryByText(kind === "receipt" ? "过期回执" : "过期历史")).toBeNull();
  expect(input.value).toBe("保留草稿"); expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("keeps IME confirmation and Escape inside the %s source composer", async presentation => {
  const client = clientFixture(), row = task("ime-" + presentation), handlers = props(client), openTask = vi.fn();
  client.reply.mockResolvedValue({ id: "synthetic-reply", sessionId: row.sessionId, status: "completed", answer: "", error: "" });
  render(<TaskConversation {...handlers} task={row} presentation={presentation} openTask={openTask} tasks={[row]} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "中文草稿" } });
  fireEvent.compositionStart(input);
  for (const event of [{ key: "Enter" }, { key: "Escape" }, { key: "k", ctrlKey: true }]) fireEvent.keyDown(input, event);
  expect(client.reply).not.toHaveBeenCalled(); expect(handlers.close).not.toHaveBeenCalled();
  expect(screen.queryByRole("combobox", { name: "搜索并切换任务" })).toBeNull();
  fireEvent.compositionEnd(input);
  // Safari may end composition before its confirming keydown, with only 229 set.
  for (const event of [{ key: "Enter" }, { key: "Escape" }, { key: "k", ctrlKey: true }]) fireEvent.keyDown(input, { ...event, keyCode: 229 });
  expect(client.reply).not.toHaveBeenCalled(); expect(handlers.close).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toBe("中文草稿");
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true }); expect(client.reply).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(client.reply).toHaveBeenCalledOnce());
  fireEvent.keyDown(input, { key: "Escape" }); expect(handlers.close).toHaveBeenCalledOnce();
});

it.each(["dialog", "panel"] as const)("quick-opens original-session files read-only in %s without sending messages", async presentation => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  const client = clientFixture(), row = task("source-files-" + presentation), handlers = props(client);
  render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  await screen.findByText(`history-${row.sessionId}`);
  expect(client.sourceProjectFiles).not.toHaveBeenCalled();
  const composer = screen.getByRole("textbox", { name: "补充需求" }); composer.focus();
  fireEvent.change(composer, { target: { value: "keep typing" } });
  fireEvent.keyDown(composer, { key: "p", ctrlKey: true });
  const search = screen.getByRole("combobox", { name: "查找要打开的文件" });
  expect(document.activeElement).toBe(search);
  expect(fireEvent.keyDown(search, { key: "p", ctrlKey: true, repeat: true })).toBe(false);
  fireEvent.change(search, { target: { value: "main.ts:2:1" } });
  await screen.findByRole("option", { name: "src/main.ts" });
  expect(client.sourceProjectFiles).toHaveBeenCalledWith(row.id, "main.ts", expect.any(AbortSignal));
  fireEvent.keyDown(search, { key: "Enter" });
  await screen.findByRole("textbox", { name: "文件内容 src/main.ts" });
  expect(client.projectReference).toHaveBeenCalledWith(row.id, "src%2Fmain.ts:2:1", undefined, expect.any(AbortSignal), "original");
  expect(screen.queryByRole("button", { name: "保存文件" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "关闭文件查看" }));
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: "Escape" });
  expect(document.activeElement).toBe(composer);
  expect((composer as HTMLTextAreaElement).value).toBe("keep typing");
  expect(client.reply).not.toHaveBeenCalled(); expect(handlers.close).not.toHaveBeenCalled();
});

it("navigates to a branch inside the same Newma panel without changing its host envelope", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  const hash = "#task=task-first-123&request=req-first-123";
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789" + hash);
  client.branchOptions.mockResolvedValue({ supported: true, revision: 1, existingTaskId: "task-branch-123" } as any);
  render(<LocalConversationPage />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  fireEvent.click(screen.getByRole("button", { name: "会话设置" }));
  fireEvent.click(screen.getByText("在看板中分支续聊"));
  fireEvent.click(await screen.findByRole("button", { name: "打开已有分支" }));
  await screen.findByText("history-codex:task-branch-123");
  expect(window.location.hash).toBe(hash);
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: parent as unknown as Window,
    origin: "http://127.0.0.1:8789", data: { type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1",
      taskId: "task-first-123", requestId: "req-first-123", visible: false } })));
  expect(screen.queryByRole("textbox", { name: "补充需求" })).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
});

it("refreshes the selected panel promptly on task updates and ignores the old stream after switching", async () => {
  const client = clientFixture();
  const watchers: { id: string; receive: (row: BoardTask) => void; signal: AbortSignal }[] = [];
  const watchTask = vi.fn((id: string, receive: (row: BoardTask) => void, signal: AbortSignal) => {
    watchers.push({ id, receive, signal }); return new Promise<void>(() => {});
  });
  Object.assign(client, { watchTask }); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-live-first");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-live-first");
  await waitFor(() => expect(watchers).toHaveLength(1));
  const initialCalls = client.task.mock.calls.length;
  const updated = { ...task("task-live-first"), title: "实时任务已更新", revision: 2 };
  client.task.mockResolvedValueOnce(updated);
  act(() => watchers[0]!.receive(updated));
  await screen.findByText("实时任务已更新");
  expect(client.task.mock.calls.length).toBe(initialCalls + 1);
  act(() => watchers[0]!.receive(updated));
  expect(client.task.mock.calls.length).toBe(initialCalls + 1);
  window.location.hash = "#task=task-live-second";
  await screen.findByText("history-codex:task-live-second");
  await waitFor(() => expect(watchers).toHaveLength(2));
  expect(watchers[0]!.signal.aborted).toBe(true);
  const callsAfterSwitch = client.task.mock.calls.length;
  act(() => watchers[0]!.receive({ ...updated, revision: 3 }));
  expect(client.task.mock.calls.length).toBe(callsAfterSwitch);
  expect(screen.queryByText("实时任务已更新")).toBeNull();
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("coalesces task updates while a selected task read is pending", async () => {
  const client = clientFixture();
  let receive!: (row: BoardTask) => void, finish!: (row: BoardTask) => void;
  Object.assign(client, { watchTask: vi.fn((_id, callback) => { receive = callback; return new Promise<void>(() => {}); }) });
  client.task.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-coalesce");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(receive).toBeTypeOf("function"));
  act(() => { receive({ ...task("task-coalesce"), revision: 2 }); receive({ ...task("task-coalesce"), revision: 3 }); });
  expect(client.task).toHaveBeenCalledTimes(1);
  await act(async () => finish(task("task-coalesce")));
  await waitFor(() => expect(client.task).toHaveBeenCalledTimes(2));
  expect(client.reply).not.toHaveBeenCalled();
});

it("avoids polling after a live task update but resumes when the stream disconnects", async () => {
  const client = clientFixture(), intervals = vi.spyOn(window, "setInterval");
  let receive!: (row: BoardTask) => void, fail!: (error: Error) => void;
  Object.assign(client, { watchTask: vi.fn((_id, callback) => { receive = callback; return new Promise<void>((_, reject) => { fail = reject; }); }) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-live-poll");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-live-poll");
  await waitFor(() => expect(receive).toBeTypeOf("function"));
  const baseline = client.task.mock.calls.length;
  act(() => receive({ ...task("task-live-poll"), revision: 2 }));
  await waitFor(() => expect(client.task.mock.calls.length).toBe(baseline + 1));
  const tick = intervals.mock.calls.find(call => call[1] === 10000)![0] as () => void;
  await act(async () => { await Promise.resolve(); });
  act(() => { for (let i = 0; i < 10; i++) tick(); });
  expect(client.task.mock.calls.length).toBe(baseline + 1);
  await act(async () => fail(Error("disconnected")));
  act(() => tick());
  await waitFor(() => expect(client.task.mock.calls.length).toBe(baseline + 2));
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("keeps polling if a live stream notification could not be read back", async () => {
  const client = clientFixture(), intervals = vi.spyOn(window, "setInterval");
  let receive!: (row: BoardTask) => void;
  Object.assign(client, { watchTask: vi.fn((_id, callback) => { receive = callback; return new Promise<void>(() => {}); }) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-live-read-failed");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-live-read-failed");
  client.task.mockRejectedValueOnce(Object.assign(Error("read unavailable"), { status: 503 }));
  act(() => receive({ ...task("task-live-read-failed"), revision: 2 }));
  await screen.findByText(/任务状态待刷新/);
  const before = client.task.mock.calls.length;
  const tick = intervals.mock.calls.find(call => call[1] === 10000)![0] as () => void;
  act(() => tick());
  await waitFor(() => expect(client.task.mock.calls.length).toBe(before + 1));
  await waitFor(() => expect(screen.queryByText(/任务状态待刷新/)).toBeNull());
  expect(client.reply).not.toHaveBeenCalled();
});

it("reconnects the selected task stream after a read-only failure", async () => {
  const client = clientFixture(), timeouts = vi.spyOn(window, "setTimeout");
  const watchers: { signal: AbortSignal; receive: (row: BoardTask) => void }[] = [];
  const watchTask = vi.fn((_id: string, receive: (row: BoardTask) => void, signal: AbortSignal) => {
    watchers.push({ receive, signal });
    return watchers.length === 1 ? Promise.reject(Error("unavailable")) : new Promise<void>(() => {});
  });
  Object.assign(client, { watchTask }); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-reconnect");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-reconnect");
  await waitFor(() => expect(watchers[0]!.signal.aborted).toBe(true));
  expect(watchTask).toHaveBeenCalledTimes(1);
  const retry = timeouts.mock.calls.filter(call => call[1] === 30000).at(-1)![0] as () => void;
  act(() => retry());
  await waitFor(() => expect(watchTask).toHaveBeenCalledTimes(2));
  expect(watchers[0]!.signal.aborted).toBe(true);
  const row = { ...task("task-reconnect"), title: "连接恢复", revision: 2 };
  client.task.mockResolvedValueOnce(row);
  act(() => watchers[1]!.receive(row));
  await screen.findByText("连接恢复");
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("pauses the selected stream while the browser is hidden and reconnects when visible", async () => {
  const client = clientFixture();
  const signals: AbortSignal[] = [];
  Object.assign(client, { watchTask: vi.fn((_id: string, _receive: unknown, signal: AbortSignal) => {
    signals.push(signal); return new Promise<void>(() => {});
  }) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-visible-stream");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-visible-stream");
  await waitFor(() => expect(signals).toHaveLength(1));
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(signals[0]!.aborted).toBe(true);
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  await waitFor(() => expect(signals).toHaveLength(2));
  expect(client.reply).not.toHaveBeenCalled();
});

it("reconnects a stalled stream and ignores its late event", async () => {
  const client = clientFixture(), timeouts = vi.spyOn(window, "setTimeout"), intervals = vi.spyOn(window, "setInterval");
  const streams: { signal: AbortSignal; receive: (row: BoardTask) => void; activity: () => void }[] = [];
  const watchTask = vi.fn((_id: string, receive: (row: BoardTask) => void, signal: AbortSignal, activity: () => void) => {
    streams.push({ signal, receive, activity }); return new Promise<void>(() => {});
  });
  Object.assign(client, { watchTask }); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-stalled");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-stalled");
  await waitFor(() => expect(streams).toHaveLength(1));
  const initial = client.task.mock.calls.length;
  act(() => streams[0]!.receive({ ...task("task-stalled"), revision: 2 }));
  await waitFor(() => expect(client.task.mock.calls.length).toBe(initial + 1));
  act(() => streams[0]!.activity());
  const watchdog = timeouts.mock.calls.filter(call => call[1] === 30000).at(-1)![0] as () => void;
  act(() => watchdog());
  expect(streams[0]!.signal.aborted).toBe(true);
  const tick = intervals.mock.calls.find(call => call[1] === 10000)![0] as () => void;
  await act(async () => { await Promise.resolve(); });
  act(() => tick());
  await waitFor(() => expect(client.task.mock.calls.length).toBe(initial + 2));
  const retry = timeouts.mock.calls.filter(call => call[1] === 30000).at(-1)![0] as () => void;
  act(() => retry());
  await waitFor(() => expect(streams).toHaveLength(2));
  const before = client.task.mock.calls.length;
  act(() => streams[0]!.receive({ ...task("task-stalled"), revision: 99 }));
  expect(client.task.mock.calls.length).toBe(before);
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("does not reconnect an old task after switching cards", async () => {
  const client = clientFixture(), timeouts = vi.spyOn(window, "setTimeout");
  const signals: AbortSignal[] = [];
  const watchTask = vi.fn((_id: string, _receive: unknown, signal: AbortSignal) => {
    signals.push(signal); return signals.length === 1 ? Promise.reject(Error("unavailable")) : new Promise<void>(() => {});
  });
  Object.assign(client, { watchTask }); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-retry-old");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-retry-old");
  await waitFor(() => expect(signals[0]!.aborted).toBe(true));
  const oldRetry = timeouts.mock.calls.filter(call => call[1] === 30000).at(-1)![0] as () => void;
  act(() => { window.location.hash = "#task=task-retry-new"; });
  await screen.findByText("history-codex:task-retry-new");
  await waitFor(() => expect(watchTask).toHaveBeenCalledTimes(2));
  act(() => oldRetry());
  expect(watchTask).toHaveBeenCalledTimes(2);
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps the read-only refresh available when the task event stream fails", async () => {
  const client = clientFixture();
  const intervals = vi.spyOn(window, "setInterval");
  Object.assign(client, { watchTask: vi.fn().mockRejectedValue(Error("unavailable")) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-offline-stream");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-offline-stream");
  const before = client.task.mock.calls.length;
  const tick = intervals.mock.calls.find(call => call[1] === 10000)?.[0];
  expect(typeof tick).toBe("function");
  act(() => (tick as () => void)());
  await waitFor(() => expect(client.task.mock.calls.length).toBe(before + 1));
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("does not abort an in-flight task read on the automatic polling tick", async () => {
  const client = clientFixture();
  const intervals = vi.spyOn(window, "setInterval");
  let finish!: (row: BoardTask) => void;
  client.task.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { watchTask: vi.fn().mockRejectedValue(Error("unavailable")) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-slow-read");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(client.task).toHaveBeenCalledTimes(1));
  const signal = client.task.mock.calls[0]![1] as AbortSignal;
  const tick = intervals.mock.calls.find(call => call[1] === 10000)?.[0];
  expect(typeof tick).toBe("function");
  act(() => (tick as () => void)());
  expect(signal.aborted).toBe(false);
  expect(client.task).toHaveBeenCalledTimes(1);
  await act(async () => finish(task("task-slow-read")));
  await screen.findByText("history-codex:task-slow-read");
});

it("times out a stalled task read without losing the draft and ignores its late result", async () => {
  const client = clientFixture(), timeouts = vi.spyOn(window, "setTimeout");
  let finish!: (row: BoardTask) => void;
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-timeout");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-timeout");
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留草稿" } });
  client.task.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  const signal = client.task.mock.calls.at(-1)![1] as AbortSignal;
  const timeout = timeouts.mock.calls.filter(call => call[1] === 20000).at(-1)?.[0] as (() => void) | undefined;
  expect(timeout).toBeTypeOf("function");
  await act(async () => timeout!());
  expect(signal.aborted).toBe(true);
  await screen.findByText(/任务读取超时/);
  expect(screen.getByText("history-codex:task-timeout")).toBeTruthy();
  expect(input.value).toBe("保留草稿");
  await act(async () => finish({ ...task("task-timeout"), title: "不应显示的过期读取" }));
  expect(screen.queryByText("不应显示的过期读取")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(screen.queryByText(/任务读取超时/)).toBeNull());
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("ignores a timed-out read from the previous card after a switch", async () => {
  const client = clientFixture(), timeouts = vi.spyOn(window, "setTimeout");
  client.task.mockImplementationOnce(() => new Promise(() => {}));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=timeout-old");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await waitFor(() => expect(client.task).toHaveBeenCalledTimes(1));
  const oldTimeout = timeouts.mock.calls.filter(call => call[1] === 20000).at(-1)![0] as () => void;
  act(() => { window.location.hash = "#task=timeout-new"; });
  await screen.findByText("history-codex:timeout-new");
  await act(async () => oldTimeout());
  expect(screen.queryByText(/任务读取超时/)).toBeNull();
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("waits until an explicit task change is confirmed before automatic refresh", async () => {
  const client = clientFixture();
  const intervals = vi.spyOn(window, "setInterval");
  let finish!: (result: { changed: BoardTask[]; skipped: never[] }) => void;
  client.changeTasks.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  Object.assign(client, { watchTask: vi.fn().mockRejectedValue(Error("unavailable")) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-pending-write");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-pending-write");
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
  expect(client.changeTasks).toHaveBeenCalledOnce();
  const before = client.task.mock.calls.length;
  const tick = intervals.mock.calls.find(call => call[1] === 10000)?.[0];
  act(() => (tick as () => void)());
  expect(client.task.mock.calls.length).toBe(before);
  await act(async () => finish({ changed: [], skipped: [] }));
  await waitFor(() => expect(client.task.mock.calls.length).toBe(before + 1));
  expect(client.changeTasks).toHaveBeenCalledOnce();
});

it("defers a real-time task event until an in-flight task change finishes", async () => {
  const client = clientFixture();
  let receive!: (row: BoardTask) => void, changeDone!: (result: { changed: BoardTask[]; skipped: never[] }) => void;
  Object.assign(client, { watchTask: vi.fn((_id, callback) => { receive = callback; return new Promise<void>(() => {}); }) });
  client.changeTasks.mockImplementation(() => new Promise(resolve => { changeDone = resolve; }));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-stream-write");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-stream-write");
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
  const before = client.task.mock.calls.length;
  act(() => receive({ ...task("task-stream-write"), revision: 2 }));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 150)); });
  expect(client.task.mock.calls.length).toBe(before);
  await act(async () => changeDone({ changed: [], skipped: [] }));
  await waitFor(() => expect(client.task.mock.calls.length).toBeGreaterThan(before));
  expect(client.changeTasks).toHaveBeenCalledOnce(); expect(client.reply).not.toHaveBeenCalled();
});

it("ignores an older read that finishes during a task state change", async () => {
  const client = clientFixture();
  let readDone!: (row: BoardTask) => void, changeDone!: (result: { changed: BoardTask[]; skipped: never[] }) => void;
  client.changeTasks.mockImplementation(() => new Promise(resolve => { changeDone = resolve; }));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-write-race");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-write-race");
  client.task.mockImplementationOnce(() => new Promise(resolve => { readDone = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
  await act(async () => readDone({ ...task("task-write-race"), title: "过期读取不应显示" }));
  expect(screen.queryByText("过期读取不应显示")).toBeNull();
  await act(async () => changeDone({ changed: [], skipped: [] }));
  expect(client.changeTasks).toHaveBeenCalledOnce();
});

it("loads the new card after switching while the previous card is being updated", async () => {
  const client = clientFixture();
  let changeDone!: (result: { changed: BoardTask[]; skipped: never[] }) => void;
  client.changeTasks.mockImplementation(() => new Promise(resolve => { changeDone = resolve; }));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-write-old");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-write-old");
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
  act(() => { window.location.hash = "#task=task-write-new"; });
  await waitFor(() => expect(window.location.hash).toBe("#task=task-write-new"));
  await act(async () => changeDone({ changed: [], skipped: [] }));
  await screen.findByText("history-codex:task-write-new");
  expect(client.changeTasks).toHaveBeenCalledOnce(); expect(client.reply).not.toHaveBeenCalled();
});

it("keeps an unconfirmed task change unavailable until a read verifies it", async () => {
  const client = clientFixture();
  client.changeTasks.mockRejectedValue(Error("结果未确认"));
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-unconfirmed-write");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-unconfirmed-write");
  fireEvent.click(screen.getByRole("button", { name: "快捷操作" }));
  fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
  await screen.findByText(/结果未确认；请刷新核验，不自动重试/);
  expect(client.changeTasks).toHaveBeenCalledOnce();
  expect((screen.getByRole("button", { name: "确认完成" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect((screen.getByRole("button", { name: "确认完成" }) as HTMLButtonElement).disabled).toBe(false));
  expect(client.changeTasks).toHaveBeenCalledOnce();
});

it("dialog and inline presentation share drafts and the same reply path", async () => {
  const client = clientFixture(), row = task("task-first-123"), handlers = props(client);
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "keep this draft" } });
  view.rerender(<TaskConversation {...handlers} task={row} presentation="dialog" />);
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("keep this draft");
  expect(client.messages).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps panel history and editable drafts through temporary reads, but suspends sends and branch creation", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  client.branchOptions.mockResolvedValue({ supported: true, revision: 1, targetId: "sample", targetLabel: "synthetic" } as any);
  Object.assign(client, { createBranch: vi.fn() });
  window.history.replaceState({}, "", "/#task=task-read-failure");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-read-failure");
  const input = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "KEEP_PANEL_DRAFT" } });
  fireEvent.click(screen.getByRole("button", { name: "会话设置" }));
  fireEvent.click(screen.getByText("在看板中分支续聊"));
  fireEvent.click(await screen.findByRole("checkbox", { name: /确认只建立分支任务/ }));
  client.task.mockRejectedValueOnce(Object.assign(Error("TEMPORARY_PANEL_READ"), { status: 502 }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByText(/任务状态待刷新，历史和草稿已保留/);
  expect(screen.getByText("history-codex:task-read-failure")).toBeTruthy();
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  fireEvent.change(input, { target: { value: "STILL_WRITING" } }); fireEvent.keyDown(input, { key: "Enter" });
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "建立并打开分支" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "刷新任务状态" }));
  await waitFor(() => expect(screen.queryByText(/任务状态待刷新，历史和草稿已保留/)).toBeNull());
  expect((input as HTMLTextAreaElement).value).toBe("STILL_WRITING");
  expect((screen.getByRole("checkbox", { name: /确认只建立分支任务/ }) as HTMLInputElement).checked).toBe(false);
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("keeps the panel sync guard when the returned card does not contain the accepted run", async () => {
  const client = clientFixture();
  const row = { ...task("panel-run-sync"), sessionId: null, session: null, source: "manual" } as BoardTask;
  client.task.mockResolvedValue(row);
  const startRun = vi.fn(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  Object.assign(client, { executionOptions: vi.fn(async () => ({ enabled: true, targets: [{ id: "project", label: "project" }], adapters: [{ id: "codex-native", label: "Codex", conversation: true, models: [] }], note: "synthetic" })),
    taskRuns: vi.fn(async () => ({ runs: [] })), startRun, watchRun: vi.fn(() => new Promise(() => {})) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=panel-run-sync");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  const input = await screen.findByRole("textbox", { name: "补充需求" }, { timeout: 5000 });
  fireEvent.change(input, { target: { value: "合成需求" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  fireEvent.click(screen.getByRole("button", { name: "启动任务" }));
  await screen.findByText(/本卡状态同步失败/);
  expect(screen.getByText(/已收到回执，等待本卡状态同步/)).toBeTruthy();
  const [id, request] = startRun.mock.calls[0]!;
  client.task.mockResolvedValueOnce({ ...row, running: true, currentRun: { id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null } });
  fireEvent.click(screen.getByRole("button", { name: "重新刷新状态" }));
  await waitFor(() => expect(screen.queryByText(/已收到回执，等待本卡状态同步/)).toBeNull());
  expect(startRun).toHaveBeenCalledTimes(1);
});

it("lets the panel recover when its accepted run is verified and a newer run has started", async () => {
  const client = clientFixture();
  const row = { ...task("panel-superseded"), sessionId: null, session: null, source: "manual" } as BoardTask;
  client.task.mockResolvedValue(row);
  const startRun = vi.fn(async (id, request) => ({ id: request.requestId, taskId: id, status: "queued", gatewayTaskId: "gateway", request, error: "", startedAt: "", completedAt: null }));
  const taskRun = vi.fn(async (id, runId) => ({ id: runId, taskId: id, status: "completed", request: startRun.mock.calls[0]![1] }));
  Object.assign(client, { executionOptions: vi.fn(async () => ({ enabled: true, targets: [{ id: "project", label: "project" }], adapters: [{ id: "codex-native", label: "Codex", conversation: true, models: [] }], note: "synthetic" })),
    taskRuns: vi.fn(async () => ({ runs: [] })), taskRun, startRun, watchRun: vi.fn(() => new Promise(() => {})) });
  connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=panel-superseded");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "合成第一轮" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /确认发送到本卡/ }));
  client.task.mockImplementationOnce(async () => {
    const [id, request] = startRun.mock.calls[0]!;
    return { ...row, running: true, currentRun: { id: "later", taskId: id, status: "running", gatewayTaskId: "gateway-2", request: { ...request, requestId: "later", revision: request.revision + 1 }, error: "", startedAt: "", completedAt: null } };
  });
  fireEvent.click(screen.getByRole("button", { name: "启动任务" }));
  await waitFor(() => expect(taskRun).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByText(/已收到回执，等待本卡状态同步/)).toBeNull());
  expect(startRun).toHaveBeenCalledTimes(1);
});

it.each([403, 404])("removes panel content for a definitive %s read failure", async status => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/#task=task-denied-read");
  render(<LocalConversationPage />); fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-denied-read");
  client.task.mockRejectedValueOnce(Object.assign(Error("UNAVAILABLE_TASK"), { status }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" })); await screen.findByText("UNAVAILABLE_TASK");
  expect(screen.queryByRole("textbox", { name: "补充需求" })).toBeNull();
  expect(screen.queryByText("history-codex:task-denied-read")).toBeNull();
  if (status === 403) expect(screen.getByRole("button", { name: "连接本机" })).toBeTruthy();
});

it("switches cards without mixing late history or losing either draft", async () => {
  const client = clientFixture(), handlers = props(client), first = task("task-first-123"), second = task("task-second-123");
  let finishFirst!: (value: LocalMessages) => void;
  client.messages.mockImplementation(id => id === first.sessionId ? new Promise(resolve => { finishFirst = resolve; }) : Promise.resolve(details(id)));
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "first draft" } });
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  await screen.findByText(`history-${second.sessionId}`);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "second draft" } });
  await act(async () => finishFirst(details(first.sessionId!)));
  expect(screen.queryByText(`history-${first.sessionId}`)).toBeNull();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("second draft");
  view.rerender(<TaskConversation {...handlers} task={first} presentation="panel" />);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("first draft");
});

it("focuses the panel composer, restores focus on choosing the same card and never sends window shortcuts", async () => {
  const client = clientFixture(), row = task("focus-card"), handlers = props(client), openTask = vi.fn();
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" tasks={[row]} openTask={openTask} />);
  const input = screen.getByRole("textbox", { name: "补充需求" });
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: "保持未发送" } });
  fireEvent.keyDown(input, { key: "k", metaKey: true });
  fireEvent.keyDown(screen.getByRole("combobox", { name: "搜索并切换任务" }), { key: "Enter" });
  expect(document.activeElement).toBe(input); expect(openTask).not.toHaveBeenCalled();
  view.rerender(<TaskConversation {...handlers} task={row} presentation="dialog" />);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "Enter", metaKey: true, shiftKey: true });
  expect(screen.getByRole("dialog").classList.contains("kb-chat-expanded")).toBe(true);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "Enter", metaKey: true });
  expect(client.reply).not.toHaveBeenCalled();
});

it("uses the chosen source shortcut without sending while changing it, composing, or expanding", async () => {
  const client = clientFixture(), row = task("source-shortcut"), handlers = props(client);
  client.reply.mockImplementation(() => new Promise(() => {}));
  render(<TaskConversation {...handlers} task={row} presentation="dialog" />);
  await screen.findByText(`history-${row.sessionId}`);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "会话设置" }));
  fireEvent.change(screen.getByLabelText("发送快捷键"), { target: { value: "mod-enter" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true, ctrlKey: true });
  fireEvent.compositionStart(input); fireEvent.keyDown(input, { key: "Enter", ctrlKey: true }); fireEvent.compositionEnd(input);
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, repeat: true });
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true, metaKey: true });
  expect(client.reply).not.toHaveBeenCalled();
  expect(input.value).toBe("保留的草稿");
  fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(client.reply).toHaveBeenCalledOnce());
});

it("reopens source messages from cache but never shares drafts or cached history with another connection", async () => {
  const client = clientFixture(), handlers = props(client), row = task("cache-card");
  let view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  view.unmount();
  client.messages.mockImplementation(() => new Promise(() => {}));
  const commits: string[] = [];
  view = render(<React.Profiler id="source" onRender={() => commits.push(document.body.textContent || "")}><TaskConversation {...handlers} task={row} presentation="panel" /></React.Profiler>);
  expect(commits[0]).toContain(`history-${row.sessionId}`);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "连接一草稿" } });
  const other = clientFixture(); other.messages.mockImplementation(() => new Promise(() => {}));
  view.rerender(<React.Profiler id="source" onRender={() => {}}><TaskConversation {...props(other)} task={row} presentation="panel" /></React.Profiler>);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByText(`history-${row.sessionId}`)).toBeNull();
});

it("isolates same-id conversation history when the client's database scope changes", async () => {
  const client = clientFixture(), handlers = props(client), row = task("same-id");
  let scope = "scope-a", callbackA!: (value: LocalMessages) => void;
  Object.assign(client, { draftScope: () => scope,
    watchMessages: vi.fn((_id, callback) => { callbackA = callback; callback({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "PRIVATE_A" }] }); return new Promise(() => {}); }) });
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("PRIVATE_A");
  const late = callbackA;
  scope = "scope-b";
  (client as any).watchMessages.mockImplementation(() => new Promise(() => {}));
  view.rerender(<TaskConversation {...handlers} task={row} presentation="panel" />);
  expect(screen.queryByText("PRIVATE_A")).toBeNull();
  act(() => late({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "LATE_A" }] }));
  expect(screen.queryByText("LATE_A")).toBeNull();
});

it("dedicated view requires connection and reads a single task, never the full board", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123");
  render(<LocalConversationPage />);
  expect(client.task).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  expect(client.task).toHaveBeenCalledWith("task-first-123", expect.any(AbortSignal));
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "first page draft" } });
  await act(async () => { window.location.hash = "task=task-second-123"; window.dispatchEvent(new Event("hashchange")); });
  await screen.findByText("history-codex:task-second-123");
  await act(async () => { window.location.hash = "task=task-first-123"; window.dispatchEvent(new Event("hashchange")); });
  await waitFor(() => expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("first page draft"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it("immediately refreshes a repeated Newma card open without remounting its composer", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  const watchTask = vi.fn(() => new Promise<void>(() => {}));
  Object.assign(client, { watchTask });
  window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "保留正在编辑的需求" } });
  input.setSelectionRange(2, 5, "backward");
  expect(client.task).toHaveBeenCalledTimes(1);
  await act(async () => {
    window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123&request=req-second-123");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(client.task).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/任务状态待刷新/)).toBeNull();
  expect(screen.getByRole("textbox", { name: "补充需求" })).toBe(input);
  expect(input.value).toBe("保留正在编辑的需求");
  expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([2, 5, "backward"]);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false);
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(watchTask).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("replaces an in-flight read when the same card is opened again", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  let first!: (value: BoardTask) => void;
  client.task.mockImplementationOnce(() => new Promise<BoardTask>(resolve => { first = resolve; }));
  window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "连接本机" })));
  const firstSignal = client.task.mock.calls[0]![1] as AbortSignal;
  await act(async () => {
    window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123&request=req-second-123");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(firstSignal.aborted).toBe(true);
  expect(client.task).toHaveBeenCalledTimes(2);
  await screen.findByText("history-codex:task-first-123");
  await act(async () => first({ ...task("task-first-123"), title: "过期读取，不应覆盖" }));
  expect(screen.queryByRole("heading", { name: "过期读取，不应覆盖" })).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
});

it("connects once after a verified Newma panel becomes visible without sending", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  const data = { type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1", taskId: "task-first-123", requestId: "req-first-123", visible: true };
  const send = (overrides: MessageEventInit = {}) => window.dispatchEvent(new MessageEvent("message", { source: parent as unknown as Window, origin: "http://127.0.0.1:8789", data, ...overrides }));
  await act(async () => { send({ origin: "http://localhost:9999" }); send({ source: window }); send({ data: { ...data, taskId: "task-other-123" } }); send({ data: { ...data, requestId: "wrong" } }); });
  expect(client.connect).not.toHaveBeenCalled();
  await act(async () => { send(); send(); });
  await screen.findByText("history-codex:task-first-123");
  await act(async () => send());
  expect(client.connect).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled(); expect(client.changeTasks).not.toHaveBeenCalled();
});

it("keeps a hidden panel idle while connecting and loads only the latest card when shown", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  let finish!: () => void; client.connect.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  const visibility = (taskId: string, requestId: string, visible: boolean) => window.dispatchEvent(new MessageEvent("message", { source: parent as unknown as Window, origin: "http://127.0.0.1:8789", data: { type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1", taskId, requestId, visible } }));
  await act(async () => { visibility("task-first-123", "req-first-123", true); visibility("task-first-123", "req-first-123", false); });
  await act(async () => { window.location.hash = "task=task-second-123&request=req-second-123"; window.dispatchEvent(new Event("hashchange")); finish(); });
  expect(client.task).not.toHaveBeenCalled();
  await act(async () => visibility("task-second-123", "req-second-123", true));
  await screen.findByText("history-codex:task-second-123");
  expect(client.task.mock.calls.every(([id]) => id === "task-second-123")).toBe(true);
  expect(client.connect).toHaveBeenCalledTimes(1); expect(client.reply).not.toHaveBeenCalled();
});

it("offers manual retry after a Newma auto-connection fails", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  client.connect.mockRejectedValueOnce(Error("连接失败"));
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  await act(async () => window.dispatchEvent(new MessageEvent("message", { source: parent as unknown as Window, origin: "http://127.0.0.1:8789", data: { type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1", taskId: "task-first-123", requestId: "req-first-123", visible: true } })));
  await screen.findByText("连接失败");
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  expect(client.connect).toHaveBeenCalledTimes(2); expect(client.reply).not.toHaveBeenCalled();
});

it("does not interpret a raw CLI identity as a board task", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/?source=local&view=conversation#task=codex%3Aoriginal");
  render(<LocalConversationPage />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("请选择一张任务卡片");
  expect(client.task).not.toHaveBeenCalled();
  expect(client.messages).not.toHaveBeenCalled();
});

it("pauses a hidden Newma panel and restores its draft without reconnecting or sending", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  const parent = { postMessage: vi.fn() };
  vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
  window.history.replaceState({}, "", "/?panelParentOrigin=http://127.0.0.1:8789#task=task-first-123&request=req-first-123");
  render(<LocalConversationPage />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "keep panel draft" } });
  const visibility = async (visible: boolean) => act(async () => {
    window.dispatchEvent(new MessageEvent("message", { source: parent as unknown as Window, origin: "http://127.0.0.1:8789", data: {
      type: "newma:local-conversation-visibility", protocol: "newma:local-conversation:v1", taskId: "task-first-123", requestId: "req-first-123", visible,
    } }));
  });
  await visibility(false);
  expect(screen.queryByRole("textbox", { name: "补充需求" })).toBeNull();
  await visibility(true);
  await waitFor(() => expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("keep panel draft"));
  expect(client.connect).toHaveBeenCalledTimes(1); expect(client.reply).not.toHaveBeenCalled();
});

it("keeps a temporarily unreachable task readable but disables sending until refreshed", async () => {
  const client = clientFixture(); connection.create.mockReturnValue(client);
  window.history.replaceState({}, "", "/?source=local&view=conversation#task=task-first-123");
  render(<LocalConversationPage />);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("history-codex:task-first-123");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "recover this draft" } });
  client.task.mockRejectedValueOnce(new Error("读取暂不可用"));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByRole("alert");
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("recover this draft");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await screen.findByText("history-codex:task-first-123");
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("recover this draft");
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps model selection per card and passes it only when explicitly sending", async () => {
  const client = clientFixture(), handlers = props(client), first = task("task-first-123"), second = task("task-second-123");
  first.model = "gpt-5.1";
  client.reply.mockResolvedValue({ id: "receipt-model", status: "running", sessionId: first.sessionId, requestedModel: "model-small" });
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await screen.findByRole("combobox", { name: "本次回复模型" });
  expect(screen.getByText("历史模型：gpt-5.1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "选择本次回复模型" }));
  fireEvent.click(screen.getByRole("option", { name: /model-small/ }));
  expect(screen.getByText("历史模型：gpt-5.1")).toBeTruthy();
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  expect((await screen.findByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("");
  view.rerender(<TaskConversation {...handlers} task={first} presentation="panel" />);
  expect((await screen.findByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect(client.reply).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "test request" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(1));
  expect(client.reply).toHaveBeenCalledWith(first.sessionId, "test request", expect.any(String), expect.objectContaining({ mode: "resume", model: "model-small" }));
  await screen.findByText(/已请求模型：model-small/);
});

it.each(["dialog", "panel"] as const)("does not silently drop a saved model after discovery fails in %s", async presentation => {
  const client = clientFixture(), row = task("model-unavailable-" + presentation), other = task("model-other-" + presentation);
  const view = render(<TaskConversation {...props(client)} task={row} presentation={presentation} />);
  selectModel(await screen.findByRole("combobox", { name: "本次回复模型" }), "model-small");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "保留需求" } });
  view.rerender(<TaskConversation {...props(client)} task={other} presentation={presentation} />);
  await screen.findByRole("combobox", { name: "本次回复模型" });
  client.models.mockRejectedValueOnce(Error("offline"));
  view.rerender(<TaskConversation {...props(client)} task={row} presentation={presentation} />);
  await screen.findByText(/模型列表暂不可用/);
  expect(screen.getByText(/已选模型.*model-small/)).toBeTruthy();
  const send = screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement;
  expect(send.disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "Enter" });
  expect(client.reply).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试读取模型" }));
  expect((await screen.findByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留需求");
  expect(send.disabled).toBe(false);
  expect(client.reply).not.toHaveBeenCalled();
  client.reply.mockResolvedValue({ id: "model-retry-receipt", sessionId: row.sessionId, status: "running", answer: "", error: "" });
  fireEvent.click(send);
  await waitFor(() => expect(client.reply).toHaveBeenCalledWith(row.sessionId, "保留需求", expect.any(String), expect.objectContaining({ model: "model-small" })));
});

it("times out a stalled source model list, keeps the draft and rejects a late response", async () => {
  const client = clientFixture(), handlers = props(client), row = task("model-timeout"), other = task("model-timeout-other");
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  selectModel(await screen.findByRole("combobox", { name: "本次回复模型" }), "model-small");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "保留草稿" } });
  view.rerender(<TaskConversation {...handlers} task={other} presentation="panel" />);
  await screen.findByRole("combobox", { name: "本次回复模型" });
  let finish!: (value: { supported: boolean; models: { id: string; label: string }[]; note: string }) => void;
  client.models.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  view.rerender(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const signal = client.models.mock.calls.at(-1)![1] as AbortSignal;
  act(() => vi.advanceTimersByTime(10000));
  expect(signal.aborted).toBe(true);
  expect(screen.getByText(/模型列表.*超时/)).toBeTruthy();
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留草稿");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => finish({ supported: true, models: [], note: "stale-model-result" }));
  expect(screen.queryByText("stale-model-result")).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "重试读取模型" })));
  expect((screen.getByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false);
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not let a switched-away model deadline or response affect the current session", async () => {
  const client = clientFixture(), handlers = props(client), first = task("model-switch-first"), second = task("model-switch-second");
  const view = render(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await screen.findByText("Native model choices");
  let finish!: (value: { supported: boolean; models: { id: string; label: string }[]; note: string }) => void;
  client.models.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.useFakeTimers();
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  const oldSignal = client.models.mock.calls.at(-1)![1] as AbortSignal;
  await act(async () => { view.rerender(<TaskConversation {...handlers} task={first} presentation="panel" />); });
  expect(oldSignal.aborted).toBe(true);
  act(() => vi.advanceTimersByTime(10000));
  await act(async () => finish({ supported: true, models: [], note: "other-session-late" }));
  expect(screen.queryByText(/模型列表.*超时/)).toBeNull();
  expect(screen.queryByText("other-session-late")).toBeNull();
  expect(screen.getByText("Native model choices")).toBeTruthy();
  expect(client.reply).not.toHaveBeenCalled();
});

it("allows clearing an unavailable saved model before explicitly sending with the CLI default", async () => {
  const client = clientFixture(), row = task("model-clear-unavailable"), other = task("model-clear-other");
  const view = render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  selectModel(await screen.findByRole("combobox", { name: "本次回复模型" }), "model-small");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "保留需求" } });
  view.rerender(<TaskConversation {...props(client)} task={other} presentation="panel" />);
  await screen.findByRole("combobox", { name: "本次回复模型" });
  client.models.mockRejectedValueOnce(Error("offline"));
  view.rerender(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  await screen.findByText(/模型列表暂不可用/);
  fireEvent.click(screen.getByRole("button", { name: "清除已选模型" }));
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留需求");
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not offer a model override while steering an existing turn", async () => {
  const client = clientFixture(), row = task("task-live-123");
  row.session = { ...row.session!, replyMode: "steer", liveTurnId: "turn-1" };
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  await screen.findByText("补充当前轮次，保持原模型；不能中途切换。");
  expect(screen.queryByRole("combobox", { name: "本次回复模型" })).toBeNull();
  expect(client.models).not.toHaveBeenCalled();
});

it("retains source drafts and model choices after a full surface remount, including unavailable sessions", async () => {
  const client = clientFixture(), row = task("source-draft-remount"), handlers = props(client);
  row.session = { ...row.session!, replySupported: false, replyReason: "原工具正在执行", status: "running" };
  let view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: "NEXT_SOURCE_DRAFT" } });
  selectModel(await screen.findByRole("combobox", { name: "本次回复模型" }), "model-small");
  fireEvent.keyDown(input, { key: "Enter" }); expect(client.reply).not.toHaveBeenCalled();
  view.unmount();
  view = render(<TaskConversation {...handlers} task={row} />);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("NEXT_SOURCE_DRAFT");
  expect((await screen.findByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<TaskConversation {...handlers} task={{ ...row, session: { ...row.session!, replySupported: true, status: "idle" } }} />);
  await waitFor(() => expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false));
  expect(client.reply).not.toHaveBeenCalled();
});

it("keeps an in-flight original-session request across remounts and does not erase a newer draft", async () => {
  const client = clientFixture(), row = task("source-inflight"), handlers = props(client);
  let finish!: (value: any) => void;
  client.reply.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  let view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "FIRST_SOURCE_INPUT" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await waitFor(() => expect(client.reply).toHaveBeenCalledOnce()); view.unmount();
  view = render(<TaskConversation {...handlers} task={row} />);
  expect((screen.getByRole("button", { name: "提交中…" }) as HTMLButtonElement).disabled).toBe(true);
  const input = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "SECOND_UNSENT" } }); fireEvent.keyDown(input, { key: "Enter" });
  await act(async () => finish({ id: "inflight-receipt", sessionId: row.sessionId, status: "completed", answer: "", error: "" }));
  expect((input as HTMLTextAreaElement).value).toBe("SECOND_UNSENT");
  expect(client.reply).toHaveBeenCalledOnce();
});

it("preserves a retyped identical draft when an earlier reply is acknowledged", async () => {
  const client = clientFixture(), row = task("retyped-source-draft");
  let finish!: (value: any) => void;
  client.reply.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "相同的需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await waitFor(() => expect(client.reply).toHaveBeenCalledOnce());
  fireEvent.change(input, { target: { value: "新的草稿" } });
  fireEvent.change(input, { target: { value: "相同的需求" } });
  await act(async () => finish({ id: "receipt-retyped", sessionId: row.sessionId, status: "completed", answer: "", error: "" }));
  expect(input.value).toBe("相同的需求");
  expect(client.reply).toHaveBeenCalledOnce();
});

it("keeps a repeated prompt pending until a newer native message crosses its original history boundary", async () => {
  const client = clientFixture(), row = task("duplicate-native-prompt"), handlers = props(client);
  let history!: (value: LocalMessages) => void;
  const original = { ...details(row.sessionId!), sourceId: "native-source", nextCursor: null,
    messages: [{ id: "old", order: [10, 0] as [number, number], role: "user", text: "继续" }] };
  Object.assign(client, { watchMessages: vi.fn((_id, callback) => { history = callback; callback(original); return new Promise(() => {}); }) });
  client.reply.mockResolvedValue({ id: "repeat-receipt", sessionId: row.sessionId, status: "running", answer: "", error: "", startedAt: "2026-10-28T10:00:00Z" });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("继续");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "继续" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByText("你 · 已提交，等待原会话回读");
  act(() => history(original));
  expect(screen.getByText("你 · 已提交，等待原会话回读")).toBeTruthy();
  act(() => history({ ...original, sourceId: "different-source", messages: [{ id: "other", order: [20, 0], role: "user", text: "继续" }] }));
  expect(screen.getByText("你 · 已提交，等待原会话回读")).toBeTruthy();
  act(() => history({ ...original, messages: [...original.messages, { id: "new", order: [11, 0], role: "user", text: "继续" }] }));
  await waitFor(() => expect(screen.queryByText("你 · 已提交，等待原会话回读")).toBeNull());
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("recognizes a newer native prompt that arrived before the send receipt", async () => {
  const client = clientFixture(), row = task("early-native-prompt"), handlers = props(client);
  let history!: (value: LocalMessages) => void, finish!: (value: ReplyReceipt) => void;
  let current: LocalMessages = { ...details(row.sessionId!), sourceId: "source", nextCursor: null,
    messages: [{ id: "old", order: [10, 0], role: "user", text: "继续" }] };
  Object.assign(client, { watchMessages: vi.fn((_id, callback) => { history = callback; callback(current); return new Promise(() => {}); }) });
  client.reply.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("继续");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "继续" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  current = { ...current, messages: [...current.messages, { id: "new", order: [11, 0], role: "user", text: "继续" }] };
  act(() => history(current));
  await act(async () => finish({ id: "early-receipt", sessionId: row.sessionId!, status: "running", answer: "", error: "" }));
  expect(screen.queryByText("你 · 已提交，等待原会话回读")).toBeNull();
  expect(client.reply).toHaveBeenCalledOnce();
});

it("shows each delivered native prompt until its own history record is visible", async () => {
  const client = clientFixture(), row = task("multiple-pending"), handlers = props(client);
  row.session = { ...row.session!, replyMode: "steer", liveTurnId: "turn-1" };
  let history!: (value: LocalMessages) => void;
  let current: LocalMessages = { ...details(row.sessionId!), sourceId: "source", nextCursor: null,
    messages: [{ id: "old", order: [10, 0], role: "user", text: "旧记录" }] };
  Object.assign(client, { watchMessages: vi.fn((_id, callback) => { history = callback; callback(current); return new Promise(() => {}); }) });
  for (const id of ["first", "second"]) client.reply.mockResolvedValueOnce({ id, sessionId: row.sessionId, status: "delivered", answer: "", error: "" });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("旧记录");
  const input = screen.getByRole("textbox", { name: "补充需求" });
  for (let i = 0; i < 2; i++) {
    fireEvent.change(input, { target: { value: "继续" } });
    fireEvent.click(screen.getByRole("button", { name: "补充当前轮次 ↑" }));
    await waitFor(() => expect(client.reply).toHaveBeenCalledTimes(i + 1));
    await waitFor(() => expect(screen.getAllByText("你 · 已提交，等待原会话回读")).toHaveLength(i + 1));
  }
  current = { ...current, messages: [...current.messages, { id: "new-1", order: [11, 0], role: "user", text: "继续" }] };
  act(() => history(current));
  await waitFor(() => expect(screen.getAllByText("你 · 已提交，等待原会话回读")).toHaveLength(1));
  current = { ...current, messages: [...current.messages, { id: "new-2", order: [12, 0], role: "user", text: "继续" }] };
  act(() => history(current));
  await waitFor(() => expect(screen.queryByText("你 · 已提交，等待原会话回读")).toBeNull());
  expect(client.reply).toHaveBeenCalledTimes(2);
});

it("recovers a lost reply receipt by read-only request lookup and never resends after reopening", async () => {
  const client = clientFixture(), row = task("source-uncertain"), handlers = props(client);
  client.reply.mockRejectedValue(Error("合成连接中断"));
  client.replyRequest.mockRejectedValueOnce(Error("未找到该请求回执"));
  let view = render(<TaskConversation {...handlers} task={row} />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "CHECK_ORIGINAL_INPUT" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByRole("button", { name: "核验投递" });
  const requestId = client.reply.mock.calls[0][2];
  view.unmount(); view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await screen.findByText(/未找到该请求回执/);
  expect(client.replyRequest).toHaveBeenCalledWith(row.sessionId, requestId);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("CHECK_ORIGINAL_INPUT");
  client.replyRequest.mockResolvedValue({ id: "found-receipt", sessionId: row.sessionId, status: "completed", answer: "", error: "" });
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await screen.findByText("原会话已返回");
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByRole("button", { name: "核验投递" })).toBeNull(); expect(client.reply).toHaveBeenCalledOnce();
});

it.each(["dialog", "panel"] as const)("can stop waiting for a stuck source reply in %s and verify without resending", async presentation => {
  const client = clientFixture(), row = task("stuck-source-" + presentation), handlers = props(client);
  client.reply.mockImplementation(() => new Promise(() => {}));
  client.replyRequest.mockResolvedValue({ id: "verified-receipt", sessionId: row.sessionId, status: "completed", answer: "", error: "" });
  const view = render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "已提交的需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  expect(client.reply).toHaveBeenCalledTimes(1);
  view.unmount(); render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  fireEvent.click(screen.getByRole("button", { name: "停止等待回执" }));
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("已提交的需求");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "新写的草稿" } });
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await screen.findByText("原会话已返回");
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("新写的草稿");
  expect(client.replyRequest).toHaveBeenCalledWith(row.sessionId, client.reply.mock.calls[0][2]);
  expect(client.reply).toHaveBeenCalledTimes(1);
  expect(client.cancelReply).not.toHaveBeenCalled();
});

it("ignores a late failed lookup after the original source reply receipt arrives", async () => {
  const client = clientFixture(), row = task("source-late-lookup");
  let finishReply!: (value: ReplyReceipt) => void, failLookup!: (error: Error) => void;
  client.reply.mockImplementation(() => new Promise(resolve => { finishReply = resolve; }));
  client.replyRequest.mockImplementation(() => new Promise((_resolve, reject) => { failLookup = reject; }));
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "合成需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  fireEvent.click(screen.getByRole("button", { name: "停止等待回执" }));
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await act(async () => finishReply({ id: "confirmed", sessionId: row.sessionId!, status: "completed", answer: "", error: "", startedAt: "" }));
  await screen.findByText("原会话已返回");
  await act(async () => failLookup(new Error("旧核验失败")));
  expect(screen.queryByText(/旧核验失败/)).toBeNull();
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("ignores a late post failure after read-only verification has confirmed the source reply", async () => {
  const client = clientFixture(), row = task("source-late-post");
  let failReply!: (error: Error) => void;
  client.reply.mockImplementation(() => new Promise((_resolve, reject) => { failReply = reject; }));
  client.replyRequest.mockResolvedValue({ id: "confirmed", sessionId: row.sessionId, status: "completed", answer: "", error: "" });
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "合成需求" } });
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  fireEvent.click(screen.getByRole("button", { name: "停止等待回执" }));
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await screen.findByText("原会话已返回");
  await act(async () => failReply(new Error("迟到的提交失败")));
  expect(screen.queryByText(/迟到的提交失败/)).toBeNull();
  expect(client.reply).toHaveBeenCalledTimes(1);
});

it("restores a source draft and unknown request after refresh without sharing another task database", async () => {
  sessionStorage.clear();
  const row = task("refresh-source"), first = Object.assign(clientFixture(), { draftScope: () => "source-db" });
  first.reply.mockRejectedValue(Error("lost response"));
  let view = render(<TaskConversation {...props(first)} task={row} presentation="panel" />);
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "RESTORED_INPUT" } });
  selectModel(await screen.findByRole("combobox", { name: "本次回复模型" }), "model-small");
  fireEvent.click(screen.getByRole("button", { name: "发送 ↑" }));
  await screen.findByRole("button", { name: "核验投递" }); view.unmount();
  const second = Object.assign(clientFixture(), { draftScope: () => "source-db" });
  second.replyRequest.mockResolvedValue({ id: "restored-receipt", sessionId: row.sessionId, status: "completed", answer: "NOT_SAVED_RESPONSE", error: "" });
  view = render(<TaskConversation {...props(second)} task={row} presentation="panel" />);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("RESTORED_INPUT");
  expect((await screen.findByRole("combobox", { name: "本次回复模型" }) as HTMLInputElement).value).toBe("model-small");
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "核验投递" }));
  await screen.findByText("原会话已返回");
  expect(second.replyRequest).toHaveBeenCalledWith(row.sessionId, first.reply.mock.calls[0][2]);
  expect(second.reply).not.toHaveBeenCalled();
  expect(JSON.stringify({ ...sessionStorage })).not.toContain("NOT_SAVED_RESPONSE");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "NEW_LOCAL_DRAFT" } });
  view.unmount();
  const other = Object.assign(clientFixture(), { draftScope: () => "other-db" });
  view = render(<TaskConversation {...props(other)} task={row} presentation="panel" />);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("");
  sessionStorage.clear();
});

it("does not duplicate an original message when a streamed history window changes its position", async () => {
  const client = clientFixture(), row = task("moving-history"), handlers = props(client);
  let receive!: (messages: LocalMessages) => void;
  Object.assign(client, { watchMessages: vi.fn((_sid, callback) => { receive = callback; return new Promise(() => {}); }) });
  render(<TaskConversation {...handlers} client={client} task={row} presentation="panel" />);
  await waitFor(() => expect(receive).toBeDefined());
  const original = { ...details(row.sessionId!), sourceId: "source", nextCursor: "older",
    messages: [{ id: "one", order: [1, 0] as [number, number], role: "user", text: "first message" },
      { id: "two", order: [2, 0] as [number, number], role: "user", text: "same message" }] };
  act(() => receive(original));
  await screen.findByText("same message");
  act(() => receive({ ...original, messages: [
    { ...original.messages[1]!, order: [4, 0] },
    { id: "three", order: [5, 0], role: "user", text: "new message" },
  ] }));
  expect(screen.getAllByText("same message")).toHaveLength(1);
  expect(screen.getByText("first message")).toBeTruthy();
  expect(screen.getByText("new message")).toBeTruthy();
  expect(client.reply).not.toHaveBeenCalled();
});

it("preserves the conversation and lets the user bridge a tool-only newest page", async () => {
  const client = clientFixture(), row = task("tool-heavy"), handlers = props(client);
  let receive!: (messages: LocalMessages) => void;
  Object.assign(client, { watchMessages: vi.fn((_sid, callback) => { receive = callback; return new Promise(() => {}); }) });
  render(<TaskConversation {...handlers} client={client} task={row} presentation="panel" />);
  await waitFor(() => expect(receive).toBeDefined());
  const original: LocalMessages = { ...details(row.sessionId!), sourceId: "source", nextCursor: null,
    messages: [{ id: "1", order: [1, 0], role: "user", text: "之前的需求" }] };
  act(() => receive(original)); await screen.findByText("之前的需求");
  act(() => receive({ ...original, messages: [], nextCursor: "bridge" }));
  expect(screen.getByText("之前的需求")).toBeTruthy();
  expect(screen.getByText(/历史可能不完整/)).toBeTruthy();
  client.messages.mockResolvedValueOnce({ ...original, messages: [...original.messages,
    { id: "2", order: [2, 0], role: "assistant", text: "补齐的回复" }] });
  fireEvent.click(screen.getByRole("button", { name: "补齐最近记录" }));
  await screen.findByText("补齐的回复");
  expect(client.messages).toHaveBeenCalledWith(row.sessionId, expect.any(AbortSignal), "bridge");
  expect(screen.queryByText(/历史可能不完整/)).toBeNull();
  expect(client.reply).not.toHaveBeenCalled();
});

it("uses newer streamed session state without replacing message DOM or trusting a late older status", async () => {
  const client = clientFixture(), row = task("source-live-state"), handlers = props(client);
  row.session = { ...row.session!, stateObservedAt: 10 };
  let receive!: (value: LocalMessages) => void;
  Object.assign(client, { watchMessages: vi.fn((_sid, callback) => { receive = callback; return new Promise(() => {}); }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await waitFor(() => expect(receive).toBeTypeOf("function"));
  const emit = (version: number, supported: boolean) => act(() => receive({ ...details(row.sessionId!), sourceId: "live-source", nextCursor: null,
    session: { ...row.session!, stateObservedAt: version, replySupported: supported },
    messages: [{ id: "unchanged", order: [1, 0], role: "assistant", text: "STABLE_SOURCE_BODY" }] }));
  emit(20, true); const message = await screen.findByText("STABLE_SOURCE_BODY");
  fireEvent.change(screen.getByRole("textbox", { name: "补充需求" }), { target: { value: "LOCAL_DRAFT" } });
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false);
  emit(30, false);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("STABLE_SOURCE_BODY")).toBe(message);
  emit(20, true);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(true);
  emit(40, true);
  expect((screen.getByRole("button", { name: "发送 ↑" }) as HTMLButtonElement).disabled).toBe(false);
  expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("LOCAL_DRAFT");
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not rescan a long source history for an unchanged receipt while typing", async () => {
  const client = clientFixture(), row = task("source-scan-performance"), handlers = props(client);
  row.session = { ...row.session!, lastReply: { id: "scan-receipt", sessionId: row.sessionId!, status: "completed", answer: "not in history", startedAt: "2026-01-01T00:00:00Z", error: "" } };
  let reads = 0;
  const history = Array.from({ length: 100 }, (_, i) => ({ role: "assistant" as const, timestamp: "2026-01-02T00:00:00Z", get text() { reads++; return `synthetic history ${i}`; } }));
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages: history });
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("synthetic history 99");
  const input = screen.getByRole("textbox", { name: "补充需求" });
  reads = 0;
  fireEvent.change(input, { target: { value: "first" } });
  fireEvent.change(input, { target: { value: "first second" } });
  expect(reads).toBe(0);
  expect(screen.getByLabelText("本轮回复").textContent).toContain("not in history");
  view.rerender(<TaskConversation {...handlers} task={{ ...row, session: { ...row.session!, lastReply: { ...row.session!.lastReply!, answer: "synthetic history 99" } } }} presentation="panel" />);
  expect(screen.queryByLabelText("本轮回复")).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("first second");
  expect(client.reply).not.toHaveBeenCalled();
});

it("does not rescan source history for each streaming reply update", async () => {
  const client = clientFixture(), row = task("source-stream-performance"), handlers = props(client);
  const receipt: ReplyReceipt = { id: "stream-scan", sessionId: row.sessionId!, status: "running", answer: "", startedAt: "2026-01-01T00:00:00Z", error: "" };
  row.session = { ...row.session!, lastReply: receipt };
  let reads = 0, receive!: (value: ReplyReceipt) => void;
  const history = Array.from({ length: 100 }, (_, i) => ({ role: "assistant" as const, timestamp: "2026-01-02T00:00:00Z", get text() { reads++; return `history ${i}`; } }));
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages: history });
  Object.assign(client, { watchReceipt: vi.fn((_id, callback) => { receive = callback; return new Promise(() => {}); }) });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("history 99"); await waitFor(() => expect(receive).toBeTypeOf("function"));
  reads = 0;
  for (let i = 1; i <= 10; i++) act(() => receive({ ...receipt, answer: `stream chunk ${i}` }));
  expect(screen.getByLabelText("本轮回复").textContent).toContain("stream chunk 10");
  expect(reads).toBe(0);
});

it("rereads native history immediately when a completed receipt arrives", async () => {
  const client = clientFixture(), row = task("task-completion-123"), handlers = props(client);
  row.session = { ...row.session!, lastReply: { id: "fast-receipt", sessionId: row.sessionId!, status: "running", answer: "", error: "" } };
  const view = render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  const count = client.messages.mock.calls.length;
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "completed answer" }] });
  view.rerender(<TaskConversation {...handlers} task={{ ...row, session: { ...row.session!, lastReply: { ...row.session!.lastReply!, status: "completed" } } }} presentation="panel" />);
  await screen.findByText("completed answer");
  expect(client.messages.mock.calls.length).toBe(count + 1);
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("does not hijack extra shortcut modifiers in the %s", async presentation => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("exact-shortcuts-" + presentation)} presentation={presentation} openTask={vi.fn()} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "保留我的草稿" } });
  const close = screen.getByRole("button", { name: "关闭对话" });
  for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
    for (const extra of [
      { key: "f", altKey: true }, { key: "k", altKey: true },
      { key: "j", shiftKey: true }, { key: "j", altKey: true },
      { key: "m", shiftKey: true, altKey: true },
      { key: "Enter", shiftKey: true, altKey: true },
    ]) {
      close.focus();
      const event = new KeyboardEvent("keydown", { ...modifier, ...extra, bubbles: true, cancelable: true });
      fireEvent(close, event);
      expect(event.defaultPrevented, JSON.stringify({ ...modifier, ...extra })).toBe(false);
      expect(document.activeElement).toBe(close);
    }
  }
  const both = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true });
  fireEvent(close, both);
  expect(both.defaultPrevented).toBe(false);
  expect(screen.queryByRole("textbox", { name: "搜索当前对话" })).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("保留我的草稿");
  expect(handlers.close).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("only dismisses on unmodified Escape in the %s", async presentation => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("exact-escape-" + presentation)} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
    const event = new KeyboardEvent("keydown", { key: "Escape", ...modifiers, bubbles: true, cancelable: true });
    fireEvent(input, event);
    expect(event.defaultPrevented).toBe(false);
  }
  expect(handlers.close).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(handlers.close).toHaveBeenCalledOnce();
});

it("supports scoped search, task shortcuts, resize and focus restoration", async () => {
  const client = clientFixture(), handlers = props(client), adjacent = vi.fn(), row = task("task-shortcuts-123");
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "first needle" }, { role: "user", text: "second needle" }] });
  const trigger = document.createElement("button"); document.body.append(trigger); trigger.focus();
  const view = render(<TaskConversation {...handlers} task={row} adjacent={adjacent} />);
  await screen.findByText("first needle");
  const dialog = screen.getByRole("dialog");
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "补充需求" }));
  fireEvent.keyDown(dialog, { key: "f", metaKey: true });
  const search = screen.getByRole("textbox", { name: "搜索当前对话" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "needle" } });
  await screen.findByText("1 / 2 条消息");
  for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    const next = new KeyboardEvent("keydown", { key: "F3", ...modifiers, bubbles: true, cancelable: true });
    fireEvent(search, next);
    expect(next.defaultPrevented).toBe(false);
    expect(screen.getByText("1 / 2 条消息")).toBeTruthy();
  }
  fireEvent.keyDown(search, { key: "F3" });
  await screen.findByText("2 / 2 条消息");
  fireEvent.keyDown(search, { key: "F3", shiftKey: true });
  await screen.findByText("1 / 2 条消息");
  fireEvent.keyDown(search, { key: "Enter", ctrlKey: true, shiftKey: true });
  expect(screen.getByRole("button", { name: "还原窗口" })).toBeTruthy();
  expect(screen.getByText("1 / 2 条消息")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  await screen.findByText("2 / 2 条消息");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "搜索当前对话" })).toBeNull();
  expect(handlers.close).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true, shiftKey: true });
  expect(screen.getByRole("button", { name: "放大窗口" })).toBeTruthy();
  fireEvent.keyDown(dialog, { key: "ArrowDown", ctrlKey: true, shiftKey: true });
  expect(adjacent).toHaveBeenCalledWith(1);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(handlers.close).toHaveBeenCalledTimes(1);
  view.rerender(<TaskConversation {...handlers} task={undefined} adjacent={adjacent} />);
  expect(document.activeElement).toBe(trigger);
  trigger.remove();
});

it.each(["dialog", "panel"] as const)("closes a child confirmation before the enclosing %s", async presentation => {
  const client = clientFixture(), handlers = props(client);
  const view = render(<TaskConversation {...handlers} task={task("child-layer-" + presentation)} presentation={presentation} />);
  await screen.findByText("history-codex:child-layer-" + presentation);
  const surface = presentation === "dialog" ? screen.getByRole("dialog", { name: "任务对话" }) : view.container.querySelector<HTMLElement>(".kb-conversation-panel")!;
  const button = document.createElement("button");
  button.dataset.kbChildLayerClose = "true";
  const closeLayer = vi.fn(() => button.remove());
  button.addEventListener("click", closeLayer); surface.append(button); button.focus();
  fireEvent.keyDown(button, { key: "Escape" });
  expect(closeLayer).toHaveBeenCalledOnce();
  expect(handlers.close).not.toHaveBeenCalled();
  fireEvent.keyDown(surface, { key: "Escape" });
  expect(handlers.close).toHaveBeenCalledOnce();
});

it("closes the child layer on a native dialog cancel request", async () => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("child-native-cancel")} />);
  await screen.findByText("history-codex:child-native-cancel");
  const dialog = screen.getByRole("dialog", { name: "任务对话" });
  const button = document.createElement("button"); button.dataset.kbChildLayerClose = "true";
  const closeLayer = vi.fn(() => button.remove()); button.addEventListener("click", closeLayer); dialog.append(button);
  fireEvent(dialog, new Event("cancel", { bubbles: true, cancelable: true }));
  expect(closeLayer).toHaveBeenCalledOnce();
  expect(handlers.close).not.toHaveBeenCalled();
});

it("dismisses the focused child layer when multiple child confirmations are open", async () => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("child-layer-priority")} />);
  await screen.findByText("history-codex:child-layer-priority");
  const dialog = screen.getByRole("dialog", { name: "任务对话" });
  const createLayer = () => {
    const group = document.createElement("div"), input = document.createElement("input"), cancel = document.createElement("button");
    group.dataset.kbChildLayer = "true"; cancel.dataset.kbChildLayerClose = "true"; group.append(input, cancel); dialog.append(group);
    const closeLayer = vi.fn(() => group.remove()); cancel.addEventListener("click", closeLayer);
    return { input, closeLayer };
  };
  const first = createLayer(), second = createLayer(); second.input.focus();
  fireEvent.keyDown(second.input, { key: "Escape" });
  expect(second.closeLayer).toHaveBeenCalledOnce();
  expect(first.closeLayer).not.toHaveBeenCalled();
  expect(handlers.close).not.toHaveBeenCalled();
});

it("dismisses focused conversation search before an unrelated child confirmation", async () => {
  const client = clientFixture(), handlers = props(client);
  render(<TaskConversation {...handlers} task={task("child-layer-search")} />);
  await screen.findByText("history-codex:child-layer-search");
  const dialog = screen.getByRole("dialog", { name: "任务对话" });
  const child = document.createElement("button"); child.dataset.kbChildLayerClose = "true";
  const closeChild = vi.fn(); child.addEventListener("click", closeChild); dialog.append(child);
  fireEvent.click(screen.getByRole("button", { name: "搜索对话" }));
  const search = screen.getByRole("textbox", { name: "搜索当前对话" });
  fireEvent.keyDown(search, { key: "Escape" });
  expect(screen.queryByRole("textbox", { name: "搜索当前对话" })).toBeNull();
  expect(closeChild).not.toHaveBeenCalled();
  expect(handlers.close).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("keeps text-selection shortcuts inside %s inputs while allowing task switching outside", async presentation => {
  const client = clientFixture(), handlers = props(client), adjacent = vi.fn();
  render(<TaskConversation {...handlers} task={task("selection-shortcut-" + presentation)} adjacent={adjacent} presentation={presentation} />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  expect(screen.getByRole("button", { name: "上一条任务" }).title).toContain("输入区外");
  expect(screen.getByRole("button", { name: "下一条任务" }).title).toContain("输入区外");
  fireEvent.change(input, { target: { value: "第一段\n第二段" } });
  const selectText = new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(input, selectText);
  expect(selectText.defaultPrevented).toBe(false);
  expect(adjacent).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toBe("第一段\n第二段");
  expect(client.reply).not.toHaveBeenCalled();

  fireEvent.keyDown(input, { key: "f", ctrlKey: true });
  const search = screen.getByRole("textbox", { name: "搜索当前对话" });
  const searchSelection = new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(search, searchSelection);
  expect(searchSelection.defaultPrevented).toBe(false);
  expect(adjacent).not.toHaveBeenCalled();
  const surface = screen.getByRole(presentation === "dialog" ? "dialog" : "region", { name: "任务对话" });
  const editor = document.createElement("div"); editor.setAttribute("contenteditable", "true"); surface.append(editor);
  const editorSelection = new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(editor, editorSelection);
  expect(editorSelection.defaultPrevented).toBe(false);
  expect(adjacent).not.toHaveBeenCalled();
  editor.remove();
  const terminal = document.createElement("div"); terminal.className = "kb-terminal-screen";
  const terminalContent = document.createElement("span"); terminal.append(terminalContent); surface.append(terminal);
  const terminalSelection = new KeyboardEvent("keydown", { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(terminalContent, terminalSelection);
  expect(terminalSelection.defaultPrevented).toBe(false);
  expect(adjacent).not.toHaveBeenCalled();
  terminal.remove();
  fireEvent.keyDown(surface, { key: "ArrowDown", ctrlKey: true, shiftKey: true, altKey: true });
  expect(adjacent).not.toHaveBeenCalled();
  fireEvent.keyDown(surface, { key: "ArrowDown", ctrlKey: true, shiftKey: true });
  expect(adjacent).toHaveBeenCalledOnce();
  expect(adjacent).toHaveBeenCalledWith(1);
});

it("does not switch cards while selecting text in a native Agent composer", async () => {
  const client = clientFixture(), handlers = props(client), adjacent = vi.fn();
  Object.assign(client, {
    executionOptions: vi.fn(async () => ({ enabled: true, targets: [{ id: "test", label: "测试目录" }],
      adapters: [{ id: "codex-native", label: "Codex", conversation: true, models: [] }], note: "" })),
    taskRuns: vi.fn(async () => ({ runs: [] })),
  });
  const row = { ...task("native-selection"), source: "manual" as const, sessionId: null, session: null };
  render(<TaskConversation {...handlers} task={row} adjacent={adjacent} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" });
  fireEvent.change(input, { target: { value: "native draft\nnext line" } });
  const selection = new KeyboardEvent("keydown", { key: "ArrowUp", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
  fireEvent(input, selection);
  expect(selection.defaultPrevented).toBe(false);
  expect(adjacent).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toBe("native draft\nnext line");
});

it("does not carry copy feedback to a different cached source conversation", async () => {
  const client = clientFixture(), handlers = props(client), first = task("copy-session-a"), second = task("copy-session-b");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn().mockResolvedValue(undefined) } });
  const view = render(<TaskConversation {...handlers} task={second} presentation="panel" />);
  await screen.findByText(`history-${second.sessionId}`);
  view.rerender(<TaskConversation {...handlers} task={first} presentation="panel" />);
  await screen.findByText(`history-${first.sessionId}`);
  fireEvent.click(screen.getByRole("button", { name: "复制消息" }));
  await screen.findByText("已复制");
  view.rerender(<TaskConversation {...handlers} task={second} presentation="panel" />);
  await screen.findByText(`history-${second.sessionId}`);
  expect(screen.getByRole("button", { name: "复制消息" }).textContent).toBe("复制");
});

it("keeps search position while confirming IME text, then permits normal navigation", async () => {
  const client = clientFixture(), row = task("search-ime-123"), handlers = props(client);
  client.messages.mockResolvedValue({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "first needle" }, { role: "user", text: "second needle" }] });
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  await screen.findByText("first needle");
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "f", ctrlKey: true });
  const search = screen.getByRole("textbox", { name: "搜索当前对话" });
  fireEvent.change(search, { target: { value: "needle" } });
  await screen.findByText("1 / 2 条消息");
  fireEvent.compositionStart(search);
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByText("1 / 2 条消息")).toBeTruthy();
  fireEvent.compositionEnd(search);
  fireEvent.keyDown(search, { key: "Enter", keyCode: 229 });
  expect(screen.getByText("1 / 2 条消息")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(screen.getByText("2 / 2 条消息")).toBeTruthy();
});

it.each(["none", "wheel", "touch", "keyboard", "scrollbar"] as const)("handles a delayed source search result after reader input: %s", async action => {
  vi.stubGlobal("requestAnimationFrame", () => 1); vi.stubGlobal("cancelAnimationFrame", () => {});
  const client = clientFixture(), row = task("search-reader-intent");
  const view = render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  const box = view.container.querySelector<HTMLElement>(".kb-messages")!;
  const target = box.querySelector<HTMLElement>('[data-message-index="0"]')!;
  await waitFor(() => expect(target.querySelector('[data-kb-deferred="true"]')).toBeNull());
  Object.defineProperties(box, { clientHeight: { configurable: true, value: 100 }, scrollHeight: { configurable: true, value: 1000 } });
  box.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
  target.getBoundingClientRect = () => new DOMRect(0, 600, 100, 50);
  const pending = document.createElement("span"); pending.dataset.kbDeferred = "true"; target.append(pending);
  fireEvent.keyDown(screen.getByRole("textbox", { name: "补充需求" }), { key: "f", ctrlKey: true });
  fireEvent.change(screen.getByRole("textbox", { name: "搜索当前对话" }), { target: { value: "history" } });
  expect(screen.getByText("1 / 1 条消息")).toBeTruthy();
  expect(target.contains(pending)).toBe(true);
  if (action === "wheel") fireEvent.wheel(box, { deltaY: 100 });
  if (action === "touch") fireEvent.touchMove(box, { touches: [{ clientY: 200 }] });
  if (action === "keyboard") fireEvent.keyDown(box, { key: "PageDown" });
  if (action === "scrollbar") fireEvent.pointerDown(box);
  box.scrollTop = 200; if (action !== "none") fireEvent.scroll(box);
  await act(async () => { pending.removeAttribute("data-kb-deferred"); await Promise.resolve(); });
  if (action !== "none") {
    expect(box.scrollTop).toBe(200);
    fireEvent.click(screen.getByRole("button", { name: "下一个匹配" }));
    await waitFor(() => expect(box.scrollTop).not.toBe(200));
  } else expect(box.scrollTop).not.toBe(200);
  expect(client.reply).not.toHaveBeenCalled();
});

it.each(["dialog", "panel"] as const)("returns focus to the draft after jumping to latest in %s, keeping shortcuts usable", async presentation => {
  await import("../../modules/workflow-center/src/conversation-surface-loader").then(module => module.loadConversationSurface());
  const client = clientFixture(), row = task("jump-focus-" + presentation), handlers = props(client);
  const view = render(<TaskConversation {...handlers} task={row} presentation={presentation} />);
  await screen.findByText(`history-${row.sessionId}`);
  const input = screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "继续编辑这份草稿" } });
  input.focus(); input.setSelectionRange(2, 5, "backward"); fireEvent.select(input);
  const box = view.container.querySelector<HTMLElement>(".kb-messages")!;
  Object.defineProperties(box, { scrollHeight: { configurable: true, value: 1200 }, clientHeight: { configurable: true, value: 300 } });
  box.scrollTop = 160; fireEvent.wheel(box, { deltaY: -20 }); fireEvent.scroll(box);
  const latest = screen.getByRole("button", { name: "回到最新" });
  latest.focus(); fireEvent.click(latest);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("继续编辑这份草稿");
  expect([input.selectionStart, input.selectionEnd, input.selectionDirection]).toEqual([2, 5, "backward"]);
  fireEvent.keyDown(document.activeElement!, { key: "f", ctrlKey: true });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "搜索当前对话" }));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(document.activeElement).toBe(input); expect(handlers.close).not.toHaveBeenCalled();
  expect(client.reply).not.toHaveBeenCalled();
});

it("updates from the selected session stream without stealing scroll or sending a message", async () => {
  const client = clientFixture(), handlers = props(client), row = task("task-stream-123");
  const resizeCallbacks = new Map<Element, () => void>();
  const disconnects: ReturnType<typeof vi.fn>[] = [];
  vi.stubGlobal("ResizeObserver", class {
    disconnect = vi.fn();
    constructor(private callback: () => void) { disconnects.push(this.disconnect); }
    observe(target: Element) { resizeCallbacks.set(target, this.callback); }
  });
  let receive!: (messages: LocalMessages) => void;
  const signals: AbortSignal[] = [];
  const watchMessages = vi.fn((_id: string, callback: typeof receive, signal: AbortSignal) => {
    receive = callback; signals.push(signal); callback(details(row.sessionId!));
    return new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
  });
  const view = render(<TaskConversation {...handlers} client={{ ...client, watchMessages } as unknown as ReturnType<typeof createLocalSessionClient>} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  const viewport = view.container.querySelector<HTMLDivElement>(".kb-messages")!;
  const resized = resizeCallbacks.get(viewport)!;
  expect(resized).toBeTypeOf("function");
  Object.defineProperties(viewport, { scrollHeight: { configurable: true, value: 1200 }, clientHeight: { configurable: true, value: 300 } });
  fireEvent.wheel(viewport, { deltaY: -20 });
  viewport.scrollTop = 160; fireEvent.scroll(viewport);
  act(() => receive({ ...details(row.sessionId!), messages: [{ role: "assistant", text: "native updated text" }] }));
  await screen.findByText("native updated text");
  await act(async () => { resized(); await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  expect(viewport.scrollTop).toBe(160);
  fireEvent.click(screen.getByRole("button", { name: "回到最新" }));
  expect(viewport.scrollTop).toBe(1200);
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1400 });
  await act(async () => { resized(); await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  expect(viewport.scrollTop).toBe(1400);
  expect(client.messages).not.toHaveBeenCalled(); expect(client.reply).not.toHaveBeenCalled();
  act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange")); });
  expect(signals[0].aborted).toBe(true);
  act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: false }); document.dispatchEvent(new Event("visibilitychange")); });
  expect(watchMessages).toHaveBeenCalledTimes(2);
  view.unmount(); expect(signals[1].aborted).toBe(true);
  for (const disconnect of disconnects) expect(disconnect).toHaveBeenCalledOnce();
});

it("preserves the draft for IME, shifted or repeated Enter", async () => {
  const client = clientFixture(), row = task("task-ime-123");
  render(<TaskConversation {...props(client)} task={row} presentation="panel" />);
  const composer = screen.getByRole("textbox", { name: "补充需求" });
  fireEvent.change(composer, { target: { value: "正在输入" } });
  fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
  fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(composer, { key: "Enter", repeat: true });
  expect(client.reply).not.toHaveBeenCalled();
  expect((composer as HTMLTextAreaElement).value).toBe("正在输入");
});

it("falls back to read-only history when streaming is unavailable", async () => {
  const client = clientFixture(), row = task("task-fallback-123");
  const watchMessages = vi.fn().mockRejectedValue(new Error("unsupported stream"));
  render(<TaskConversation {...props(client)} client={{ ...client, watchMessages } as unknown as ReturnType<typeof createLocalSessionClient>} task={row} presentation="panel" />);
  await screen.findByText(`history-${row.sessionId}`);
  expect(watchMessages).toHaveBeenCalledTimes(1); expect(client.messages).toHaveBeenCalledTimes(1);
  expect(client.reply).not.toHaveBeenCalled();
});

it("refreshes a stalled original history without replacing the draft or accepting late stream data", async () => {
  const timeout = vi.spyOn(globalThis, "setTimeout");
  const client = clientFixture(), row = task("history-stall"), handlers = props(client);
  let receive!: (value: LocalMessages) => void, streamSignal!: AbortSignal, activity!: () => void;
  Object.assign(client, { watchMessages: vi.fn((_id, callback, signal, onActivity) => { receive = callback; streamSignal = signal; activity = onActivity; callback(details(row.sessionId!)); return new Promise(() => {}); }) });
  const updated = { ...details(row.sessionId!), messages: [{ role: "assistant", text: "最新原会话" }] };
  client.messages.mockResolvedValue(updated);
  render(<TaskConversation {...handlers} task={row} presentation="panel" />);
  const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: "未发送草稿" } });
  const initial = timeout.mock.calls.filter(([, delay]) => delay === 30000).length;
  act(() => activity());
  expect(timeout.mock.calls.filter(([, delay]) => delay === 30000).length).toBe(initial + 1);
  const watchdog = timeout.mock.calls.findLast(([, delay]) => delay === 30000)?.[0] as (() => void) | undefined;
  expect(watchdog).toBeDefined(); act(() => watchdog!());
  expect(streamSignal.aborted).toBe(true);
  await waitFor(() => expect(client.messages).toHaveBeenCalledTimes(1));
  await screen.findByText("最新原会话");
  act(() => receive({ ...updated, messages: [{ role: "assistant", text: "旧连接迟到" }] }));
  expect(screen.queryByText("旧连接迟到")).toBeNull();
  expect(input.value).toBe("未发送草稿"); expect(client.reply).not.toHaveBeenCalled();
});

it("restarts fallback history after visibility changes even when the old read never settles", async () => {
  const client = clientFixture(), row = task("fallback-visibility");
  let oldRead!: (value: LocalMessages) => void, newRead!: (value: LocalMessages) => void;
  const stale = { ...details(row.sessionId!), messages: [{ role: "assistant", text: "过期历史" }] } as LocalMessages;
  const fresh = { ...details(row.sessionId!), messages: [{ role: "assistant", text: "最新历史" }] } as LocalMessages;
  client.messages.mockImplementationOnce(() => new Promise(resolve => { oldRead = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { newRead = resolve; }));
  const watchMessages = vi.fn().mockRejectedValue(new Error("unsupported stream"));
  const intervals = vi.spyOn(globalThis, "setInterval");
  try {
    render(<TaskConversation {...props(client)} client={{ ...client, watchMessages } as unknown as ReturnType<typeof createLocalSessionClient>} task={row} presentation="panel" />);
    await waitFor(() => expect(client.messages).toHaveBeenCalledTimes(1));
    const input = screen.getByRole("textbox", { name: "补充需求" });
    fireEvent.change(input, { target: { value: "未发送的草稿" } });
    act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: true }); document.dispatchEvent(new Event("visibilitychange")); });
    expect(client.messages.mock.calls[0][1].aborted).toBe(true);
    act(() => { Object.defineProperty(document, "hidden", { configurable: true, value: false }); document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(client.messages).toHaveBeenCalledTimes(2));
    await act(async () => oldRead(stale));
    expect(screen.queryByText("过期历史")).toBeNull();
    const tick = intervals.mock.calls.filter(call => call[1] === 5000).at(-1)?.[0];
    expect(tick).toBeTypeOf("function");
    await act(async () => { (tick as () => void)(); });
    expect(client.messages).toHaveBeenCalledTimes(2);
    await act(async () => newRead(fresh));
    await screen.findByText("最新历史");
    expect((input as HTMLTextAreaElement).value).toBe("未发送的草稿");
    expect(client.reply).not.toHaveBeenCalled();
  } finally { Object.defineProperty(document, "hidden", { configurable: true, value: false }); }
});

it("restores the draft for each OpenCode database when two stores share one native ID", async () => {
  const client = Object.assign(clientFixture(), { draftScope: () => "one-shared-task-db" });
  const handlers = props(client);
  const rows = ["a", "b"].map(key => {
    const row = task("opencode-card-" + key);
    row.tool = "opencode"; row.sessionId = "opencode:store-" + key.repeat(64) + ":ses_same";
    row.session = { ...row.session!, id: row.sessionId, tool: "opencode", nativeId: "ses_same", replySupported: false };
    return row;
  });
  for (const [index, previous] of [[0, ""], [1, ""], [0, "draft 0"], [1, "draft 1"]] as const) {
    const view = render(<TaskConversation {...handlers} task={rows[index]} />);
    const input = await screen.findByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement;
    expect(input.value).toBe(previous);
    if (!previous) fireEvent.change(input, { target: { value: "draft " + index } });
    view.unmount();
  }
  expect(client.reply).not.toHaveBeenCalled();
});

it("reviews an ambiguous old receipt only after explicit confirmation for the current database", async () => {
  const scope = "c".repeat(64), token = "a".repeat(64);
  const snapshot = { status: "idle", messages: [], permissions: [], pendingQuestions: 0, pendingDelivery: false, unconfirmedApprovals: [], unconfirmedQuestions: [] };
  const read = vi.fn().mockResolvedValueOnce({ ...snapshot, legacyReviewToken: token, pendingDelivery: true }).mockResolvedValue(snapshot);
  const review = vi.fn().mockResolvedValue({ status: "acknowledged", sessionId: "ses_same", storeScope: scope, operation: "legacy", targetId: token });
  const client = { sourceLiveView: read, sourceLiveAcknowledge: review } as unknown as ReturnType<typeof createLocalSessionClient>;
  render(<SourceLiveStatus taskId="blue" sessionId={`opencode:store-${scope}:ses_same`} revision={2} client={client} onView={vi.fn()} resetKey={0} refreshKey={0} disabled={false} />);
  fireEvent.click(screen.getByRole("button", { name: "查看 OpenCode 原端" }));
  fireEvent.click(await screen.findByText("核验后解除等待"));
  const button = screen.getByText("确认解除等待") as HTMLButtonElement;
  expect(button.disabled).toBe(true);
  fireEvent.click(screen.getByRole("checkbox", { name: /我已在原端核验/ }));
  fireEvent.click(button);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(review).toHaveBeenCalledExactlyOnceWith("blue", 2, "legacy", token, expect.any(AbortSignal));
  expect(screen.queryByText("核验后解除等待")).toBeNull();
});

function legacyReviewFixture(stream = false) {
  const old = { ...task("old-card"), sessionId: "opencode:ses_shared", tool: "opencode", session: null,
    disposition: "archive" as const, manualLane: true, lane: "done" as const };
  const card = (id: string, digit: string) => ({ ...task(id), tool: "opencode",
    sessionId: "opencode:store-" + digit.repeat(64) + ":ses_shared", session: null });
  const red = card("red-card", "a"), blue = card("blue-card", "b");
  const rows = [old, red, blue];
  const client = { ...clientFixture(), board: vi.fn(async (): Promise<{ tasks: BoardTask[] }> => ({ tasks: rows })),
    watchMessages: stream ? vi.fn().mockRejectedValue(Error("offline")) : undefined };
  const storage = (row: BoardTask) => composerStorage(client, "source", JSON.stringify([row.id, row.sessionId]));
  storage(old).save({ text: "保留旧卡原文", model: "old-model" });
  const p = props(client);
  const view = render(<TaskConversation {...p} task={old} presentation="panel" />);
  return { ...view, old, red, blue, rows, client, p, storage };
}

it("opens an unmounted legacy card without polling history and resumes reading when its session is mounted", async () => {
  const h = legacyReviewFixture(true);
  await screen.findByRole("button", { name: "核对旧卡来源" });
  expect(h.client.watchMessages).not.toHaveBeenCalled();
  expect(h.client.messages).not.toHaveBeenCalled();
  expect(h.client.models).not.toHaveBeenCalled();
  expect(screen.getByText(/旧卡未记录数据库/)).toBeTruthy();
  const mounted = { ...h.old, session: details(h.old.sessionId).session };
  h.rerender(<TaskConversation {...h.p} task={mounted} presentation="panel" />);
  await screen.findByText("history-" + h.old.sessionId);
  h.rerender(<TaskConversation {...h.p} task={h.old} presentation="panel" />);
  await screen.findByText(/旧卡未记录数据库/);
  expect(screen.queryByText("history-" + h.old.sessionId)).toBeNull();
  h.client.watchMessages!.mockClear();
  h.client.messages.mockClear();
  h.rerender(<TaskConversation {...h.p} task={h.red} presentation="panel" />);
  await screen.findByText(/此卡的 OpenCode 数据库未连接/);
  expect(screen.queryByRole("button", { name: "核对旧卡来源" })).toBeNull();
  expect(h.client.watchMessages).not.toHaveBeenCalled();
  expect(h.client.messages).not.toHaveBeenCalled();
});

it("copies only confirmed legacy draft text and applies progress only on a separate click", async () => {
  const h = legacyReviewFixture();
  const sourceBefore = h.storage(h.old).read();
  const open = await screen.findByRole("button", { name: "核对旧卡来源" });
  expect(h.client.board).not.toHaveBeenCalled();
  fireEvent.click(open);
  const select = await screen.findByRole("combobox", { name: "目标来源" });
  await waitFor(() => expect((select as HTMLSelectElement).options.length).toBe(3));
  expect((select as HTMLSelectElement).value).toBe("");
  fireEvent.change(select, { target: { value: h.blue.id } });
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  await screen.findByText("草稿副本已保存到所选卡。旧卡保留原文。");
  expect(h.storage(h.blue).read().value).toMatchObject({ text: "保留旧卡原文", model: "" });
  expect(h.storage(h.red).read()).toEqual({});
  expect(h.storage(h.old).read()).toEqual(sourceBefore);
  expect(h.p.organize).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "将所选卡进度设为「已完成」" }));
  await waitFor(() => expect(h.p.organize).toHaveBeenCalledWith([h.blue], "done"));
  expect(h.client.reply).not.toHaveBeenCalled();
  h.rerender(<TaskConversation {...h.p} task={h.blue} presentation="panel" />);
  await waitFor(() => expect((screen.getByRole("textbox", { name: "补充需求" }) as HTMLTextAreaElement).value).toBe("保留旧卡原文"));
});

it("keeps existing target decisions and rejects a target revision changed after selection", async () => {
  const h = legacyReviewFixture();
  h.red.manualLane = true;
  h.storage(h.red).save({ text: "现有草稿", model: "red-model" });
  fireEvent.click(await screen.findByRole("button", { name: "核对旧卡来源" }));
  const select = await screen.findByRole("combobox", { name: "目标来源" });
  await waitFor(() => expect((select as HTMLSelectElement).options.length).toBe(3));
  fireEvent.change(select, { target: { value: h.red.id } });
  expect((screen.getByRole("button", { name: "复制草稿到所选卡" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "将所选卡进度设为「已完成」" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(select, { target: { value: h.blue.id } });
  h.client.board.mockResolvedValue({ tasks: [h.old, h.red, { ...h.blue, revision: h.blue.revision + 1 }] });
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  await screen.findByText("目标卡已变化，请重新选择。");
  expect(h.storage(h.blue).read()).toEqual({});
  expect(h.storage(h.red).read().value).toEqual({ text: "现有草稿", model: "red-model" });
  expect(h.p.organize).not.toHaveBeenCalled();
});

it("drops an in-flight legacy copy after closing the source review", async () => {
  const h = legacyReviewFixture();
  const toggle = await screen.findByRole("button", { name: "核对旧卡来源" });
  fireEvent.click(toggle);
  const select = await screen.findByRole("combobox", { name: "目标来源" });
  await waitFor(() => expect((select as HTMLSelectElement).options.length).toBe(3));
  fireEvent.change(select, { target: { value: h.red.id } });
  let finish!: (value: { tasks: typeof h.rows }) => void;
  h.client.board.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  fireEvent.click(toggle);
  await act(async () => finish({ tasks: h.rows }));
  expect(h.storage(h.red).read()).toEqual({});
  expect(h.client.reply).not.toHaveBeenCalled();
});

it("rechecks a newly pending target delivery and leaves a draft empty if saving the copy fails", async () => {
  const h = legacyReviewFixture();
  fireEvent.click(await screen.findByRole("button", { name: "核对旧卡来源" }));
  const select = await screen.findByRole("combobox", { name: "目标来源" });
  await waitFor(() => expect((select as HTMLSelectElement).options.length).toBe(3));
  fireEvent.change(select, { target: { value: h.blue.id } });
  const copy = screen.getByRole("button", { name: "复制草稿到所选卡" });
  const pending: BoardTask["session"] = { ...details(h.blue.sessionId).session, lastReply: { id: "pending", sessionId: h.blue.sessionId, status: "unconfirmed", answer: "", error: "" } };
  h.client.board.mockResolvedValueOnce({ tasks: [h.old, h.red, { ...h.blue, session: pending }] });
  fireEvent.click(copy);
  await screen.findByText(/未复制。/);
  expect(h.storage(h.blue).read()).toEqual({});
  fireEvent.click(screen.getByRole("button", { name: "刷新候选" }));
  await waitFor(() => expect((copy as HTMLButtonElement).disabled).toBe(false));
  const write = vi.spyOn(Object.getPrototypeOf(window.sessionStorage), "setItem").mockImplementation(() => { throw Error("quota"); });
  try {
    fireEvent.click(copy);
    await screen.findByText(/未复制。/);
    expect(write).toHaveBeenCalled();
    expect(h.storage(h.blue).read()).toEqual({});
    expect((copy as HTMLButtonElement).disabled).toBe(false);
  } finally { write.mockRestore(); }
});

it("offers a moved database only for an offline scoped card and rechecks the mounted destination before copying", async () => {
  const h = legacyReviewFixture();
  const original = { ...h.red, manualLane: true, lane: "done" as const };
  const moved = { ...h.blue, session: details(h.blue.sessionId).session };
  const unrelated = { ...moved, id: "other-task", sessionId: moved.sessionId + "2", session: details(moved.sessionId + "2").session };
  const list = [h.old, original, moved, unrelated];
  h.client.board.mockResolvedValue({ tasks: list });
  h.rerender(<TaskConversation {...h.p} task={original} presentation="panel" />);
  fireEvent.change(await screen.findByRole("textbox", { name: "补充需求" }), { target: { value: "搬家前的文字" } });
  fireEvent.click(await screen.findByRole("button", { name: "核对搬家后的数据库" }));
  const select = await screen.findByRole("combobox", { name: "目标来源" }) as HTMLSelectElement;
  await waitFor(() => expect(Array.from(select.options, option => option.value)).toEqual(["", moved.id]));
  expect(select.value).toBe("");
  fireEvent.change(select, { target: { value: moved.id } });
  h.client.board.mockResolvedValueOnce({ tasks: [{ ...original, session: details(original.sessionId).session }, moved] });
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  await screen.findByText("旧卡已变化，请刷新看板后重新核对。");
  expect(h.storage(moved).read()).toEqual({});
  fireEvent.click(screen.getByRole("button", { name: "刷新候选" }));
  await waitFor(() => expect(select.options.length).toBe(2));
  fireEvent.change(select, { target: { value: moved.id } });
  h.client.board.mockResolvedValueOnce({ tasks: [original, { ...moved, session: null }] });
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  await screen.findByText("目标卡已变化，请重新选择。");
  expect(h.storage(moved).read()).toEqual({});
  fireEvent.click(screen.getByRole("button", { name: "刷新候选" }));
  await waitFor(() => expect(select.options.length).toBe(2));
  fireEvent.change(select, { target: { value: moved.id } });
  fireEvent.click(screen.getByRole("button", { name: "复制草稿到所选卡" }));
  await screen.findByText("草稿副本已保存到所选卡。旧卡保留原文。");
  expect(h.storage(moved).read().value).toMatchObject({ text: "搬家前的文字" });
  expect(h.p.organize).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "将所选卡进度设为「已完成」" }));
  await waitFor(() => expect(h.p.organize).toHaveBeenCalledExactlyOnceWith([moved], "done"));
  h.rerender(<TaskConversation {...h.p} task={moved} presentation="panel" />);
  expect(screen.queryByRole("button", { name: "核对搬家后的数据库" })).toBeNull();
  expect(h.client.reply).not.toHaveBeenCalled();
});

function dshMarkFixture() {
  const { red, blue, client, p, rerender } = legacyReviewFixture();
  const mark = "opencode:ses_shared";
  client.task.mockResolvedValue(blue);
  rerender(<TaskConversation {...p} task={blue} presentation="panel" />);
  const upload = (board: object, name = "handoff-board.json") => fireEvent.change(screen.getByLabelText("选择 DSH 标记文件"), {
    target: { files: [{ name, text: async () => JSON.stringify(board) }] },
  });
  return { red, blue, client, p, rerender, mark, upload };
}

it("applies just one chosen DSH mark on the open card and preserves conflicting manual progress", async () => {
  const h = dshMarkFixture();
  fireEvent.click(await screen.findByRole("button", { name: "会话设置" }));
  h.upload({ lanes: { [h.mark]: "done", [h.red.sessionId]: "incomplete" }, disposition: { [h.mark]: "archive", [h.blue.sessionId]: "trash" } });
  const select = await screen.findByRole("combobox", { name: "选取 DSH 标记" }) as HTMLSelectElement;
  expect(screen.getByText("已读取 handoff-board.json")).toBeTruthy();
  expect(Array.from(select.options, item => item.value)).toEqual(["", h.blue.sessionId, h.mark]);
  expect(h.p.organize).not.toHaveBeenCalled();
  fireEvent.change(select, { target: { value: h.mark } });
  fireEvent.click(screen.getByRole("button", { name: "确认将当前卡进度设为「已完成」" }));
  await waitFor(() => expect(h.p.organize).toHaveBeenCalledExactlyOnceWith([h.blue], "done"));
  const changed = { ...h.blue, lane: "todo" as const, revision: 2, manualLane: true };
  h.client.task.mockResolvedValue(changed);
  h.rerender(<TaskConversation {...h.p} task={changed} presentation="panel" />);
  expect(screen.queryByRole("button", { name: "确认将当前卡进度设为「已完成」" })).toBeNull();
  fireEvent.change(select, { target: { value: h.blue.sessionId } });
  fireEvent.click(screen.getByRole("button", { name: "确认将当前卡移入回收站" }));
  await waitFor(() => expect(h.p.organize).toHaveBeenLastCalledWith([changed], "trash"));
  expect(h.client.reply).not.toHaveBeenCalled();
});

it("keeps the reviewed filename after cancelling and clears the prior choice when reading a replacement", async () => {
  const h = dshMarkFixture();
  fireEvent.click(await screen.findByRole("button", { name: "会话设置" }));
  const fileInput = screen.getByLabelText("选择 DSH 标记文件");
  const openPicker = vi.spyOn(fileInput, "click");
  fireEvent.click(screen.getByRole("button", { name: "核对 DSH 标记文件" }));
  expect(openPicker).toHaveBeenCalledOnce();
  h.upload({ lanes: { [h.mark]: "done" } });
  fireEvent.change(await screen.findByRole("combobox", { name: "选取 DSH 标记" }), { target: { value: h.mark } });
  fireEvent(fileInput, new Event("cancel", { bubbles: true }));
  expect(screen.getByText("已读取 handoff-board.json")).toBeTruthy();
  expect(screen.getByRole("button", { name: /确认将当前卡进度/ })).toBeTruthy();
  expect(h.p.organize).not.toHaveBeenCalled();
  h.upload({ lanes: { "opencode:ses_unrelated": "done" } }, "another-board.json");
  expect(screen.queryByRole("button", { name: /确认将当前卡进度/ })).toBeNull();
  await screen.findByText("已读取 another-board.json");
  expect(screen.queryByText("已读取 handoff-board.json")).toBeNull();
  expect(screen.queryByRole("combobox", { name: "选取 DSH 标记" })).toBeNull();
  expect(h.p.organize).not.toHaveBeenCalled();
});

it("rejects a stale DSH target and discards a delayed confirmation after settings close", async () => {
  const h = dshMarkFixture();
  const settings = await screen.findByRole("button", { name: "会话设置" });
  fireEvent.click(settings);
  h.upload({ lanes: { [h.mark]: "running" }, disposition: { [h.mark]: "archive" } });
  const select = await screen.findByRole("combobox", { name: "选取 DSH 标记" });
  fireEvent.change(select, { target: { value: h.mark } });
  expect(screen.queryByRole("button", { name: /确认将当前卡进度/ })).toBeNull();
  h.client.task.mockResolvedValueOnce({ ...h.blue, revision: 17 });
  fireEvent.click(screen.getByRole("button", { name: "确认归档当前卡" }));
  await screen.findByText("当前卡已变化，请刷新后重新核对。");
  fireEvent.change(select, { target: { value: h.mark } });
  let finish!: (row: BoardTask) => void;
  h.client.task.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "确认归档当前卡" }));
  fireEvent.click(settings);
  await act(async () => finish(h.blue));
  expect(h.p.organize).not.toHaveBeenCalled();
});

async function openPortableDraft() {
  fireEvent.click(await screen.findByRole("button", { name: "会话设置" }));
  fireEvent.click(await screen.findByRole("button", { name: "跨设备接续草稿" }));
}

it("selects the full portable draft for keyboard copying when the host denies clipboard access", async () => {
  const writeText = vi.fn().mockRejectedValue(new DOMException("denied", "NotAllowedError"));
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const h = legacyReviewFixture();
  await openPortableDraft();
  const exported = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "传到另一设备的草稿副本" });
  fireEvent.click(screen.getByRole("button", { name: "复制跨设备草稿" }));
  await screen.findByText("已选中草稿副本，请按 ⌘/Ctrl+C 复制。");
  expect(document.activeElement).toBe(exported);
  expect([exported.selectionStart, exported.selectionEnd]).toEqual([0, exported.value.length]);
  expect(writeText).toHaveBeenCalledExactlyOnceWith(exported.value);
  expect(h.storage(h.old).read().value).toMatchObject({ text: "保留旧卡原文" });
  expect(h.client.reply).not.toHaveBeenCalled();
});

it("transfers only draft text across separate boards and store scopes, with explicit target confirmation", async () => {
  const h = legacyReviewFixture();
  await openPortableDraft();
  const encoded = (screen.getByRole("textbox", { name: "传到另一设备的草稿副本" }) as HTMLTextAreaElement).value;
  expect(JSON.parse(encoded)).toEqual({ format: "newma.session-draft.v1", source: h.old.sessionId, text: "保留旧卡原文" });
  expect(h.storage(h.old).read().value).toMatchObject({ text: "保留旧卡原文", model: "old-model" });
  h.unmount();
  const dest = clientFixture(), row = h.blue, p = props(dest);
  dest.task.mockResolvedValue(row);
  const storage = composerStorage(dest, "source", JSON.stringify([row.id, row.sessionId]));
  storage.save({ text: "", model: "destination-model" });
  render(<TaskConversation {...p} task={row} presentation="panel" />);
  await openPortableDraft();
  const input = screen.getByRole("textbox", { name: "粘贴另一设备的草稿副本" });
  fireEvent.change(input, { target: { value: encoded.replace("opencode:ses_shared", "opencode:ses_other") } });
  await screen.findByText("工具或原生会话 ID 与当前卡不一致。");
  expect(screen.queryByRole("button", { name: "确认保存到当前卡的空草稿" })).toBeNull();
  fireEvent.change(input, { target: { value: encoded } });
  await screen.findByText("保留旧卡原文");
  expect(storage.read().value).toEqual({ text: "", model: "destination-model" });
  fireEvent.click(screen.getByRole("button", { name: "确认保存到当前卡的空草稿" }));
  await screen.findByText("已保存到当前卡的草稿，发送前仍可编辑。");
  expect(storage.read().value).toMatchObject({ text: "保留旧卡原文", model: "destination-model" });
  expect(screen.queryByRole("textbox", { name: "粘贴另一设备的草稿副本" })).toBeNull();
  expect(dest.reply).not.toHaveBeenCalled();
});

it("blocks cross-device copies when a delivery becomes unknown and discards a confirmation after closing", async () => {
  const h = legacyReviewFixture();
  h.rerender(<TaskConversation {...h.p} task={h.blue} presentation="panel" />);
  await openPortableDraft();
  const encoded = JSON.stringify({ format: "newma.session-draft.v1", source: h.red.sessionId, text: "另一台电脑的文字" });
  fireEvent.change(screen.getByRole("textbox", { name: "粘贴另一设备的草稿副本" }), { target: { value: encoded } });
  const confirm = screen.getByRole("button", { name: "确认保存到当前卡的空草稿" });
  h.client.task.mockResolvedValueOnce({ ...h.blue, session: { ...details(h.blue.sessionId).session, lastReply: {
    status: "unconfirmed", id: "unknown", sessionId: h.blue.sessionId, answer: "", error: "" } } });
  fireEvent.click(confirm);
  await screen.findByText("当前卡状态已变化，请刷新后重新核对。");
  expect(h.storage(h.blue).read()).toEqual({});
  let finish!: (value: BoardTask) => void;
  h.client.task.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(confirm);
  fireEvent.click(screen.getByRole("button", { name: "跨设备接续草稿" }));
  await act(async () => finish(h.blue));
  expect(h.storage(h.blue).read()).toEqual({});
  expect(h.client.reply).not.toHaveBeenCalled();
});
