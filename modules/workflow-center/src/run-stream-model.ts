import type { RunEvent, RunInputReceipt } from "./local-session-client";
import { nativeBackgroundSnapshot, type NativeBackgroundSnapshot } from "./native-background-tasks";

export interface FileChange { path: string; kind: string; diff: string; movePath?: string; diffTruncated?: boolean }
export interface ToolDetails {
  command?: string; cwd?: string; path?: string; pattern?: string; exitCode?: number; durationMs?: number;
  url?: string; queries?: string[]; queriesTruncated?: boolean;
  plannedWaitMs?: number;
  kind?: string; operation?: string; operationTruncated?: boolean;
  locations?: { path: string; line?: number }[]; locationsTruncated?: boolean;
}
function toolDetails(data: unknown): ToolDetails {
  if (!data || typeof data !== "object") return {};
  const value = data as Record<string, unknown>, details: ToolDetails = {};
  for (const key of ["command", "cwd", "path", "pattern", "url"] as const) {
    if (typeof value[key] === "string" && value[key]) details[key] = value[key];
  }
  if (Array.isArray(value.queries)) {
    const queries = value.queries.filter((query): query is string => typeof query === "string" && !!query.trim());
    details.queries = queries.slice(0, 32).map(query => query.slice(0, 16000));
    details.queriesTruncated = value.queriesTruncated === true || queries.length > 32 || queries.some(query => query.length > 16000);
  }
  if (typeof value.exitCode === "number" && Number.isInteger(value.exitCode)) details.exitCode = value.exitCode;
  if (typeof value.durationMs === "number" && Number.isInteger(value.durationMs) && value.durationMs >= 0) details.durationMs = value.durationMs;
  if (typeof value.plannedWaitMs === "number" && Number.isSafeInteger(value.plannedWaitMs) && value.plannedWaitMs >= 0) details.plannedWaitMs = value.plannedWaitMs;
  if (typeof value.kind === "string" && ["read", "edit", "search", "execute", "fetch", "other"].includes(value.kind)) details.kind = value.kind;
  if (typeof value.operation === "string") {
    details.operation = value.operation.slice(0, 16000);
    details.operationTruncated = value.operationTruncated === true || value.operation.length > 16000;
  }
  if (Array.isArray(value.locations)) {
    details.locations = value.locations.filter(item => item && typeof item.path === "string" && item.path).slice(0, 32)
      .map(item => ({ path: item.path, ...(Number.isSafeInteger(item.line) && item.line > 0 ? { line: item.line } : {}) }));
    details.locationsTruncated = value.locationsTruncated === true || value.locations.length > 32;
  }
  return details;
}
export interface Approval {
  type: string; command: string; cwd: string; reason: string; grantRoot: string; changes: FileChange[];
  status: string; decision?: string;
  details?: string; detailsIncomplete?: boolean; fullDiffAvailable?: boolean;
  commandApprovalChoices?: ("accept-session" | "cancel")[];
}
export interface QuestionPrompt {
  question: string; header: string; options: { label: string; description: string }[]; multiple?: boolean; custom?: boolean;
  required?: boolean;
  field?: { type: string; minimum?: number; maximum?: number; minLength?: number; maxLength?: number;
    minItems?: number; maxItems?: number; format?: string };
}
export interface RunQuestion { questions: QuestionPrompt[]; status: string; answers?: string[][]; rejected?: boolean;
  source?: { server: string; message: string; url?: string } }
export interface NativePlan {
  source: "codex" | "opencode" | "claude" | "hermes" | "qoder"; explanation: string;
  steps: { text: string; status: "pending" | "in_progress" | "completed" | "cancelled" }[];
}
function nativePlan(data: Record<string, unknown>): NativePlan | undefined {
  if (!["codex", "opencode", "claude", "hermes", "qoder"].includes(String(data.source)) || !Array.isArray(data.steps)) return;
  if (data.steps.some(step => !step || typeof step.text !== "string" || !step.text.trim()
    || !["pending", "in_progress", "completed", "cancelled"].includes(step.status))) return;
  return { source: data.source as NativePlan["source"], explanation: typeof data.explanation === "string" ? data.explanation : "",
    steps: data.steps.map(({ text, status }) => ({ text, status })) };
}
const tokenKeys = ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens"] as const;
const usageKeys = [...tokenKeys, "contextTokens", "contextWindow", "costUsd", "contextRatio"] as const;
export type NativeUsageSegment = { id: string; status: "completed" | "failed" | "cancelled" } & Partial<Record<typeof tokenKeys[number], number>>;
export type NativeUsage = { source: "codex" | "claude" | "opencode" | "hermes" | "qoder"; scope: "thread" | "turn" | "request"; costKind?: "cli-estimate";
  costScope?: "thread" | "turn" | "request"; segments?: NativeUsageSegment[]; pending?: boolean }
  & Partial<Record<typeof usageKeys[number], number>>;

export interface NativeRateLimitWindow { usedPercent: number; windowDurationMins?: number; resetsAt?: number }
export interface NativeRateLimits {
  source: "codex"; scope: "account"; id: string; name?: string; observedAt: number;
  primary?: NativeRateLimitWindow; secondary?: NativeRateLimitWindow;
}
function nativeRateLimits(data: Record<string, unknown>): NativeRateLimits | undefined {
  if (data.source !== "codex" || data.scope !== "account" || typeof data.id !== "string" || !data.id.trim()
    || typeof data.observedAt !== "number" || !Number.isSafeInteger(data.observedAt) || data.observedAt <= 0) return;
  const limits: NativeRateLimits = { source: "codex", scope: "account", id: data.id, observedAt: data.observedAt };
  if (typeof data.name === "string" && data.name.trim()) limits.name = data.name.trim();
  for (const key of ["primary", "secondary"] as const) {
    const row = data[key] as Record<string, unknown> | null | undefined;
    if (!row || typeof row.usedPercent !== "number" || !Number.isFinite(row.usedPercent) || row.usedPercent < 0) continue;
    const window: NativeRateLimitWindow = { usedPercent: row.usedPercent };
    for (const field of ["windowDurationMins", "resetsAt"] as const) {
      const value = row[field];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) window[field] = value;
    }
    limits[key] = window;
  }
  return limits.primary || limits.secondary ? limits : undefined;
}

function nativeUsage(data: Record<string, unknown>): NativeUsage | undefined {
  if (!["codex", "claude", "opencode", "hermes", "qoder"].includes(String(data.source)) || !["thread", "turn", "request"].includes(String(data.scope))) return;
  const usage = { source: data.source, scope: data.scope } as NativeUsage;
  for (const key of usageKeys) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && (key === "contextRatio"
      ? data.source === "qoder" && value <= 1 : key === "costUsd" || Number.isInteger(value))) usage[key] = value;
  }
  if (data.costKind === "cli-estimate") usage.costKind = "cli-estimate";
  // Never invent a price or retain a stale context from another snapshot.
  if (!usage.costKind) delete usage.costUsd;
  if (usage.costKind && ["thread", "turn", "request"].includes(String(data.costScope))) usage.costScope = data.costScope as NativeUsage["costScope"];
  if (data.source === "claude" && Array.isArray(data.segments)) {
    const segments = new Map<string, NativeUsageSegment>();
    for (const row of data.segments) {
      if (!row || typeof row.id !== "string" || !row.id || !["completed", "failed", "cancelled"].includes(row.status)) continue;
      const segment: NativeUsageSegment = { id: row.id, status: row.status };
      for (const key of tokenKeys) if (typeof row[key] === "number" && Number.isInteger(row[key]) && row[key] >= 0) segment[key] = row[key];
      segments.set(segment.id, segment);
    }
    usage.segments = [...segments.values()];
    usage.pending = data.pending === true;
  }
  return usage;
}
type ChildMessage = { id: string; text: string; truncated: boolean };
export interface SubtaskProgress { totalTokens?: number; toolUses?: number; durationMs?: number; lastToolName?: string }
function subtaskProgress(data: unknown): SubtaskProgress | undefined {
  if (!data || typeof data !== "object") return;
  const value = data as Record<string, unknown>, progress: SubtaskProgress = {};
  for (const key of ["totalTokens", "toolUses", "durationMs"] as const) {
    if (typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0) progress[key] = value[key];
  }
  if (typeof value.lastToolName === "string" && value.lastToolName.trim()) progress.lastToolName = value.lastToolName.trim().slice(0, 160);
  return Object.keys(progress).length ? progress : undefined;
}
type ToolState = { name: string; status: string; output: string; details?: ToolDetails; outputTruncated?: boolean; childOutput?: string; childOutputTruncated?: boolean; childMessages?: ChildMessage[]; childMessagesTruncated?: boolean; subtaskId?: string; subtaskRunId?: string; subtaskType?: "local_agent" | "local_bash"; subtaskProgress?: SubtaskProgress; collabChildIds?: string[] };

function childMessages(previous: ToolState | undefined, data: Record<string, unknown>) {
  const id = data.childMessageId, text = data.childOutput;
  if (typeof id !== "string" || !id || id.length > 128 || typeof text !== "string")
    return { childMessages: previous?.childMessages, childMessagesTruncated: previous?.childMessagesTruncated };
  const list = previous?.childMessages ? [...previous.childMessages] : [];
  const index = list.findIndex(message => message.id === id);
  const message = { id, text: text.slice(-16000), truncated: data.childOutputTruncated === true || text.length > 16000 };
  if (index < 0) list.push(message); else list[index] = message;
  const truncated = previous?.childMessagesTruncated || list.length > 20;
  return { childMessages: list.slice(-20), childMessagesTruncated: !!truncated };
}

export interface RunStreamState {
  order: { kind: "text" | "summary" | "tool" | "file" | "approval" | "question" | "notice" | "input"; id: string }[];
  sequence: number; eventTaskId?: string; texts: Record<string, string>; nonEmptyTextCount?: number; activeTextId?: string;
  summaries: Record<string, { parts: Record<number, string>; complete: boolean }>;
  tools: Record<string, ToolState>;
  files: Record<string, { status: string; changes: FileChange[]; source?: string }>;
  approvals: Record<string, Approval>;
  questions: Record<string, RunQuestion>;
  diff: string; notices: string[]; mode?: string; effort?: string; variant?: string;
  model?: { source: "codex" | "claude" | "opencode"; scope: "session" | "response"; ids: string[] };
  phase?: "connecting" | "session" | "submitting";
  runtimeStatus?: { phase: "queued" | "retrying" | "compacting" | "settling"; text: string };
  continued?: boolean; terminal: boolean; turnId?: string; usage?: NativeUsage; rateLimits?: NativeRateLimits[]; plan?: NativePlan;
  outcomeUnconfirmed?: boolean;
  inputMode?: "queue";
  backgroundTasks?: NativeBackgroundSnapshot;
  inputStates?: Record<string, Pick<RunInputReceipt, "status" | "error">>;
}
export const EMPTY_RUN_STREAM: RunStreamState = { order: [], sequence: 0, texts: {}, nonEmptyTextCount: 0, summaries: {}, tools: {}, files: {}, approvals: {}, questions: {}, diff: "", notices: [], terminal: false };

function put<T>(table: Record<string, T>, key: string, value: T, owned?: WeakSet<object>): Record<string, T> {
  const next = owned?.has(table) ? table : { ...table };
  // Match computed-property spread semantics, including literal native IDs.
  Object.defineProperty(next, key, { value, writable: true, enumerable: true, configurable: true });
  owned?.add(next);
  return next;
}

function append<T>(items: T[], item: T, owned?: WeakSet<object>): T[] {
  const next = owned?.has(items) ? items : [...items];
  next.push(item); owned?.add(next);
  return next;
}

export function applyRunEvent(state: RunStreamState, event: RunEvent): RunStreamState {
  return reduceRunEvent(state, event);
}

/** Publish only the returned snapshot. Observer values are local to this batch. */
export function applyRunEvents(state: RunStreamState, events: readonly RunEvent[], observe?: (event: RunEvent, current: RunStreamState) => void): RunStreamState {
  const owned = new WeakSet<object>();
  for (const event of events) {
    state = reduceRunEvent(state, event, owned);
    observe?.(event, state);
  }
  return state;
}

function reduceRunEvent(state: RunStreamState, event: RunEvent, owned?: WeakSet<object>): RunStreamState {
  // The gateway ends a run's event stream at its terminal receipt. Late
  // callbacks cannot change the final answer or revive a pending operation.
  if (state.terminal || event.sequence <= state.sequence) return state;
  const next = { ...state, sequence: event.sequence, eventTaskId: event.taskId };
  const d = event.data;
  const id = typeof d.itemId === "string" ? d.itemId : "";
  function item<T>(kind: RunStreamState["order"][number]["kind"], table: Record<string, T>, key: string, value: T) {
    // Updates keep their first-seen timeline position, including numeric IDs.
    if (!Object.hasOwn(table, key)) next.order = append(next.order, { kind, id: key }, owned);
    return put(table, key, value, owned);
  }
  if (d.kind === "phase" && !state.terminal && (d.phase === "connecting" || d.phase === "session" || d.phase === "submitting")) next.phase = d.phase;
  else if (d.kind === "runtime-status" && !state.terminal) {
    if (d.phase === null) next.runtimeStatus = undefined;
    else if ((d.phase === "queued" || d.phase === "retrying" || d.phase === "compacting" || d.phase === "settling") && typeof d.text === "string" && d.text.trim())
      next.runtimeStatus = { phase: d.phase, text: d.text };
  }
  else if (d.kind === "thread") { next.continued = d.continued === true; next.mode = String(d.mode || "read-only"); next.effort = typeof d.effort === "string" ? d.effort : undefined; next.variant = typeof d.variant === "string" ? d.variant : undefined; }
  else if (d.kind === "model" && ["codex", "claude", "opencode"].includes(String(d.source))
    && (d.scope === "session" || d.scope === "response") && typeof d.model === "string" && d.model.trim()) {
    // Response records supersede session aliases; request values are never evidence.
    if (state.model?.scope !== "response" || d.scope === "response") {
      const model = d.model.trim(), previous = state.model;
      if (previous && previous.source === d.source && previous.scope === d.scope) {
        if (!previous.ids.includes(model)) next.model = { ...previous, ids: [...previous.ids, model] };
      } else next.model = { source: d.source as NonNullable<RunStreamState["model"]>["source"], scope: d.scope, ids: [model] };
    }
  }
  else if (d.kind === "usage") next.usage = nativeUsage(d);
  else if (d.kind === "rate-limits") {
    const limits = nativeRateLimits(d);
    if (limits) {
      const previous = state.rateLimits || [], index = previous.findIndex(row => row.id === limits.id);
      next.rateLimits = index < 0 ? [...previous, limits]
        : previous.map((row, i) => i === index ? { ...row, ...limits } : row);
    }
  }
  else if (d.kind === "plan") next.plan = nativePlan(d) || state.plan;
  else if (d.kind === "background-tasks") next.backgroundTasks = nativeBackgroundSnapshot(d) || state.backgroundTasks;
  else if (d.kind === "turn" && typeof d.turnId === "string") { next.phase = undefined; next.turnId = d.turnId; next.inputMode = d.inputMode === "queue" ? "queue" : undefined; }
  else if (d.kind === "input-start" && typeof d.requestId === "string" && d.requestId
    && !state.order.some(item => item.kind === "input" && item.id === d.requestId)) {
    next.order = append(state.order, { kind: "input", id: d.requestId }, owned);
  }
  else if (d.kind === "input-state" && typeof d.requestId === "string" && d.requestId
    && ["queued", "delivered", "rejected", "cancelled", "unconfirmed"].includes(String(d.status))) {
    next.inputStates = put(state.inputStates || {}, d.requestId, { status: d.status as RunInputReceipt["status"], error: typeof d.error === "string" ? d.error : "" }, owned);
  }
  else if (id && ((d.kind === "text-delta" && typeof d.delta === "string") || (d.kind === "text" && typeof d.text === "string"))) {
    const previous = state.texts[id] || "";
    const text = d.kind === "text-delta" ? previous + d.delta : d.text as string;
    const count = state.nonEmptyTextCount ?? Object.values(state.texts).filter(Boolean).length;
    next.texts = item("text", state.texts, id, text);
    next.nonEmptyTextCount = count + Number(!!text) - Number(!!previous);
    next.activeTextId = id;
  }
  else if (id && d.kind === "summary-delta" && typeof d.delta === "string" && d.delta
    && typeof d.summaryIndex === "number" && Number.isSafeInteger(d.summaryIndex) && d.summaryIndex >= 0 && !state.terminal && !state.summaries[id]?.complete) {
    const parts = state.summaries[id]?.parts || {};
    next.summaries = item("summary", state.summaries, id, { parts: { ...parts, [d.summaryIndex]: (parts[d.summaryIndex] || "") + d.delta }, complete: false });
  }
  else if (id && d.kind === "summary" && Array.isArray(d.parts) && d.parts.every(part => typeof part === "string")) {
    next.summaries = item("summary", state.summaries, id, { parts: Object.fromEntries(d.parts.map((part, index) => [index, part])), complete: true });
  }
  else if (id && d.kind === "tool") next.tools = item("tool", state.tools, id, {
    name: typeof d.name === "string" ? d.name : "工具", status: typeof d.status === "string" ? d.status : "running",
    details: { ...state.tools[id]?.details, ...toolDetails(d.details) },
    subtaskId: typeof d.subtaskId === "string" && d.subtaskId ? d.subtaskId : state.tools[id]?.subtaskId,
    subtaskRunId: "subtaskRunId" in d ? (typeof d.subtaskRunId === "string" && d.subtaskRunId ? d.subtaskRunId : undefined) : state.tools[id]?.subtaskRunId,
    subtaskProgress: "subtaskProgress" in d ? subtaskProgress(d.subtaskProgress) : state.tools[id]?.subtaskProgress,
    subtaskType: "subtaskType" in d ? (d.subtaskType === "local_agent" || d.subtaskType === "local_bash" ? d.subtaskType : undefined) : state.tools[id]?.subtaskType,
    collabChildIds: Array.isArray(d.collabChildIds) ? [...new Set(d.collabChildIds.filter((value): value is string => typeof value === "string" && value.length > 0 && value.length <= 512))].slice(0, 32) : state.tools[id]?.collabChildIds,
    output: typeof d.output === "string" && d.output ? d.output.slice(-16000) : state.tools[id]?.output || "",
    outputTruncated: typeof d.output === "string" && d.output
      ? d.outputTruncated === true || d.output.length > 16000 : state.tools[id]?.outputTruncated,
    childOutput: typeof d.childOutput === "string" ? d.childOutput.slice(-16000) : state.tools[id]?.childOutput,
    childOutputTruncated: typeof d.childOutput === "string" ? d.childOutputTruncated === true || d.childOutput.length > 16000 : state.tools[id]?.childOutputTruncated,
    ...childMessages(state.tools[id], d),
  });
  else if (id && d.kind === "tool-output" && typeof d.delta === "string") next.tools = item("tool", state.tools, id, {
    ...(state.tools[id] || { name: "命令", status: "running" }), output: ((state.tools[id]?.output || "") + d.delta).slice(-16000),
    outputTruncated: state.tools[id]?.outputTruncated || d.outputTruncated === true || (state.tools[id]?.output.length || 0) + d.delta.length > 16000,
  });
  else if (id && d.kind === "file-change" && Array.isArray(d.changes)) next.files = item("file", state.files,
    id, { status: String(d.status || "inProgress"), changes: d.changes as FileChange[], source: String(d.source || "native") });
  else if (d.kind === "approval" && typeof d.approvalId === "string") next.approvals = item("approval", state.approvals,
    d.approvalId, { type: String(d.type), command: String(d.command || ""), cwd: String(d.cwd || ""),
      reason: String(d.reason || ""), grantRoot: String(d.grantRoot || ""), details: String(d.details || ""), detailsIncomplete: d.detailsIncomplete === true, fullDiffAvailable: d.fullDiffAvailable === true,
      commandApprovalChoices: Array.isArray(d.commandApprovalChoices) ? d.commandApprovalChoices.filter((value): value is "accept-session" | "cancel" => value === "accept-session" || value === "cancel") : undefined,
      changes: (d.changes || []) as FileChange[], status: "pending" });
  else if (d.kind === "approval-resolved" && typeof d.approvalId === "string" && state.approvals[d.approvalId]) next.approvals = item(
    "approval", state.approvals, d.approvalId, { ...state.approvals[d.approvalId]!, status: String(d.status), decision: String(d.decision || "") });
  else if (d.kind === "question" && typeof d.questionId === "string" && Array.isArray(d.questions)) next.questions = item(
    "question", state.questions, d.questionId, state.questions[d.questionId] || { questions: d.questions as QuestionPrompt[],
      ...(d.source && typeof d.source === "object" ? { source: d.source as RunQuestion["source"] } : {}), status: "pending" });
  else if (d.kind === "question-resolved" && typeof d.questionId === "string" && state.questions[d.questionId]) next.questions = item(
    "question", state.questions, d.questionId, { ...state.questions[d.questionId]!, status: String(d.status), answers: d.answers as string[][], rejected: d.rejected === true });
  else if (d.kind === "diff" && typeof d.diff === "string") next.diff = d.diff;
  // Older gateways stored this transient Codex status as a history notice.
  else if (d.kind === "notice" && d.text === "Codex 报告执行错误，等待最终轮次状态；不会自动重新提交。")
    next.runtimeStatus = { phase: "settling", text: d.text };
  else if (d.kind === "notice" && typeof d.text === "string") {
    next.order = append(next.order, { kind: "notice", id: String(state.notices.length) }, owned);
    next.notices = append(state.notices, d.text, owned);
  }
  if (["completed", "cancelled", "failed"].includes(event.type)) {
    next.terminal = true;
    if (event.type === "failed" && d.code === "native_unconfirmed") next.outcomeUnconfirmed = true;
    next.phase = undefined;
    next.runtimeStatus = undefined;
    next.tools = Object.fromEntries(Object.entries(next.tools).map(([key, tool]) => [key,
      ["running", "inProgress"].includes(tool.status) ? { ...tool, status: event.type === "completed" ? "ended" : event.type } : tool]));
    next.files = Object.fromEntries(Object.entries(next.files).map(([key, file]) => [key,
      file.status === "inProgress" ? { ...file, status: "ended" } : file]));
    next.approvals = Object.fromEntries(Object.entries(next.approvals).map(([key, approval]) => [key,
      approval.status === "pending" ? { ...approval, status: "expired" } : approval]));
    next.questions = Object.fromEntries(Object.entries(next.questions).map(([key, question]) => [key,
      question.status === "pending" ? { ...question, status: "expired" } : question]));
    if (!Object.keys(next.texts).length && typeof d.answer === "string" && d.answer) {
      next.texts = { result: d.answer };
      next.nonEmptyTextCount = 1;
      next.order = append(next.order, { kind: "text", id: "result" }, owned);
    }
  }
  return next;
}
