import { expect, it } from "vitest";
import { applyRunEvent, EMPTY_RUN_STREAM } from "./run-stream-model";

it("replaces the native background set, preserving invalid observations and not inventing tools", () => {
  const event = (sequence: number, tasks: unknown, source = "claude") => ({ taskId: "owned", sequence, type: "progress",
    data: { kind: "background-tasks", source, tasks } });
  const first = applyRunEvent(EMPTY_RUN_STREAM, event(1, [{ taskId: "native-only", runId: "001", name: "原端任务", prompt: "PRIVATE" }]));
  expect(first.backgroundTasks?.tasks).toEqual([{ taskId: "native-only", runId: "001", name: "原端任务" }]);
  expect(first.tools).toBe(EMPTY_RUN_STREAM.tools);
  expect(first.order).toBe(EMPTY_RUN_STREAM.order);
  for (const tasks of [null, [{}], [{ taskId: "a", name: "one" }, { taskId: "a", name: "two" }]]) {
    expect(applyRunEvent(first, event(2, tasks)).backgroundTasks).toBe(first.backgroundTasks);
  }
  expect(applyRunEvent(first, event(2, [], "other")).backgroundTasks).toBe(first.backgroundTasks);
  const empty = applyRunEvent(first, event(2, []));
  expect(empty.backgroundTasks?.tasks).toEqual([]);
  expect(empty.terminal).toBe(false);
});

it("retains the last observed set after turn end and ignores late snapshots", () => {
  const state = applyRunEvent(EMPTY_RUN_STREAM, { taskId: "owned", sequence: 1, type: "progress",
    data: { kind: "background-tasks", source: "claude", tasks: [{ taskId: "a", name: "未知原生任务" }] } });
  const ended = applyRunEvent(state, { taskId: "owned", sequence: 2, type: "completed", data: {} });
  expect(ended.backgroundTasks).toBe(state.backgroundTasks);
  expect(applyRunEvent(ended, { taskId: "owned", sequence: 3, type: "progress",
    data: { kind: "background-tasks", source: "claude", tasks: [] } })).toBe(ended);
});
