import type { CodexWatchEvent } from "./local-session-client";
import type { NativePlan } from "./run-stream-model";

export interface CodexWatchPlan {
  turnId: string; generation: number; plan: NativePlan; ended: boolean; stale: boolean; truncated: boolean;
}

/** Plans are authoritative snapshots, not append-only reply fragments. */
export function mergeCodexWatchPlan(plans: CodexWatchPlan[], event: CodexWatchEvent, generation: number): CodexWatchPlan[] {
  if (event.type === "turn-complete") return plans.map(plan => plan.turnId === event.turnId ? { ...plan, ended: true, stale: false } : plan);
  if (event.type !== "plan-update") return plans;
  const index = plans.findIndex(plan => plan.turnId === event.turnId), previous = plans[index];
  if (previous?.ended || previous && previous.generation > generation) return plans;
  const next: CodexWatchPlan = { turnId: event.turnId, generation, ended: false, stale: false, truncated: event.truncated,
    plan: { source: "codex", explanation: event.explanation, steps: event.steps } };
  return (index < 0 ? [...plans, next] : plans.map((plan, i) => i === index ? next : plan)).slice(-20);
}

export function pauseCodexWatchPlans(plans: CodexWatchPlan[], generation: number): CodexWatchPlan[] {
  return plans.map(plan => plan.generation === generation && !plan.ended ? { ...plan, stale: true } : plan);
}
