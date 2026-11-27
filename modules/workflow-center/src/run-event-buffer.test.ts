import { expect, it, vi } from "vitest";
import { createRunEventBuffer } from "./run-event-buffer";
import { applyRunEvent, EMPTY_RUN_STREAM } from "./run-stream-model";
import type { RunEvent } from "./local-session-client";

const event = (sequence: number, data: RunEvent["data"], type = "progress"): RunEvent => ({ taskId: "synthetic", sequence, data, type });

it("coalesces snapshots only within one child message", () => {
  const buffer = createRunEventBuffer(0);
  const rows = [event(1, { kind: "tool", itemId: "child", name: "子任务", status: "running", childMessageId: "1", childOutput: "一" }),
    event(2, { kind: "tool", itemId: "child", name: "子任务", status: "running", childMessageId: "1", childOutput: "一完" }),
    event(3, { kind: "tool", itemId: "child", name: "子任务", status: "running", childMessageId: "2", childOutput: "二" })];
  rows.forEach(row => buffer.push(row));
  const merged = buffer.take();
  expect(merged.map(row => row.data.childOutput)).toEqual(["一完", "二"]);
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(rows.reduce(applyRunEvent, EMPTY_RUN_STREAM));
});

it("coalesces adjacent child reply snapshots without crossing controls or other tool updates", () => {
  const items: RunEvent[] = [event(1, { kind: "tool", itemId: "a", name: "子任务 A", status: "running", output: "开始" })];
  for (let i = 2; i <= 201; i++) items.push(event(i, { kind: "tool", itemId: "a", name: "子任务 A", status: "running", childOutput: "字".repeat(i), childOutputTruncated: i > 150 }));
  items.push(event(202, { kind: "approval", approvalId: "approve", type: "command" }));
  items.push(event(203, { kind: "tool", itemId: "a", name: "子任务 A", status: "running", childOutput: "后续回复", childOutputTruncated: false }));
  items.push(event(204, { kind: "tool", itemId: "b", name: "子任务 B", status: "running", childOutput: "另一任务", childOutputTruncated: false }));
  items.push(event(205, { kind: "tool", itemId: "a", name: "子任务 A", status: "completed", output: "结束" }));
  const buffer = createRunEventBuffer(0);
  for (const item of items) expect(buffer.push(item)).toBe(true);
  const merged = buffer.take();
  expect(merged).toHaveLength(6);
  expect(merged[1]!.sequence).toBe(201);
  expect(merged[1]!.data.childOutput).toBe("字".repeat(201));
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(items.reduce(applyRunEvent, EMPTY_RUN_STREAM));
  expect(items[1]!.data.childOutput).toBe("字".repeat(2));
});

it("does not merge child snapshots across changed metadata, status, or unknown fields", () => {
  const rows = [
    event(1, { kind: "tool", itemId: "a", name: "A", status: "running", childOutput: "one" }),
    event(2, { kind: "tool", itemId: "a", name: "B", status: "running", childOutput: "two" }),
    event(3, { kind: "tool", itemId: "a", name: "B", status: "completed", childOutput: "three" }),
    event(4, { kind: "tool", itemId: "a", name: "B", status: "running", childOutput: "four", output: "进度" }),
    event(5, { kind: "tool", itemId: "a", name: "B", status: "running", childOutput: "five", extra: "unknown" }),
  ];
  const buffer = createRunEventBuffer(0); rows.forEach(item => buffer.push(item));
  expect(buffer.take()).toEqual(rows);
});

it("merges adjacent deltas without changing source events, order, snapshots, or final state", () => {
  const items = [
    event(1, { kind: "text-delta", itemId: "20", delta: "先" }),
    event(2, { kind: "text-delta", itemId: "20", delta: "检查" }),
    event(3, { kind: "tool-output", itemId: "shell", delta: "x".repeat(16000) }),
    event(4, { kind: "tool-output", itemId: "shell", delta: "tail" }),
    event(5, { kind: "approval", approvalId: "a", type: "command" }),
    event(6, { kind: "text-delta", itemId: "2", delta: "下一步" }),
    event(7, { kind: "text", itemId: "20", text: "替换前文" }),
    event(8, { kind: "tool", itemId: "shell", name: "命令", status: "completed", output: "完整输出" }),
    event(9, { kind: "input-start", requestId: "input" }),
    event(10, { kind: "text-delta", itemId: "2", delta: "处理" }),
    event(11, { kind: "text-delta", itemId: "2", delta: "完毕" }),
    event(12, {}, "completed"),
  ];
  const buffer = createRunEventBuffer(0);
  for (const item of items) buffer.push(item);
  const merged = buffer.take();
  expect(merged).toHaveLength(9);
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(items.reduce(applyRunEvent, EMPTY_RUN_STREAM));
  expect(items[0]!.data.delta).toBe("先");
  expect(items[2]!.data.delta).toHaveLength(16000);
  expect(EMPTY_RUN_STREAM.texts).toEqual({});
});

it("deduplicates before and after drain, and does not cross different items or non-progress boundaries", () => {
  const buffer = createRunEventBuffer(2);
  expect(buffer.push(event(2, { kind: "text-delta", itemId: "a", delta: "old" }))).toBe(false);
  const first = event(3, { kind: "text-delta", itemId: "a", delta: "one" });
  expect(buffer.push(first)).toBe(true);
  expect(buffer.push(first)).toBe(false);
  buffer.push(event(4, { kind: "text-delta", itemId: "b", delta: "two" }));
  buffer.push(event(5, { kind: "text-delta", itemId: "b", delta: "three" }, "completed"));
  expect(buffer.count).toBe(3); expect(buffer.take()).toHaveLength(3);
  expect(buffer.count).toBe(0); expect(buffer.take()).toEqual([]);
  expect(buffer.push(first)).toBe(false);
  expect(buffer.push(event(6, { kind: "notice", text: "new" }))).toBe(true);
  expect(buffer.take()[0]?.sequence).toBe(6);
});

it("keeps the last contiguous sequence when an event is missing or invalid", () => {
  const buffer = createRunEventBuffer(0);
  expect(buffer.push(event(1, { kind: "text-delta", itemId: "a", delta: "first" }))).toBe(true);
  expect(buffer.push(event(3, { kind: "text-delta", itemId: "a", delta: "late" }))).toBe("gap");
  expect(buffer.push(event(Number.NaN, { kind: "notice", text: "bad" }))).toBe("gap");
  expect(buffer.take().map(item => item.sequence)).toEqual([1]);
  expect(buffer.push(event(2, { kind: "text-delta", itemId: "a", delta: "missing" }))).toBe(true);
  expect(buffer.push(event(3, { kind: "text-delta", itemId: "a", delta: "late" }))).toBe(true);
  expect(buffer.take()[0]?.data.delta).toBe("missinglate");
});

it("rejects other gateway identities and preserves the last accepted cursor", () => {
  const buffer = createRunEventBuffer(0, "owned");
  expect(buffer.push({ ...event(1, {}), taskId: "other" })).toBe("gap");
  expect(buffer.push({ ...event(1, { kind: "notice", text: "owned" }), taskId: "owned" })).toBe(true);
  expect(buffer.push({ ...event(2, {}), taskId: "other" })).toBe("gap");
  expect(buffer.take()[0]?.sequence).toBe(1);
});

it("bounds buffered tool output while retaining the exact visible tail and truncation state", () => {
  const buffer = createRunEventBuffer(0), items: RunEvent[] = [];
  for (let i = 1; i <= 128; i++) {
    const item = event(i, { kind: "tool-output", itemId: "shell", delta: `${i}:` + "x".repeat(4096) });
    items.push(item); buffer.push(item);
  }
  const merged = buffer.take();
  expect(merged).toHaveLength(1);
  expect((merged[0]!.data.delta as string).length).toBeLessThanOrEqual(16000);
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(items.reduce(applyRunEvent, EMPTY_RUN_STREAM));
});

it("handles a single oversized tool event without mutating it or crossing a control event", () => {
  const items = [event(1, { kind: "tool-output", itemId: "shell", delta: "old".repeat(7000) }),
    event(2, { kind: "approval", approvalId: "a", type: "command" }),
    event(3, { kind: "tool-output", itemId: "shell", delta: "tail" })];
  const buffer = createRunEventBuffer(0);
  items.forEach(item => buffer.push(item));
  const merged = buffer.take();
  expect(items[0]!.data.delta).toHaveLength(21000);
  expect(merged).toHaveLength(3);
  expect((merged[0]!.data.delta as string).length).toBe(16000);
  expect(merged.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(items.reduce(applyRunEvent, EMPTY_RUN_STREAM));
});

it("joins a burst of long text fragments only when draining the buffer", () => {
  const buffer = createRunEventBuffer(0), fragment = "长文本".repeat(2000);
  const original = Array.prototype.join;
  let joins = 0;
  const spy = vi.spyOn(Array.prototype, "join").mockImplementation(function(this: unknown[], separator?: string) {
    if (this.length === 128 && this.every(value => value === fragment)) joins++;
    return original.call(this, separator);
  });
  try {
    for (let i = 1; i <= 128; i++) buffer.push(event(i, { kind: "text-delta", itemId: "answer", delta: fragment }));
    expect(joins).toBe(0);
    const result = buffer.take();
    expect(result).toHaveLength(1);
    expect(result[0]!.data.delta).toBe(fragment.repeat(128));
    expect(joins).toBe(1);
  } finally { spy.mockRestore(); }
});

it("preserves alternating summary indices, large tool tails, and control boundaries", () => {
  const items = [
    event(1, { kind: "summary-delta", itemId: "s", summaryIndex: 0, delta: "甲" }),
    event(2, { kind: "summary-delta", itemId: "s", summaryIndex: 0, delta: "乙" }),
    event(3, { kind: "summary-delta", itemId: "s", summaryIndex: 1, delta: "丙" }),
    event(4, { kind: "tool-output", itemId: "t", delta: "旧".repeat(17000) }),
    event(5, { kind: "tool-output", itemId: "t", delta: "后".repeat(7000) }),
    event(6, { kind: "tool-output", itemId: "t", delta: "末".repeat(11000) }),
    event(7, { kind: "notice", text: "分隔" }),
    event(8, { kind: "tool-output", itemId: "t", delta: "结尾" }),
  ];
  const buffer = createRunEventBuffer(0);
  items.forEach(item => buffer.push(item));
  const result = buffer.take();
  expect(result.map(item => item.sequence)).toEqual([2, 3, 6, 7, 8]);
  expect(result[2]!.data.delta).toBe("后".repeat(5000) + "末".repeat(11000));
  expect(result[2]!.data.outputTruncated).toBe(true);
  expect(result.reduce(applyRunEvent, EMPTY_RUN_STREAM)).toEqual(items.reduce(applyRunEvent, EMPTY_RUN_STREAM));
});
