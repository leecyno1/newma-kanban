import { expect, it } from "vitest";
import { mergeCodexWatchPlan, pauseCodexWatchPlans } from "./codex-watch-plan";
import { parseCodexWatchEvent } from "./codex-watch-model";
import type { CodexWatchEvent } from "./local-session-client";

const update: Extract<CodexWatchEvent, { type: "plan-update" }> = { type: "plan-update", turnId: "turn", explanation: "原生计划", truncated: false,
  steps: [{ text: "调查", status: "completed" }, { text: "实现", status: "in_progress" }] };

it("replaces snapshots, accepts empty plans, and never completes outstanding steps on turn end", () => {
  const first = mergeCodexWatchPlan([], update, 1);
  const completed = mergeCodexWatchPlan(first, { type: "turn-complete", turnId: "turn", status: "interrupted" }, 1);
  expect(completed[0]).toMatchObject({ ended: true, plan: { steps: update.steps } });
  expect(mergeCodexWatchPlan(completed, update, 2)).toBe(completed);
  expect(mergeCodexWatchPlan(first, { ...update, steps: [] }, 1)[0]?.plan.steps).toEqual([]);
  expect(mergeCodexWatchPlan(first, { ...update, turnId: "other" }, 1)).toHaveLength(2);
});

it("retains disconnected progress as stale until a fresh snapshot, rejecting older generations", () => {
  const paused = pauseCodexWatchPlans(mergeCodexWatchPlan([], update, 1), 1);
  expect(paused[0]?.stale).toBe(true);
  const resumed = mergeCodexWatchPlan(paused, { ...update, steps: [{ text: "复核", status: "pending" }] }, 2);
  expect(resumed).toHaveLength(1);
  expect(resumed[0]).toMatchObject({ generation: 2, stale: false, plan: { steps: [{ text: "复核", status: "pending" }] } });
  expect(mergeCodexWatchPlan(resumed, update, 1)).toBe(resumed);
  expect(pauseCodexWatchPlans(resumed, 1)[0]?.stale).toBe(false);
});

it("parses bounded progress without inventing unknown statuses", () => {
  expect(parseCodexWatchEvent(update)).toEqual(update);
  expect(parseCodexWatchEvent({ ...update, steps: [] })).toBeDefined();
  expect(parseCodexWatchEvent({ ...update, steps: [{ text: "work", status: "unknown" }] })).toBeUndefined();
  expect(parseCodexWatchEvent({ ...update, steps: Array(101).fill(update.steps[0]) })).toBeUndefined();
});
