import type { CodexCommandStatus, CodexToolSnapshot, CodexWatchEvent, CodexWatchFile, LocalMessage } from "./local-session-client";

type CommonItem = { turnId: string; itemId: string; generation: number; partial: boolean; complete: boolean; stale: boolean; observedAt: number; recovered?: boolean;
  recordOutput?: { text: string; truncated: boolean } };
export type CodexWatchTextItem = CommonItem & { kind: "message" | "plan"; text: string; truncated: boolean; baseline?: string[] };
export type CodexWatchCommandItem = CommonItem & { kind: "command"; command: string; cwd: string; metadataTruncated: boolean;
  status: CodexCommandStatus; output: string; priorOutput?: string; outputTruncated: boolean; outputUnavailable: boolean; exitCode: number | null; durationMs: number | null };
export type CodexWatchFilesItem = CommonItem & { kind: "files"; status: CodexCommandStatus; files: CodexWatchFile[]; filesTruncated: boolean };
export type CodexWatchToolItem = CommonItem & CodexToolSnapshot & { kind: "tool"; progress: string; progressTruncated: boolean };
export type CodexWatchItem = CodexWatchTextItem | CodexWatchCommandItem | CodexWatchFilesItem | CodexWatchToolItem;

const limit = 1_000_000;
const commandOutputLimit = 16_000;

function validFiles(files: unknown): files is CodexWatchFile[] {
  return Array.isArray(files) && files.length <= 30 && files.every(file => file && typeof file === "object"
    && typeof file.path === "string" && ["add", "update", "delete"].includes(file.kind)
    && (file.movePath === null || typeof file.movePath === "string")
    && typeof file.diff === "string" && typeof file.truncated === "boolean");
}

export function parseCodexWatchEvent(value: unknown): CodexWatchEvent | undefined {
  if (!value || typeof value !== "object") return;
  const event = value as Record<string, unknown>;
  if (event.recovered !== undefined && (event.recovered !== true
      || !["tool-complete", "command-complete", "files-complete"].includes(String(event.type))
      || !["completed", "failed", "declined"].includes(String(event.status)))) return;
  if (event.type === "pong") return { type: "pong" };
  if (event.type === "output-recovered" && typeof event.turnId === "string" && !!event.turnId
      && typeof event.itemId === "string" && !!event.itemId && ["tool", "command"].includes(String(event.kind))
      && typeof event.text === "string" && event.text.length <= 16000 && typeof event.truncated === "boolean") return event as CodexWatchEvent;
  if (["tool-start", "tool-complete"].includes(String(event.type)) && typeof event.turnId === "string" && !!event.turnId
      && typeof event.itemId === "string" && !!event.itemId && ["mcp", "dynamic", "web"].includes(String(event.toolKind))
      && typeof event.name === "string" && event.name.length <= 512
      && [event.arguments, event.output, event.error].every(value => value === null || typeof value === "string" && value.length <= 16000)
      && ["inProgress", "completed", "failed"].includes(String(event.status))
      && (event.durationMs === null || Number.isSafeInteger(event.durationMs) && Number(event.durationMs) >= 0)
      && typeof event.truncated === "boolean" && typeof event.nonTextOmitted === "boolean") return event as CodexWatchEvent;
  if (event.type === "tool-progress" && typeof event.turnId === "string" && !!event.turnId
      && typeof event.itemId === "string" && !!event.itemId && typeof event.text === "string" && event.text.length <= 4000
      && typeof event.truncated === "boolean") return event as CodexWatchEvent;
  if (event.type === "usage-update" && typeof event.turnId === "string" && !!event.turnId
      && event.usage && typeof event.usage === "object" && !Array.isArray(event.usage)) {
    const usage: import("./local-session-client").CodexWatchUsage = {};
    for (const key of ["inputTokens", "outputTokens", "totalTokens", "cachedInputTokens", "cacheWriteInputTokens", "reasoningOutputTokens", "contextTokens", "contextWindow"] as const) {
      const value = (event.usage as Record<string, unknown>)[key];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || key === "contextWindow" && value === 0) return;
      usage[key] = value;
    }
    return { type: "usage-update", turnId: event.turnId, usage };
  }
  if (event.type === "plan-update" && typeof event.turnId === "string" && !!event.turnId
      && typeof event.explanation === "string" && event.explanation.length <= 16000 && typeof event.truncated === "boolean"
      && Array.isArray(event.steps) && event.steps.length <= 100 && event.steps.every(step => step && typeof step === "object"
        && typeof step.text === "string" && step.text.length <= 4000 && ["pending", "in_progress", "completed"].includes(step.status))) return event as CodexWatchEvent;
  if (event.type === "ready" && typeof event.sessionId === "string") return event as CodexWatchEvent;
  if (event.type === "error" && typeof event.message === "string") return event as CodexWatchEvent;
  if (event.type === "approval-revised" && typeof event.rejectedReviewToken === "string"
      && /^[a-f0-9]{64}$/.test(event.rejectedReviewToken)
      && event.approval && typeof event.approval === "object"
      && (event.approval as { type?: unknown }).type === "approval-request") {
    const approval = parseCodexWatchEvent(event.approval);
    if (approval?.type === "approval-request" && approval.approvalKind === "file"
        && approval.requestKey === event.requestKey && approval.delivery === null
        && approval.reviewToken !== event.rejectedReviewToken) return {
      type: "approval-revised", requestKey: approval.requestKey, rejectedReviewToken: event.rejectedReviewToken, approval,
    };
    return;
  }
  if (event.type === "approval-request" && typeof event.requestKey === "string" && /^[a-f0-9]{64}$/.test(event.requestKey)
      && typeof event.reviewToken === "string" && /^[a-f0-9]{64}$/.test(event.reviewToken)
      && [event.turnId, event.itemId, event.command, event.cwd, event.reason].every(value => typeof value === "string")
      && typeof event.canAccept === "boolean" && typeof event.incomplete === "boolean"
      && [null, "decline", "cancel"].includes(event.rejectDecision as null | string)
      && (event.approvalKind === undefined || event.approvalKind === "file"
        && (event.files === undefined && !event.canAccept || validFiles(event.files)
          && (!event.canAccept || !event.incomplete && event.files.length > 0 && event.files.every(file => !file.truncated))))
      && [null, "sent", "unconfirmed"].includes(event.delivery as null | string)) return event as CodexWatchEvent;
  if (event.type === "approval-receipt" && typeof event.requestKey === "string" && ["sent", "unconfirmed"].includes(String(event.status))) return event as CodexWatchEvent;
  if (event.type === "approval-resolved" && typeof event.requestKey === "string") return event as CodexWatchEvent;
  if (event.type === "approval-error" && typeof event.requestKey === "string" && typeof event.message === "string") return event as CodexWatchEvent;
  if (event.type === "question-request" && typeof event.requestKey === "string" && /^[a-f0-9]{64}$/.test(event.requestKey)
      && typeof event.reviewToken === "string" && /^[a-f0-9]{64}$/.test(event.reviewToken)
      && typeof event.turnId === "string" && typeof event.itemId === "string"
      && typeof event.blocking === "boolean" && typeof event.canAnswer === "boolean" && typeof event.incomplete === "boolean"
      && [null, "sent", "unconfirmed"].includes(event.delivery as null | string)
      && Array.isArray(event.questions) && event.questions.length <= 8 && (!event.canAnswer || event.questions.length > 0)
      && event.questions.every(q => q && typeof q === "object" && typeof q.header === "string" && typeof q.question === "string"
        && Array.isArray(q.options) && q.options.length <= 33 && q.options.every((option: unknown) =>
          !!option && typeof option === "object" && typeof (option as { label?: unknown }).label === "string"
          && typeof (option as { description?: unknown }).description === "string"))) return event as CodexWatchEvent;
  if (event.type === "question-receipt" && typeof event.requestKey === "string" && ["sent", "unconfirmed"].includes(String(event.status))) return event as CodexWatchEvent;
  if (event.type === "question-resolved" && typeof event.requestKey === "string") return event as CodexWatchEvent;
  if (event.type === "question-error" && typeof event.requestKey === "string" && typeof event.message === "string") return event as CodexWatchEvent;
  if (event.type === "turn-complete" && typeof event.turnId === "string"
      && ["completed", "failed", "interrupted"].includes(String(event.status))) return event as CodexWatchEvent;
  if (["command-start", "command-complete"].includes(String(event.type)) && typeof event.turnId === "string" && !!event.turnId
      && typeof event.itemId === "string" && !!event.itemId && typeof event.command === "string" && typeof event.cwd === "string"
      && typeof event.metadataTruncated === "boolean" && ["inProgress", "completed", "failed", "declined"].includes(String(event.status))
      && (event.output === null || typeof event.output === "string") && typeof event.outputTruncated === "boolean"
      && (event.exitCode === null || Number.isSafeInteger(event.exitCode))
      && (event.durationMs === null || Number.isSafeInteger(event.durationMs) && Number(event.durationMs) >= 0)) return event as CodexWatchEvent;
  if (event.type === "command-output" && typeof event.turnId === "string" && !!event.turnId && typeof event.itemId === "string"
      && !!event.itemId && typeof event.text === "string" && typeof event.truncated === "boolean") return event as CodexWatchEvent;
  if (["files-start", "files-update", "files-complete"].includes(String(event.type)) && typeof event.turnId === "string" && !!event.turnId
      && typeof event.itemId === "string" && !!event.itemId && typeof event.filesTruncated === "boolean" && validFiles(event.files)
      && (event.type === "files-update" ? event.status === null
        : ["inProgress", "completed", "failed", "declined"].includes(String(event.status)))) return event as CodexWatchEvent;
  if (["item-start", "delta", "item-complete", "item-recovered"].includes(String(event.type)) && typeof event.turnId === "string"
      && typeof event.itemId === "string" && ["message", "plan"].includes(String(event.kind))
      && (event.type === "item-start" || typeof event.text === "string")) return event as CodexWatchEvent;
  return;
}

/** A completion replaces fragments without moving the item behind later events. */
function replaceCompleted(items: CodexWatchItem[], value: CodexWatchItem): CodexWatchItem[] {
  const first = items.findIndex(item => item.turnId === value.turnId && item.itemId === value.itemId);
  if (first < 0) return [...items, value].slice(-50);
  return items.flatMap((item, index) => item.turnId === value.turnId && item.itemId === value.itemId
    ? index === first ? [value] : [] : [item]).slice(-50);
}

/** Never join fragments from separate connections: a reconnect may have missed text. */
export function mergeCodexWatch(items: CodexWatchItem[], event: CodexWatchEvent, generation: number, observedAt: number, baseline?: string[]): CodexWatchItem[] {
  if (event.type === "output-recovered") {
    const matching = items.filter(item => item.turnId === event.turnId && item.itemId === event.itemId);
    const previous = matching[matching.length - 1];
    if (!previous || matching.some(item => item.kind !== event.kind || item.complete || !item.stale)) return items;
    return replaceCompleted(items, { ...previous, generation, recordOutput: { text: event.text, truncated: event.truncated } });
  }
  if ("recovered" in event && event.recovered) {
    const kind = event.type === "tool-complete" ? "tool" : event.type === "command-complete" ? "command"
      : event.type === "files-complete" ? "files" : undefined;
    const matching = items.filter(item => item.turnId === event.turnId && item.itemId === event.itemId);
    const previous = matching.find(item => item.kind === kind && item.stale && !item.complete);
    // A delayed history response cannot replace newer live output or add an
    // unrequested item. Recovery never confers permission to execute anything.
    if (!previous || matching.some(item => item.kind !== kind || item.complete || !item.stale)) return items;
    const { recovered: _, ...completion } = event;
    return mergeCodexWatch(items, completion, generation, observedAt, baseline).map(item =>
      item.turnId === event.turnId && item.itemId === event.itemId
        ? { ...item, recovered: true, observedAt: previous.observedAt } : item);
  }
  if (event.type === "turn-complete")
    return items.map(item => item.turnId === event.turnId && !item.complete ? { ...item, stale: true } : item);
  if (event.type === "tool-start" || event.type === "tool-complete" || event.type === "tool-progress") {
    const same = (item: CodexWatchItem) => item.turnId === event.turnId && item.itemId === event.itemId;
    if (event.type !== "tool-complete" && items.some(item => same(item) && item.complete)) return items;
    const index = items.findIndex(item => same(item) && item.generation === generation);
    const found = items[index];
    if (found && found.kind !== "tool") return items;
    const previous = found?.kind === "tool" ? found : undefined;
    const snapshot: CodexToolSnapshot = event.type === "tool-progress" ? previous ?? {
      toolKind: "mcp", name: "MCP 工具", arguments: null, output: null, error: null, status: "inProgress",
      durationMs: null, truncated: false, nonTextOmitted: false,
    } : event;
    const value: CodexWatchToolItem = { ...snapshot, kind: "tool", turnId: event.turnId, itemId: event.itemId, generation,
      observedAt: previous?.observedAt ?? observedAt, complete: event.type === "tool-complete", stale: false,
      partial: event.type === "tool-complete" ? false : event.type === "tool-progress" ? previous?.partial ?? true : false,
      progress: event.type === "tool-progress" ? event.text : previous?.progress ?? "",
      progressTruncated: event.type === "tool-progress" ? event.truncated : previous?.progressTruncated ?? false };
    if (value.complete) return replaceCompleted(items, value);
    if (index < 0) return [...items, value].slice(-50);
    const next = items.slice(); next[index] = value; return next;
  }
  if (event.type === "item-recovered") {
    const same = (item: CodexWatchItem) => item.turnId === event.turnId && item.itemId === event.itemId && item.kind === event.kind;
    if (items.some(item => same(item) && item.complete)) return items;
    const previous = items.find(item => same(item) && item.stale && !item.complete) as CodexWatchTextItem | undefined;
    if (!previous) return items;
    return replaceCompleted(items, { turnId: event.turnId, itemId: event.itemId, generation, kind: event.kind,
      text: event.text.slice(0, limit), partial: false, complete: true, stale: false, recovered: true,
      truncated: event.text.length > limit, observedAt: previous.observedAt, baseline: previous.baseline ?? baseline });
  }
  if (event.type === "files-start" || event.type === "files-update" || event.type === "files-complete") {
    if (event.type !== "files-complete" && items.some(item => item.turnId === event.turnId && item.itemId === event.itemId && item.complete)) return items;
    const index = items.findIndex(item => item.generation === generation && item.turnId === event.turnId && item.itemId === event.itemId);
    const found = index < 0 ? undefined : items[index];
    const previous = found?.kind === "files" ? found : undefined;
    if ((found && !previous) || (previous?.complete && event.type !== "files-complete") || (previous && event.type === "files-start")) return items;
    const earlier = event.type === "files-complete" && !previous
      ? [...items].reverse().find(item => item.kind === "files" && item.turnId === event.turnId && item.itemId === event.itemId) as CodexWatchFilesItem | undefined
      : undefined;
    const prior = previous || earlier;
    const value: CodexWatchFilesItem = { turnId: event.turnId, itemId: event.itemId,
      generation: prior?.complete ? prior.generation : generation, kind: "files", status: event.status || previous?.status || "inProgress",
      files: event.files, filesTruncated: event.filesTruncated, partial: event.type === "files-complete" ? false : previous?.partial ?? event.type === "files-update",
      complete: event.type === "files-complete", stale: false, observedAt: previous?.observedAt || observedAt };
    if (value.complete) return replaceCompleted(items, value);
    if (index < 0) return [...items, value].slice(-50);
    const next = items.slice(); next[index] = value; return next;
  }
  if (event.type === "command-start" || event.type === "command-output" || event.type === "command-complete") {
    if (event.type !== "command-complete" && items.some(item => item.turnId === event.turnId && item.itemId === event.itemId && item.complete)) return items;
    const index = items.findIndex(item => item.generation === generation && item.turnId === event.turnId && item.itemId === event.itemId);
    const found = index < 0 ? undefined : items[index];
    const previous = found?.kind === "command" ? found : undefined;
    if ((found && !previous) || (previous?.complete && event.type !== "command-complete")) return items;
    if (event.type === "command-start" && previous) return items;
    const earlier = event.type === "command-complete" && !previous
      ? [...items].reverse().find(item => item.kind === "command" && item.turnId === event.turnId && item.itemId === event.itemId) as CodexWatchCommandItem | undefined
      : undefined;
    const prior = previous || earlier;
    let output = event.type === "command-output" ? (previous?.output || "") + event.text : event.output ?? prior?.output ?? "";
    let priorOutput = prior?.priorOutput;
    if (event.type === "command-complete" && event.output !== null && prior?.output) {
      if (prior.output.includes(event.output)) output = prior.output;
      else if (!event.output.includes(prior.output)) priorOutput = prior.output;
    }
    const value: CodexWatchCommandItem = { turnId: event.turnId, itemId: event.itemId,
      generation: prior?.complete ? prior.generation : generation, kind: "command",
      command: event.type === "command-output" ? previous?.command || "" : event.command,
      cwd: event.type === "command-output" ? previous?.cwd || "" : event.cwd,
      metadataTruncated: event.type === "command-output" ? !!previous?.metadataTruncated : event.metadataTruncated,
      status: event.type === "command-output" ? previous?.status || "inProgress" : event.status,
      output: output.slice(-commandOutputLimit),
      priorOutput,
      outputTruncated: event.type === "command-output" ? !!previous?.outputTruncated || event.truncated || output.length > commandOutputLimit
        : event.output === null || output === prior?.output ? !!prior?.outputTruncated || event.outputTruncated : event.outputTruncated || output.length > commandOutputLimit,
      outputUnavailable: event.type === "command-complete" && event.output === null,
      exitCode: event.type === "command-output" ? previous?.exitCode ?? null : event.exitCode,
      durationMs: event.type === "command-output" ? previous?.durationMs ?? null : event.durationMs,
      partial: event.type === "command-complete" ? event.output === null : previous?.partial ?? event.type === "command-output",
      complete: event.type === "command-complete", stale: false, observedAt: previous?.observedAt || observedAt };
    if (value.complete) return replaceCompleted(items, value);
    if (index < 0) return [...items, value].slice(-50);
    const next = items.slice(); next[index] = value; return next;
  }
  if (event.type !== "item-start" && event.type !== "delta" && event.type !== "item-complete") return items;
  if (event.type !== "item-complete" && items.some(item => item.turnId === event.turnId && item.itemId === event.itemId && item.complete)) return items;
  const index = items.findIndex(item => item.generation === generation && item.turnId === event.turnId && item.itemId === event.itemId);
  const found = index < 0 ? undefined : items[index];
  const previous = found && (found.kind === "message" || found.kind === "plan") ? found : undefined;
  if ((found && !previous) || (previous?.complete && event.type !== "item-complete")) return items;
  if (event.type === "item-complete") {
    const value: CodexWatchTextItem = { turnId: event.turnId, itemId: event.itemId, generation, kind: event.kind,
      text: event.text.slice(0, limit), partial: false, complete: true, stale: false,
      truncated: event.text.length > limit, observedAt: previous?.observedAt || observedAt, baseline: previous?.baseline ?? baseline };
    return replaceCompleted(items, value);
  }
  if (event.type === "item-start" && previous) return items;
  const text = event.type === "delta" ? (previous?.text || "") + event.text : "";
  const value: CodexWatchTextItem = { turnId: event.turnId, itemId: event.itemId, generation, kind: event.kind,
    text: text.slice(0, limit), partial: previous?.partial ?? event.type === "delta", complete: false, stale: false,
    truncated: !!previous?.truncated || text.length > limit, observedAt: previous?.observedAt || observedAt, baseline: previous?.baseline ?? baseline };
  if (index < 0) return [...items, value].slice(-50);
  const next = items.slice(); next[index] = value; return next;
}

type QueuedWatchEvent = { event: CodexWatchEvent; time: number; baseline?: string[] };

/** Combine only adjacent chunks of one item; lifecycle boundaries and order stay intact. */
export function mergeCodexWatchBatch(items: CodexWatchItem[], events: QueuedWatchEvent[], generation: number): CodexWatchItem[] {
  let result = items;
  for (let i = 0; i < events.length; i++) {
    const first = events[i]!, event = first.event;
    if ((event.type !== "delta" && event.type !== "command-output") || !first.time) {
      result = mergeCodexWatch(result, event, generation, first.time, first.baseline); continue;
    }
    const parts = [event.text];
    let size = event.text.length, truncated = event.type === "command-output" && event.truncated;
    let end = i + 1;
    for (; end < events.length; end++) {
      const next = events[end]!, value = next.event;
      if (value.type !== event.type || value.turnId !== event.turnId || value.itemId !== event.itemId
          || next.baseline !== first.baseline || (value.type === "delta" && event.type === "delta" && value.kind !== event.kind)) break;
      parts.push(value.text); size += value.text.length;
      if (value.type === "command-output") truncated ||= value.truncated;
    }
    if (end === i + 1) {
      result = mergeCodexWatch(result, event, generation, first.time, first.baseline); continue;
    }
    const kept: string[] = [];
    let remaining = event.type === "delta" ? limit + 1 : commandOutputLimit;
    if (event.type === "delta") {
      for (const part of parts) { if (!remaining) break; kept.push(part.slice(0, remaining)); remaining -= Math.min(part.length, remaining); }
    } else {
      for (let n = parts.length - 1; n >= 0 && remaining; n--) {
        const part = parts[n]!; kept.push(part.slice(-remaining)); remaining -= Math.min(part.length, remaining);
      }
      kept.reverse();
    }
    const combined: CodexWatchEvent = event.type === "command-output"
      ? { ...event, text: kept.join(""), truncated: truncated || size > commandOutputLimit } : { ...event, text: kept.join("") };
    result = mergeCodexWatch(result, combined, generation, first.time, first.baseline);
    i = end - 1;
  }
  return result;
}

export function markCodexWatchDisconnected(items: CodexWatchItem[], generation?: number) {
  return items.map(item => item.complete || (generation !== undefined && item.generation !== generation) ? item : { ...item, stale: true });
}

/** Keep distinct connection fragments separate; an authoritative completion supersedes them. */
export function mergeRetainedCodexWatch(existing: CodexWatchItem[], incoming: CodexWatchItem[]) {
  let result = existing;
  for (const item of incoming) {
    const same = (value: CodexWatchItem) => value.turnId === item.turnId && value.itemId === item.itemId;
    if (result.some(value => same(value) && value.complete)) continue;
    if (item.complete || item.recordOutput) {
      const first = result.findIndex(same);
      result = first < 0 ? [...result, item] : result.flatMap((value, index) => same(value) ? index === first ? [item] : [] : [value]);
    } else if (!result.some(value => same(value) && value.generation === item.generation)) result = [...result, item];
  }
  return result;
}

/** Bound page-memory retention; this never modifies the original session. */
export function boundRetainedCodexWatch(items: CodexWatchItem[]) {
  const limit = 1_500_000;
  let size = 0, omitted = false;
  const kept: CodexWatchItem[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const length = (item.recordOutput?.text.length || 0) + ("text" in item ? item.text.length + (item.baseline?.reduce((n, id) => n + id.length, 0) || 0)
      : item.kind === "command" ? item.command.length + item.cwd.length + item.output.length + (item.priorOutput?.length || 0)
      : item.kind === "tool" ? item.name.length + (item.arguments?.length || 0) + (item.output?.length || 0) + (item.error?.length || 0) + item.progress.length
      : item.files.reduce((n, file) => n + file.path.length + (file.movePath?.length || 0) + file.diff.length, 0));
    if (kept.length >= 50 || size + length > limit) { omitted = true; continue; }
    size += length; kept.push(item);
  }
  return { items: kept.reverse(), omitted };
}

export function indexCodexHistory(messages: LocalMessage[]) {
  const byNative = new Map<string, string[]>();
  const byText = new Map<string, { id: string; time: number }[]>();
  const identifiedText = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant" || !message.id) continue;
    if (message.codexItem) {
      const { turnId, itemId } = message.codexItem;
      if (typeof turnId === "string" && turnId && typeof itemId === "string" && itemId) {
        const key = JSON.stringify([turnId, itemId]);
        const values = byNative.get(key);
        if (values) values.push(message.text); else byNative.set(key, [message.text]);
        identifiedText.add(message.text.trim());
      }
      continue;
    }
    const time = Date.parse(message.timestamp || "");
    if (!Number.isFinite(time)) continue;
    const text = message.text.trim();
    const values = byText.get(text);
    if (values) values.push({ id: message.id, time }); else byText.set(text, [{ id: message.id, time }]);
  }
  return { byNative, byText, identifiedText };
}

/** Prefer verified native identity; older histories retain conservative text matching. */
export function visibleCodexWatch(items: CodexWatchItem[], history: ReturnType<typeof indexCodexHistory>) {
  const used = new Set<string>();
  return items.filter(item => {
    if (item.kind === "command" || item.kind === "files" || item.kind === "tool") return true;
    if (item.kind === "message" && item.text) {
      const saved = history.byNative.get(JSON.stringify([item.turnId, item.itemId]));
      if (saved?.some(text => item.complete && !item.truncated ? text === item.text
        : item.partial ? text.includes(item.text) : text.startsWith(item.text))) return false;
    }
    if (item.kind !== "message" || !item.text || !item.complete || item.truncated || !item.baseline) return !!item.text;
    if (history.identifiedText.has(item.text.trim())) return true;
    const matched = history.byText.get(item.text.trim())?.find(message => !used.has(message.id)
      && !item.baseline!.includes(message.id) && message.time >= item.observedAt - 5000);
    if (!matched) return true;
    used.add(matched.id); return false;
  });
}

