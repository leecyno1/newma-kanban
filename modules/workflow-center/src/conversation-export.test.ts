import { expect, it, vi } from "vitest";
import { collectConversationExport, conversationExportBlob, conversationExportFilename } from "./conversation-export";
import type { BoardTask, ConversationExportRun, LocalMessages, createLocalSessionClient } from "./local-session-client";

const task = { id: "export-task", title: "公开合成任务", description: "检查接口", project: "sample", tool: "codex", sessionId: null } as BoardTask;
const run = (id: string): ConversationExportRun => ({ id, startedAt: id, completedAt: null, status: "completed", adapter: "codex-native", model: "synthetic",
  attachmentIds: [], warnings: [], blocks: [{ anchor: "text:a", label: "Agent 回复", text: "回复" + id }] });
const page = (ids: string[], nextCursor: string | null = null) => ({ taskId: task.id, runs: ids.map(run), totalRuns: 3, nextCursor });
const asClient = (value: unknown) => value as ReturnType<typeof createLocalSessionClient>;
const messagePage = (texts: string[], nextCursor: string | null = null): LocalMessages => ({ session: { id: "codex:source" } as LocalMessages["session"],
  sourceId: "stable", historyNote: "公开文本投影", nextCursor, messages: texts.map(text => ({ id: text, role: "assistant", text })) });

it("exports all pages in chronological order independently of the displayed runs", async () => {
  const exportTaskHistory = vi.fn().mockResolvedValueOnce(page(["3", "2"], "older")).mockResolvedValueOnce(page(["1"]));
  const progress = vi.fn();
  const result = await collectConversationExport(asClient({ exportTaskHistory }), task, false, new AbortController().signal, progress);
  expect(result.runs.map(value => value.id)).toEqual(["1", "2", "3"]);
  expect(exportTaskHistory.mock.calls.map(call => call[2])).toEqual([undefined, "older"]);
  expect(progress).toHaveBeenLastCalledWith({ runs: 3, totalRuns: 3, messages: 0 });
});

it.each([false, true])("reads and separates every original source page (adopted=%s), keeps newest overlap and excludes reasoning", async adopted => {
  const reader = vi.fn().mockResolvedValueOnce(messagePage(["newer"], "older"))
    .mockResolvedValueOnce({ ...messagePage(["oldest", "newer"]), messages: [...messagePage(["oldest", "newer"]).messages,
      { id: "hidden", role: "reasoning", text: "PRIVATE_REASONING" }] });
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page([])), messages: reader, sourceHistory: reader };
  const selected = { ...task, sessionId: "codex:source", ...(adopted ? { nativeSource: { sessionId: "codex:source" } as BoardTask["nativeSource"] } : {}) };
  const result = await collectConversationExport(asClient(api), selected, true, new AbortController().signal, vi.fn());
  expect(result.sourceMessages.map(value => value.text)).toEqual(["oldest", "newer"]);
  expect(reader.mock.calls.map(call => call[2])).toEqual([undefined, "older"]);
  expect(JSON.stringify(result)).not.toContain("PRIVATE_REASONING");
});

it("exports live OpenCode public history with explicit truncation and tool-overview boundaries", async () => {
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page([])), sourceLiveConfigured: () => true,
    sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messagesTruncated: true, historyCursor: "older",
      messages: [{ id: "new", role: "assistant", text: "较新", truncated: true }] }),
    sourceLiveHistory: vi.fn().mockResolvedValue({ messages: [{ id: "old", role: "user", text: "较早" }], nextCursor: null }) };
  const result = await collectConversationExport(asClient(api), { ...task, source: "session", tool: "opencode", sessionId: "opencode:synthetic" }, true, new AbortController().signal, vi.fn());
  expect(result.sourceMessages.map(message => message.id)).toEqual(["old", "new"]);
  expect(result.notes).toContain("原端部分长消息已截断。");
  expect(api.sourceLiveHistory).toHaveBeenCalledOnce();
});

it.each(["source", "adopted", "live"] as const)("keeps message completeness visible in %s JSON and Markdown exports", async source => {
  const messages = [
    { id: "complete", role: "user", text: "完整问题", truncated: false },
    { id: "partial", role: "assistant", text: "只有前段", truncated: true, textDetailAvailable: true },
    { id: "tools", role: "assistant", text: "工具概览缺失", toolsTruncated: true },
  ];
  const reader = vi.fn().mockResolvedValue({ ...messagePage([]), messages });
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page([])), messages: reader, sourceHistory: reader,
    sourceLiveConfigured: () => true, sourceLiveView: vi.fn().mockResolvedValue({ status: "idle", messages, messagesTruncated: false }),
    sourceLiveText: vi.fn() };
  const selected = { ...task, sessionId: "codex:source", ...(source === "adopted" ? { nativeSource: { sessionId: "codex:source" } as BoardTask["nativeSource"] } : {}),
    ...(source === "live" ? { tool: "opencode", source: "session" as const } : {}) };
  const result = await collectConversationExport(asClient(api), selected, true, new AbortController().signal, vi.fn());
  const saved = JSON.parse(await conversationExportBlob(result, "json").text());
  expect(saved.sourceMessages[1]).toMatchObject({ text: "只有前段", truncated: true });
  expect(saved.sourceMessages[2].toolsTruncated).toBe(true);
  expect(saved.sourceMessages[1]).not.toHaveProperty("textDetailAvailable");
  expect(result.notes).toContain("原端部分长消息已截断。");
  const markdown = await conversationExportBlob(result, "markdown").text();
  expect(markdown).toContain("只有前段\n\n> 本条正文已截断，仅包含读取到的片段。\n\n");
  expect(markdown).toContain("工具概览缺失\n\n> 本条工具概览已截断。\n\n");
  expect(markdown.match(/本条正文已截断/g)).toHaveLength(1);
  expect(api.sourceLiveText).not.toHaveBeenCalled();
});

it("does not report private-message truncation as a public conversation gap", async () => {
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page([])), messages: vi.fn().mockResolvedValue({ ...messagePage(["完整回复"]),
    messages: [...messagePage(["完整回复"]).messages, { id: "private", role: "reasoning", text: "PRIVATE_REASONING", truncated: true }] }) };
  const result = await collectConversationExport(asClient(api), { ...task, sessionId: "codex:source" }, true, new AbortController().signal, vi.fn());
  expect(result.notes).not.toContain("原端部分长消息已截断。");
  expect(JSON.stringify(result)).not.toContain("PRIVATE_REASONING");
  expect(await conversationExportBlob(result, "markdown").text()).not.toContain("本条正文已截断");
});

it("marks interrupted original history as partial and never merges another source version", async () => {
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page(["3", "2", "1"])),
    messages: vi.fn().mockResolvedValueOnce(messagePage(["newer"], "older"))
      .mockResolvedValueOnce({ ...messagePage(["OTHER_SOURCE"]), sourceId: "different" }) };
  const result = await collectConversationExport(asClient(api), { ...task, sessionId: "codex:source" }, true, new AbortController().signal, vi.fn());
  expect(result.sourceMessages.map(message => message.text)).toEqual(["newer"]);
  expect(result.notes.some(note => note.includes("仅部分读取"))).toBe(true);
  expect(JSON.stringify(result)).not.toContain("OTHER_SOURCE");
});

it("stops a repeated page instead of producing a complete-looking file", async () => {
  const api = { exportTaskHistory: vi.fn().mockResolvedValue(page([], "repeat")) };
  await expect(collectConversationExport(asClient(api), task, false, new AbortController().signal, vi.fn())).rejects.toThrow("位置没有推进");
  expect(api.exportTaskHistory).toHaveBeenCalledTimes(2);
});

it("cancels a hanging reader and ignores its late result", async () => {
  const controller = new AbortController(); let finish!: (value: ReturnType<typeof page>) => void;
  const exportTaskHistory = vi.fn((_id: string, _signal: AbortSignal) => new Promise<ReturnType<typeof page>>(resolve => { finish = resolve; })), progress = vi.fn();
  const pending = collectConversationExport(asClient({ exportTaskHistory }), task, false, controller.signal, progress);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(exportTaskHistory.mock.calls[0]![1].aborted).toBe(true);
  finish(page(["LATE"])); await Promise.resolve();
  expect(progress).not.toHaveBeenCalled();
});

it("rejects a connection scope change before accepting a response", async () => {
  let scope = "first";
  const api = { draftScope: () => scope, exportTaskHistory: vi.fn(async () => { scope = "second"; return page([]); }) };
  await expect(collectConversationExport(asClient(api), task, false, new AbortController().signal, vi.fn())).rejects.toThrow("连接已变化");
});

it("creates Markdown with safe code fences, JSON public data, and a local filename", async () => {
  const api = { exportTaskHistory: vi.fn().mockResolvedValue({ ...page(["1"]), totalRuns: 1 }) };
  const result = await collectConversationExport(asClient(api), task, false, new AbortController().signal, vi.fn());
  result.runs[0]!.blocks.push({ anchor: "tool:shell", label: "工具", text: "```\n命令输出\n```" });
  const markdown = await conversationExportBlob(result, "markdown").text();
  expect(markdown).toContain("````\n```\n命令输出\n```\n````");
  expect(markdown).toContain("原会话公开记录"); expect(markdown).toContain("请求模型：synthetic");
  expect(JSON.parse(await conversationExportBlob(result, "json").text()).runs[0].id).toBe("1");
  expect(conversationExportFilename("../任务\n:a/b", "markdown")).toBe("看板-.._任务__a_b.md");
});
