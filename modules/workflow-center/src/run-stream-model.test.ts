import { expect, it } from "vitest";
import { applyRunEvent, EMPTY_RUN_STREAM } from "./run-stream-model";

it("keeps explicit child types across sparse output without inferring from tool names", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data: {
    kind: "tool", itemId: "child", name: "Agent", status: "completed", ...data } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { subtaskId: "child-id" }));
  expect(state.tools.child?.subtaskType).toBeUndefined();
  state = applyRunEvent(state, event(2, { subtaskType: "local_agent" }));
  state = applyRunEvent(state, event(3, { childOutput: "reply" }));
  expect(state.tools.child?.subtaskType).toBe("local_agent");
  state = applyRunEvent(state, event(4, { subtaskType: "local_bash" }));
  expect(state.tools.child?.subtaskType).toBe("local_bash");
  state = applyRunEvent(state, event(5, { subtaskType: null }));
  expect(state.tools.child?.subtaskType).toBeUndefined();
});

it("replaces child usage snapshots without adding them to parent usage or leaking between children", () => {
  const event = (sequence: number, itemId: string, extra: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress",
    data: { kind: "tool", itemId, name: "子任务", status: "running", ...extra } });
  const progress = { totalTokens: 1200, toolUses: 3, durationMs: 2400, lastToolName: "Read" };
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, "child-a", { subtaskId: "a", subtaskProgress: progress }));
  state = applyRunEvent(state, event(2, "child-a", { subtaskProgress: progress }));
  state = applyRunEvent(state, event(3, "child-a", { childOutput: "reply" }));
  state = applyRunEvent(state, event(4, "child-b", { subtaskId: "b" }));
  expect(state.tools["child-a"]?.subtaskProgress).toEqual(progress);
  expect(state.tools["child-b"]?.subtaskProgress).toBeUndefined();
  expect(state.usage).toBeUndefined();
  state = applyRunEvent(state, event(5, "child-a", { subtaskProgress: { totalTokens: 0, toolUses: false, durationMs: -1 } }));
  expect(state.tools["child-a"]?.subtaskProgress).toEqual({ totalTokens: 0 });
  state = applyRunEvent(state, event(6, "child-a", { subtaskProgress: {}, status: "completed" }));
  expect(state.tools["child-a"]?.subtaskProgress).toBeUndefined();
});

it("merges sparse account limits per bucket without confusing them with token usage", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data: {
    kind: "rate-limits", source: "codex", scope: "account", id: "codex", observedAt: 1794000000, ...data } });
  const first = applyRunEvent(EMPTY_RUN_STREAM, event(1, { name: "Codex", primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: { usedPercent: 90 } }));
  const next = applyRunEvent(first, event(2, { name: null, primary: null, secondary: { usedPercent: 25 } }));
  expect(next.rateLimits).toEqual([{ source: "codex", scope: "account", id: "codex", name: "Codex", observedAt: 1794000000,
    primary: { usedPercent: 0, windowDurationMins: 300 }, secondary: { usedPercent: 25 } }]);
  expect(first.rateLimits?.[0]?.secondary?.usedPercent).toBe(90);
  const other = applyRunEvent(next, event(3, { id: "other-model", primary: { usedPercent: 100, resetsAt: 1794100000 }, credits: { balance: "not visible" } }));
  expect(other.rateLimits).toHaveLength(2); expect(other.usage).toBeUndefined();
  expect(JSON.stringify(other.rateLimits)).not.toContain("not visible");
  const invalid = applyRunEvent(other, event(4, { primary: { usedPercent: true }, secondary: { usedPercent: -1 } }));
  expect(invalid.rateLimits).toBe(other.rateLimits);
  expect(applyRunEvent(other, event(4, { source: "unknown", primary: { usedPercent: 70 } })).rateLimits).toBe(other.rateLimits);
  expect(EMPTY_RUN_STREAM.rateLimits).toBeUndefined();
});

it("keeps a native wait plan distinct from measured tool duration, including zero", () => {
  const event = (plannedWaitMs: unknown) => ({ taskId: "owned", sequence: 1, type: "progress", data: {
    kind: "tool", itemId: "wait", name: "等待", status: "running", details: { plannedWaitMs } } });
  for (const value of [0, 60000]) expect(applyRunEvent(EMPTY_RUN_STREAM, event(value)).tools.wait?.details).toEqual({ plannedWaitMs: value });
  for (const value of [false, -1, "60000"]) expect(applyRunEvent(EMPTY_RUN_STREAM, event(value)).tools.wait?.details).toEqual({});
});

it("retains explicit web targets through tool completion without copying opaque results", () => {
  const event = (sequence: number, details?: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress",
    data: { kind: "tool", itemId: "web", name: "搜索网页", status: sequence === 1 ? "running" : "completed", details } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "search", queries: ["one", null, " ", "two"],
    queriesTruncated: true, url: "https://example.com/docs", results: [{ secret: "omit" }] }));
  expect(state.tools.web?.details).toEqual({ kind: "search", queries: ["one", "two"], queriesTruncated: true, url: "https://example.com/docs" });
  const details = state.tools.web?.details;
  state = applyRunEvent(state, event(2));
  expect(state.tools.web?.details).toEqual(details);
  expect(state.order).toEqual([{ kind: "tool", id: "web" }]);
});

it("keeps CLI-reported models separate from requests and prefers response evidence", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data: { kind: "model", source: "claude", ...data } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { scope: "session", model: "session-alias" }));
  expect(state.model).toEqual({ source: "claude", scope: "session", ids: ["session-alias"] });
  state = applyRunEvent(state, event(2, { scope: "response", model: "reply-one" }));
  expect(state.model?.ids).toEqual(["reply-one"]);
  const model = state.model;
  state = applyRunEvent(state, event(3, { scope: "response", model: "reply-one" }));
  expect(state.model).toBe(model);
  state = applyRunEvent(state, event(4, { scope: "response", model: "reply-two" }));
  expect(state.model).toEqual({ source: "claude", scope: "response", ids: ["reply-one", "reply-two"] });
  expect(applyRunEvent(state, event(5, { scope: "session", model: "late-session" })).model).toBe(state.model);
  const ended = applyRunEvent(state, { taskId: "owned", sequence: 6, type: "completed", data: {} });
  expect(applyRunEvent(ended, event(7, { scope: "response", model: "late" }))).toBe(ended);
});

it("ignores missing or invalid model reports without inventing a runtime model", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data });
  for (const data of [
    { kind: "thread", model: "requested", continued: false },
    { kind: "model", source: "claude", scope: "request", model: "requested" },
    { kind: "model", source: "unknown", scope: "response", model: "model" },
    { kind: "model", source: "claude", scope: "response", model: " " },
    { kind: "model", source: "claude", scope: "response", model: { id: "model" } },
  ]) expect(applyRunEvent(EMPTY_RUN_STREAM, event(1, data)).model).toBeUndefined();
});

it("retains distinct child messages and replaces snapshots of the same message", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data: { kind: "tool", itemId: "child", name: "子任务", status: "running", ...data } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { childMessageId: "1", childOutput: "第一" }));
  state = applyRunEvent(state, event(2, { childMessageId: "1", childOutput: "第一条" }));
  state = applyRunEvent(state, event(3, { childMessageId: "2", childOutput: "第二条" }));
  expect(state.tools.child?.childMessages?.map(message => message.text)).toEqual(["第一条", "第二条"]);
});

it("bounds child reply history and leaves legacy replies readable", () => {
  let state = EMPTY_RUN_STREAM;
  for (let i = 1; i <= 21; i++) state = applyRunEvent(state, { taskId: "owned", sequence: i, type: "progress", data: {
    kind: "tool", itemId: "child", name: "子任务", status: "running", childMessageId: String(i), childOutput: `回复${i}` } });
  expect(state.tools.child?.childMessages).toHaveLength(20);
  expect(state.tools.child?.childMessages?.[0]?.text).toBe("回复2");
  expect(state.tools.child?.childMessagesTruncated).toBe(true);
  const legacy = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "owned", sequence: 1, type: "progress", data: {
    kind: "tool", itemId: "child", name: "子任务", status: "running", childOutput: "旧回复" } });
  expect(legacy.tools.child?.childOutput).toBe("旧回复");
  expect(legacy.tools.child?.childMessages).toBeUndefined();
});

it("retains a child reply separately from later progress and final tool output", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data: { kind: "tool", itemId: "child", ...data } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { name: "子任务 · 分析", status: "running", output: "正在分析" }));
  state = applyRunEvent(state, event(2, { name: "子任务 · 分析", status: "running", childOutput: "公开回复", childOutputTruncated: false }));
  state = applyRunEvent(state, event(3, { name: "子任务 · 分析", status: "completed", output: "已完成" }));
  expect(state.tools.child).toMatchObject({ output: "已完成", childOutput: "公开回复", childOutputTruncated: false });
});

it("tracks non-empty text when snapshots replace or clear streamed messages", () => {
  const event = (sequence: number, data: Record<string, unknown>, type = "progress") => ({ taskId: "owned", sequence, type, data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "text-delta", itemId: "one", delta: "one" }));
  state = applyRunEvent(state, event(2, { kind: "text", itemId: "two", text: "two" }));
  expect(state.nonEmptyTextCount).toBe(2);
  state = applyRunEvent(state, event(3, { kind: "text", itemId: "one", text: "" }));
  expect(state.nonEmptyTextCount).toBe(1);
  state = applyRunEvent(state, event(4, { kind: "text", itemId: "two", text: "" }));
  expect(state.nonEmptyTextCount).toBe(0);
  state = applyRunEvent(state, event(5, { kind: "text-delta", itemId: "one", delta: "again" }));
  expect(state.nonEmptyTextCount).toBe(1);
  const fallback = applyRunEvent(EMPTY_RUN_STREAM, event(1, { answer: "final" }, "completed"));
  expect(fallback.nonEmptyTextCount).toBe(1);
  const legacy = { ...state, nonEmptyTextCount: undefined };
  expect(applyRunEvent(legacy, event(6, { kind: "text", itemId: "one", text: "" })).nonEmptyTextCount).toBe(0);
});

it.each(["completed", "failed", "cancelled"])("keeps %s run output and permissions immutable after its terminal event", terminal => {
  const first = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "owned", sequence: 1, type: "progress", data: { kind: "text-delta", itemId: "answer", delta: "原始结果" } });
  const ended = applyRunEvent(first, { taskId: "owned", sequence: 2, type: terminal, data: {} });
  for (const data of [
    { kind: "text-delta", itemId: "answer", delta: "迟到文本" },
    { kind: "text", itemId: "answer", text: "替换结果" },
    { kind: "tool", itemId: "late-tool", status: "running" },
    { kind: "approval", approvalId: "late-approval", type: "command", command: "late" },
  ]) expect(applyRunEvent(ended, { taskId: "owned", sequence: 3, type: "progress", data })).toBe(ended);
});

it.each(["completed", "failed", "cancelled"])("replaces transient runtime waiting status without adding history and clears it on %s", terminal => {
  const event = (sequence: number, data: Record<string, unknown>, type = "progress") => ({ taskId: "waiting", sequence, type, data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "runtime-status", phase: "queued", text: "排队" }));
  expect(state.runtimeStatus).toEqual({ phase: "queued", text: "排队" });
  state = applyRunEvent(state, event(2, { kind: "runtime-status", phase: "retrying", text: "重试" }));
  expect(state.runtimeStatus?.text).toBe("重试");
  expect(state.order).toEqual([]); expect(state.notices).toEqual([]);
  expect(applyRunEvent(state, event(3, { kind: "runtime-status", phase: "unsupported", text: "ignore" })).runtimeStatus).toEqual(state.runtimeStatus);
  expect(applyRunEvent(state, event(3, { kind: "runtime-status", phase: null })).runtimeStatus).toBeUndefined();
  state = applyRunEvent(state, event(4, { kind: "runtime-status", phase: "settling", text: "等待最终轮次状态" }));
  expect(state.runtimeStatus).toEqual({ phase: "settling", text: "等待最终轮次状态" });
  expect(state.order).toEqual([]); expect(state.notices).toEqual([]);
  state = applyRunEvent(state, event(5, { answer: "done" }, terminal));
  expect(state.runtimeStatus).toBeUndefined();
  expect(applyRunEvent(state, event(6, { kind: "runtime-status", phase: "settling", text: "late" })).runtimeStatus).toBeUndefined();
});

it("treats the exact legacy Codex wait notice as transient without hiding other notices", () => {
  const event = (sequence: number, text: string) => ({ taskId: "legacy", sequence, type: "progress", data: { kind: "notice", text } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, "保留的真实提示"));
  state = applyRunEvent(state, event(2, "Codex 报告执行错误，等待最终轮次状态；不会自动重新提交。"));
  expect(state.runtimeStatus?.phase).toBe("settling");
  expect(state.notices).toEqual(["保留的真实提示"]);
  expect(state.order).toEqual([{ kind: "notice", id: "0" }]);
  state = applyRunEvent(state, { taskId: "legacy", sequence: 3, type: "failed", data: {} });
  expect(state.runtimeStatus).toBeUndefined();
  expect(state.notices).toEqual(["保留的真实提示"]);
});

it("retains Hermes operation and locations on completion, but honors explicit location clearing", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "hermes", sequence, type: "progress", data: { kind: "tool", itemId: "read", ...data } });
  const first = applyRunEvent(EMPTY_RUN_STREAM, event(1, { name: "Read a.py", status: "running", details: {
    kind: "read", operation: "读取资料", locations: [{ path: "a.py", line: 12 }, { path: "b.py", line: true }, null],
  } }));
  const done = applyRunEvent(first, event(2, { status: "completed", output: "done" }));
  expect(done.tools.read?.details).toEqual({ kind: "read", operation: "读取资料", operationTruncated: false,
    locations: [{ path: "a.py", line: 12 }, { path: "b.py" }], locationsTruncated: false });
  expect(done.tools.read?.output).toBe("done");
  expect(applyRunEvent(done, event(3, { details: { locations: [] } })).tools.read?.details?.locations).toEqual([]);
});

it("accepts Qoder request snapshots and native ratios without retaining the previous request", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "qoder", sequence, type: "progress",
    data: { kind: "usage", source: "qoder", scope: "request", ...data } });
  const first = applyRunEvent(EMPTY_RUN_STREAM, event(1, { inputTokens: 130, outputTokens: 7, contextRatio: .24 }));
  expect(first.usage).toEqual({ source: "qoder", scope: "request", inputTokens: 130, outputTokens: 7, contextRatio: .24 });
  expect(applyRunEvent(first, event(2, {})).usage).toEqual({ source: "qoder", scope: "request" });
  const zero = applyRunEvent(first, event(2, { outputTokens: 0, contextRatio: 0 }));
  expect(zero.usage).toEqual({ source: "qoder", scope: "request", outputTokens: 0, contextRatio: 0 });
  expect(applyRunEvent(zero, event(3, { contextRatio: 2 })).usage?.contextRatio).toBeUndefined();
  expect(applyRunEvent(zero, event(3, { source: "claude", contextRatio: .3 })).usage?.contextRatio).toBeUndefined();
});

it("keeps native subtask identity through output and cancellation without ending siblings", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "owned", sequence, type: "progress", data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "tool", itemId: "one", subtaskId: "child-one", name: "one", status: "running" }));
  state = applyRunEvent(state, event(2, { kind: "tool", itemId: "two", subtaskId: "child-two", name: "two", status: "running" }));
  state = applyRunEvent(state, event(3, { kind: "tool-output", itemId: "one", delta: "progress" }));
  state = applyRunEvent(state, event(4, { kind: "tool", itemId: "one", status: "cancelled" }));
  expect(state.tools.one?.subtaskId).toBe("child-one");
  expect(state.tools.one?.status).toBe("cancelled");
  expect(state.tools.two?.status).toBe("running");
  expect(state.terminal).toBe(false);
});

it("preserves tool targets across deltas and completion, reports truncation and never invents metrics", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "test", sequence, type: "progress", data: { itemId: "tool", ...data } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "tool", name: "终端", details: { command: "pwd", cwd: "/synthetic", secret: "omit" } }));
  state = applyRunEvent(state, event(2, { kind: "tool-output", delta: "x".repeat(16001) }));
  expect(state.tools.tool?.details).toEqual({ command: "pwd", cwd: "/synthetic" });
  expect(state.tools.tool?.outputTruncated).toBe(true);
  expect(state.tools.tool?.output.length).toBe(16000);
  state = applyRunEvent(state, event(3, { kind: "tool", name: "终端", status: "completed", details: { exitCode: 0, durationMs: 0 } }));
  expect(state.tools.tool?.details).toEqual({ command: "pwd", cwd: "/synthetic", exitCode: 0, durationMs: 0 });
  expect(state.tools.tool?.outputTruncated).toBe(true);
  expect(state.order).toEqual([{ kind: "tool", id: "tool" }]);
  state = applyRunEvent(state, event(4, { kind: "tool", name: "终端", status: "completed", output: "complete output", outputTruncated: false }));
  expect(state.tools.tool?.outputTruncated).toBe(false);
  const old = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "tool", name: "legacy", details: { exitCode: "0", durationMs: -1 }, output: "old" }));
  expect(old.tools.tool?.details).toEqual({});
});

it("keeps Claude prompt breakdown separate from cumulative cost and replays snapshots without addition", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "test", sequence, type: "progress", data: { kind: "usage", source: "claude", scope: "turn", ...data } });
  const final = event(1, { inputTokens: 336, outputTokens: 33, totalTokens: 369, costUsd: 6, costKind: "cli-estimate", costScope: "thread",
    segments: [{ id: "a", status: "completed", totalTokens: 123 }, { id: "b", status: "completed", totalTokens: 246, private: "omit" }] });
  const first = applyRunEvent(EMPTY_RUN_STREAM, final);
  expect(applyRunEvent(first, final)).toBe(first);
  const repeated = applyRunEvent(first, { ...final, sequence: 2 });
  expect(repeated.usage).toEqual(first.usage);
  expect(repeated.usage?.segments).toEqual([{ id: "a", status: "completed", totalTokens: 123 }, { id: "b", status: "completed", totalTokens: 246 }]);
  const next = applyRunEvent(repeated, event(3, { segments: [{ id: "a", status: "completed", totalTokens: -1 }, { id: "a", status: "completed", outputTokens: 0 }, null], pending: true }));
  expect(next.usage?.segments).toEqual([{ id: "a", status: "completed", outputTokens: 0 }]);
  expect(next.usage?.costUsd).toBeUndefined(); expect(next.usage?.totalTokens).toBeUndefined();
  expect(next.usage?.pending).toBe(true);
});

it.each(["codex", "claude", "hermes", "opencode", "qoder"])("replaces %s native plans without completing unfinished steps when a run ends", source => {
  const event = (sequence: number, steps: unknown) => ({ taskId: "test", sequence, type: "progress", data: { kind: "plan", source, steps } });
  const first = applyRunEvent(EMPTY_RUN_STREAM, event(1, [{ text: "核验", status: "in_progress" }]));
  expect(first.plan?.steps).toEqual([{ text: "核验", status: "in_progress" }]);
  expect(applyRunEvent(first, event(1, [])).plan).toBe(first.plan);
  expect(applyRunEvent(first, event(2, [{ text: "不可识别", status: "unknown" }])).plan).toBe(first.plan);
  const ended = applyRunEvent(first, { taskId: "test", sequence: 3, type: "completed", data: {} });
  expect(ended.plan).toBe(first.plan);
  const cleared = applyRunEvent(first, event(4, []));
  expect(cleared.plan?.steps).toEqual([]);
  expect(EMPTY_RUN_STREAM.plan).toBeUndefined();
});

it("keeps text, tools, questions and confirmations in first-seen order without moving updates", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "test", sequence, type: "progress", data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "text-delta", itemId: "20", delta: "先检查" }));
  state = applyRunEvent(state, event(2, { kind: "tool-output", itemId: "shell", delta: "合成" }));
  state = applyRunEvent(state, event(3, { kind: "approval", approvalId: "approval", type: "command" }));
  state = applyRunEvent(state, event(4, { kind: "tool", itemId: "shell", name: "测试", status: "completed" }));
  state = applyRunEvent(state, event(5, { kind: "text", itemId: "2", text: "再结论" }));
  state = applyRunEvent(state, event(6, { kind: "text", itemId: "20", text: "先检查完成" }));
  state = applyRunEvent(state, event(7, { kind: "question", questionId: "q", questions: [] }));
  state = applyRunEvent(state, event(8, { kind: "file-change", itemId: "file", changes: [] }));
  state = applyRunEvent(state, event(9, { kind: "notice", text: "说明" }));
  expect(state.order).toEqual([
    { kind: "text", id: "20" }, { kind: "tool", id: "shell" }, { kind: "approval", id: "approval" },
    { kind: "text", id: "2" }, { kind: "question", id: "q" }, { kind: "file", id: "file" }, { kind: "notice", id: "0" },
  ]);
  const ended = applyRunEvent(state, { ...event(10, {}), type: "completed" });
  expect(ended.order).toBe(state.order);
  expect(EMPTY_RUN_STREAM.order).toEqual([]);
  const fallback = applyRunEvent(EMPTY_RUN_STREAM, { ...event(1, { answer: "历史回答" }), type: "completed" });
  expect(fallback.order).toEqual([{ kind: "text", id: "result" }]);
});

it("replaces native usage snapshots instead of adding totals or keeping stale context", () => {
  const one = { taskId: "test", sequence: 1, type: "progress", data: { kind: "usage", source: "claude", scope: "request", inputTokens: 100, contextTokens: 110 } };
  const first = applyRunEvent(EMPTY_RUN_STREAM, one);
  expect(applyRunEvent(first, one)).toBe(first);
  const final = applyRunEvent(first, { ...one, sequence: 2, data: { kind: "usage", source: "claude", scope: "turn", inputTokens: 200 } });
  expect(final.usage).toEqual({ source: "claude", scope: "turn", inputTokens: 200 });
  expect(EMPTY_RUN_STREAM.usage).toBeUndefined();
});

it("keeps real zero but drops invalid usage, raw metadata and unsupported prices", () => {
  const state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "test", sequence: 1, type: "progress", data: { kind: "usage", source: "opencode", scope: "turn",
    inputTokens: 0, outputTokens: -1, totalTokens: NaN, contextTokens: "200", contextWindow: true, costUsd: 10, private: "hidden" } });
  expect(state.usage).toEqual({ source: "opencode", scope: "turn", inputTokens: 0 });
});

it("replays text deltas once and replaces with the authoritative completed item", () => {
  const one = { taskId: "test", sequence: 1, type: "progress", data: { kind: "text-delta", itemId: "a", delta: "合成" } };
  const state = applyRunEvent(EMPTY_RUN_STREAM, one);
  expect(applyRunEvent(state, one)).toBe(state);
  const final = applyRunEvent(state, { ...one, sequence: 2, data: { kind: "text", itemId: "a", text: "合成回答" } });
  expect(final.texts).toEqual({ a: "合成回答" });
});

it("identifies the currently changing text even when it is not the last item in the timeline", () => {
  const event = (sequence: number, itemId: string, delta: string) => ({ taskId: "test", sequence, type: "progress", data: { kind: "text-delta", itemId, delta } });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, "first", "前段"));
  state = applyRunEvent(state, event(2, "second", "后段"));
  expect(state.activeTextId).toBe("second");
  state = applyRunEvent(state, event(3, "first", "追加"));
  expect(state.activeTextId).toBe("first"); expect(state.order.map(item => item.id)).toEqual(["first", "second"]);
  expect(applyRunEvent(state, event(2, "second", "旧事件")).activeTextId).toBe("first");
});

it("preserves command output through the terminal tool update", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "test", sequence, type: "progress", data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "tool", itemId: "t", name: "echo test", status: "inProgress" }));
  state = applyRunEvent(state, event(2, { kind: "tool-output", itemId: "t", delta: "TEST_OK" }));
  state = applyRunEvent(state, event(3, { kind: "tool", itemId: "t", name: "echo test", status: "completed", output: "" }));
  expect(state.tools.t).toEqual({ name: "echo test", status: "completed", output: "TEST_OK", details: {}, outputTruncated: false });
});

it("keeps failures distinct and does not invent model reasoning", () => {
  const state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "test", sequence: 1, type: "failed", data: { error: "合成失败", reasoning: "hidden" } });
  expect(state.terminal).toBe(true);
  expect(state.texts).toEqual({});
});

it("uses the acknowledged turn identity for running additions", () => {
  const state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "test", sequence: 1, type: "progress", data: { kind: "turn", turnId: "owned-turn" } });
  expect(state.turnId).toBe("owned-turn");
  const replay = applyRunEvent(state, { taskId: "test", sequence: 1, type: "progress", data: { kind: "turn", turnId: "stale-turn" } });
  expect(replay.turnId).toBe("owned-turn");
});

it("does not leave a tool showing running after its turn was interrupted", () => {
  let state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "test", sequence: 1, type: "progress", data: { kind: "tool", itemId: "t", name: "pwd", status: "inProgress" } });
  state = applyRunEvent(state, { taskId: "test", sequence: 2, type: "cancelled", data: {} });
  expect(state.tools.t?.status).toBe("cancelled");
});

it("replays file changes and approval decisions without enabling an ended request", () => {
  const event = (sequence: number, data: Record<string, unknown>, type = "progress") => ({ taskId: "test", sequence, type, data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "file-change", itemId: "p", status: "completed",
    changes: [{ path: "example.ts", kind: "update", diff: "-old\n+new" }] }));
  state = applyRunEvent(state, event(2, { kind: "approval", approvalId: "a", type: "command", command: "synthetic", cwd: "/sample" }));
  expect(state.approvals.a?.status).toBe("pending");
  state = applyRunEvent(state, event(3, { kind: "approval-resolved", approvalId: "a", status: "sent", decision: "decline" }));
  state = applyRunEvent(state, event(4, { kind: "approval", approvalId: "b", type: "file-change", changes: [] }));
  state = applyRunEvent(state, event(5, {}, "cancelled"));
  expect(state.files.p?.changes[0]?.diff).toBe("-old\n+new");
  expect(state.approvals.a?.decision).toBe("decline");
  expect(state.approvals.b?.status).toBe("expired");
});

it("keeps only supported command choices and replays a sent session decision without completing the run", () => {
  const event = (sequence: number, data: Record<string, unknown>) => ({ taskId: "test", sequence, type: "progress", data });
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "approval", approvalId: "a", type: "command",
    command: "synthetic", commandApprovalChoices: ["accept-session", "cancel", "acceptForSession", "permanent", {}] }));
  expect(state.approvals.a?.commandApprovalChoices).toEqual(["accept-session", "cancel"]);
  state = applyRunEvent(state, event(2, { kind: "approval-resolved", approvalId: "a", status: "sent", decision: "accept-session" }));
  expect(state.approvals.a?.decision).toBe("accept-session");
  expect(state.terminal).toBe(false);
  state = applyRunEvent(state, event(3, { kind: "approval", approvalId: "legacy", type: "command", command: "synthetic" }));
  expect(state.approvals.legacy?.commandApprovalChoices).toBeUndefined();
});

it("replays questions and explicit answers, expiring only unanswered requests", () => {
  const event = (sequence: number, data: Record<string, unknown>, type = "progress") => ({ taskId: "test", sequence, type, data });
  const questions = [{ header: "方向", question: "选方向", options: [{ label: "A", description: "合成" }] }];
  let state = applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "thread", continued: true, effort: "low" }));
  expect(state.effort).toBe("low");
  state = applyRunEvent(state, event(2, { kind: "question", questionId: "a", questions }));
  state = applyRunEvent(state, event(3, { kind: "question-resolved", questionId: "a", status: "sent", answers: [["A"]] }));
  state = applyRunEvent(state, event(4, { kind: "question", questionId: "b", questions }));
  state = applyRunEvent(state, event(5, {}, "cancelled"));
  expect(state.questions.a?.answers).toEqual([["A"]]);
  expect(state.questions.b?.status).toBe("expired");
  expect(applyRunEvent(EMPTY_RUN_STREAM, event(1, { kind: "thread" })).effort).toBeUndefined();
});
