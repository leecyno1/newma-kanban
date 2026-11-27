import { expect, it } from "vitest";
import { applyRunEvent, EMPTY_RUN_STREAM } from "./run-stream-model";
import { createRunEventBuffer } from "./run-event-buffer";
import type { RunEvent } from "./local-session-client";

const event = (sequence: number, data: RunEvent["data"], type = "progress"): RunEvent => ({ taskId: "summary", sequence, type, data });

it("keeps summary parts separate, replaces snapshots and preserves final answer", () => {
  const rows = [
    event(1, { kind: "summary-delta", itemId: "r", summaryIndex: 1, delta: "第二段" }),
    event(2, { kind: "summary-delta", itemId: "r", summaryIndex: 0, delta: "第一" }),
    event(3, { kind: "summary-delta", itemId: "r", summaryIndex: 0, delta: "段" }),
  ];
  const state = rows.reduce(applyRunEvent, EMPTY_RUN_STREAM);
  expect(state.summaries.r).toEqual({ parts: { 0: "第一段", 1: "第二段" }, complete: false });
  expect(state.texts).toEqual({});
  const replaced = applyRunEvent(state, event(4, { kind: "summary", itemId: "r", parts: ["完成核对"] }));
  expect(replaced.summaries.r).toEqual({ parts: { 0: "完成核对" }, complete: true });
  const done = applyRunEvent(replaced, event(5, { answer: "正式回答" }, "completed"));
  expect(done.texts).toEqual({ result: "正式回答" });
  expect(done.order).toEqual([{ kind: "summary", id: "r" }, { kind: "text", id: "result" }]);
  expect(EMPTY_RUN_STREAM.summaries).toEqual({});
});

it("merges only adjacent deltas for the same summary part, without crossing snapshots", () => {
  const rows = [
    event(1, { kind: "summary-delta", itemId: "r", summaryIndex: 0, delta: "先" }),
    event(2, { kind: "summary-delta", itemId: "r", summaryIndex: 0, delta: "核对" }),
    event(3, { kind: "summary-delta", itemId: "r", summaryIndex: 1, delta: "验证" }),
    event(4, { kind: "summary", itemId: "r", parts: ["已核对", "已验证"] }),
    event(5, { kind: "summary-delta", itemId: "s", summaryIndex: 0, delta: "后续" }),
  ];
  const buffer = createRunEventBuffer(0);
  rows.forEach(row => buffer.push(row));
  const merged = buffer.take();
  expect(merged).toHaveLength(4);
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(rows.reduce(applyRunEvent, EMPTY_RUN_STREAM));
});
