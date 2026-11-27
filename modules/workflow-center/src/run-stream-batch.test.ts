import { expect, it } from "vitest";
import { applyRunEvent, applyRunEvents, EMPTY_RUN_STREAM, type RunStreamState } from "./run-stream-model";
import type { RunEvent } from "./local-session-client";

function events(rows: Record<string, unknown>[], after = 0): RunEvent[] {
  return rows.map((data, index) => ({ taskId: "synthetic", sequence: after + index + 1, type: "progress", data }));
}

it("batches interleaved text/tools and control boundaries with the same content and first-seen order", () => {
  const pending = events([
    { kind: "text-delta", itemId: "answer", delta: "先检查" },
    { kind: "tool", itemId: "tool", name: "Read", status: "running", details: { kind: "read", path: "file.ts" } },
    { kind: "summary-delta", itemId: "summary", summaryIndex: 0, delta: "核对" },
    { kind: "tool-output", itemId: "tool", delta: "当前文件" },
    { kind: "text-delta", itemId: "answer", delta: "，再回答" },
    { kind: "notice", text: "保留提示" },
    { kind: "approval", approvalId: "approval", type: "command", command: "test", reason: "verify" },
    { kind: "question", questionId: "question", questions: [{ question: "确认吗", header: "核对", options: [] }] },
    { kind: "approval-resolved", approvalId: "approval", status: "sent", decision: "decline" },
    { kind: "question-resolved", questionId: "question", status: "sent", answers: [["先不改"]] },
    { kind: "input-start", requestId: "followup" },
    { kind: "input-state", requestId: "followup", status: "delivered" },
    { kind: "text", itemId: "answer", text: "完整权威回复" },
    { kind: "text-delta", itemId: "later", delta: "下一条" },
    { kind: "summary", itemId: "summary", parts: ["已核对"] },
    { kind: "file-change", itemId: "edit", status: "inProgress", changes: [{ path: "app.ts", diff: "+value", kind: "update" }] },
    { kind: "tool", itemId: "tool", name: "Read", status: "completed" },
    { kind: "text", itemId: "later", text: "" },
  ]);
  const result = applyRunEvents(EMPTY_RUN_STREAM, pending);
  expect(result).toEqual(pending.reduce(applyRunEvent, EMPTY_RUN_STREAM));
  expect(result.order.map(item => item.kind + ":" + item.id)).toEqual([
    "text:answer", "tool:tool", "summary:summary", "notice:0", "approval:approval", "question:question", "input:followup", "text:later", "file:edit",
  ]);
  expect(result.nonEmptyTextCount).toBe(1);
  expect(result.activeTextId).toBe("later");
  expect(result.tools.tool?.output).toBe("当前文件");
});

it("copies each changed table once per batch, preserves untouched identities, and never mutates a published snapshot", () => {
  const seed = applyRunEvents(EMPTY_RUN_STREAM, events([
    { kind: "text", itemId: "stable", text: "原回复" },
    { kind: "tool", itemId: "stable", name: "Read", status: "completed" },
  ]));
  Object.freeze(seed); Object.freeze(seed.texts); Object.freeze(seed.tools); Object.freeze(seed.order);
  const tables = { texts: new Set<object>(), tools: new Set<object>(), order: new Set<object>() };
  const pending = events(Array.from({ length: 256 }, (_, index) => index % 2 === 0
    ? { kind: "text-delta", itemId: "live", delta: "字" }
    : { kind: "tool-output", itemId: "live-tool", delta: "输出" }), seed.sequence);
  const result = applyRunEvents(seed, pending, (_event, current) => {
    tables.texts.add(current.texts);
    if (current.tools !== seed.tools) tables.tools.add(current.tools);
    tables.order.add(current.order);
  });
  expect(tables.texts.size).toBe(1); expect(tables.tools.size).toBe(1); expect(tables.order.size).toBe(1);
  expect(result.files).toBe(seed.files); expect(result.approvals).toBe(seed.approvals);
  expect(result.tools.stable).toBe(seed.tools.stable);
  expect(result.texts.live).toBe("字".repeat(128));
  expect(result.tools["live-tool"]?.output).toBe("输出".repeat(128));
  expect(seed.texts).toEqual({ stable: "原回复" }); expect(seed.order).toHaveLength(2);
  const saved = structuredClone(result);
  const next = applyRunEvents(result, events([
    { kind: "text-delta", itemId: "live", delta: "更多" },
    { kind: "tool-output", itemId: "live-tool", delta: "更多输出" },
    { kind: "notice", text: "下一批" },
  ], result.sequence));
  expect(result).toEqual(saved);
  expect(next.texts).not.toBe(result.texts); expect(next.tools).not.toBe(result.tools);
  expect(next.order).not.toBe(result.order);
});

it.each(["completed", "failed", "cancelled"])("keeps %s, duplicate and late event semantics across batches", type => {
  let state: RunStreamState = EMPTY_RUN_STREAM;
  const pending = events([
    { kind: "tool", itemId: "command", name: "Bash", status: "running" },
    { kind: "tool-output", itemId: "command", delta: "x".repeat(17000) },
    { kind: "text-delta", itemId: "text", delta: "保留回复" },
    { kind: "approval", approvalId: "waiting", type: "command" },
  ]);
  const end = { taskId: "synthetic", sequence: 5, type, data: type === "failed" ? { code: "native_unconfirmed" } : {} };
  const late = { taskId: "synthetic", sequence: 6, type: "progress", data: { kind: "text-delta", itemId: "text", delta: "不得出现" } };
  const all = [...pending, pending[2]!, end, late];
  for (let index = 0; index < all.length; index += 2) state = applyRunEvents(state, all.slice(index, index + 2));
  expect(state).toEqual(all.reduce(applyRunEvent, EMPTY_RUN_STREAM));
  expect(state.sequence).toBe(5); expect(state.terminal).toBe(true);
  expect(state.texts.text).toBe("保留回复"); expect(state.tools.command?.output.length).toBe(16000);
  expect(state.approvals.waiting?.status).toBe("expired");
});

it("observes edit completion in exact event order even if a later tool update changes its details", () => {
  const seen: string[] = [];
  applyRunEvents(EMPTY_RUN_STREAM, events([
    { kind: "tool", itemId: "write", name: "Edit", status: "running", details: { kind: "edit" } },
    { kind: "tool", itemId: "write", name: "Edit", status: "completed" },
    { kind: "tool", itemId: "write", name: "Read", status: "completed", details: { kind: "read" } },
  ]), (event, state) => {
    if (event.data.status === "completed") seen.push(state.tools.write?.details?.kind || "missing");
  });
  expect(seen).toEqual(["edit", "read"]);
});
