import { describe, expect, it } from "vitest";
import { boundRetainedCodexWatch, indexCodexHistory, markCodexWatchDisconnected, mergeCodexWatch, mergeCodexWatchBatch, mergeRetainedCodexWatch, parseCodexWatchEvent, visibleCodexWatch } from "./codex-watch-model";
import type { CodexWatchEvent } from "./local-session-client";

describe("original Codex live fragments", () => {
  it("recovers only retained stale tool results without replacing newer live events", () => {
    const starts: CodexWatchEvent[] = [
      { type: "tool-start", turnId: "t", itemId: "tool", toolKind: "mcp", name: "docs.search", arguments: "{}",
        output: null, error: null, durationMs: null, status: "inProgress", truncated: false, nonTextOmitted: false },
      { type: "command-start", turnId: "t", itemId: "cmd", command: "test", cwd: "/tmp", metadataTruncated: false,
        status: "inProgress", output: null, outputTruncated: false, exitCode: null, durationMs: null },
      { type: "files-start", turnId: "t", itemId: "file", status: "inProgress", files: [], filesTruncated: false },
    ];
    for (const start of starts) {
      const recovery = parseCodexWatchEvent({ ...start, type: start.type.replace("start", "complete"), status: "failed", recovered: true })!;
      expect(recovery).toBeDefined();
      expect(parseCodexWatchEvent({ ...start, recovered: true })).toBeUndefined();
      expect(parseCodexWatchEvent({ ...recovery, status: "inProgress" })).toBeUndefined();
      const stale = markCodexWatchDisconnected(mergeCodexWatch([], start, 1, 10), 1);
      if (start.type === "tool-start" || start.type === "command-start") {
        const output: CodexWatchEvent = { type: "output-recovered", turnId: "t", itemId: start.itemId,
          kind: start.type === "tool-start" ? "tool" : "command", text: "native output without outcome", truncated: false };
        expect(parseCodexWatchEvent(output)).toEqual(output);
        const partial = mergeCodexWatch(stale, output, 2, 20);
        expect(partial[0]).toMatchObject({ complete: false, stale: true, status: "inProgress",
          recordOutput: { text: output.text, truncated: false } });
        expect(mergeCodexWatch([], output, 2, 20)).toEqual([]);
        expect(mergeCodexWatch(partial, recovery, 3, 30)[0]).toMatchObject({ complete: true, recovered: true });
        expect(boundRetainedCodexWatch(partial).items).toHaveLength(1);
        expect(mergeRetainedCodexWatch(stale, partial)).toHaveLength(1);
        expect(mergeRetainedCodexWatch(stale, partial)[0]).toMatchObject({ recordOutput: { text: output.text } });
      }
      const items = mergeCodexWatch(stale, recovery, 2, 20);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ complete: true, stale: false, status: "failed", recovered: true, observedAt: 10 });
      expect(mergeCodexWatch([], recovery, 2, 20)).toEqual([]);
      expect(mergeCodexWatch(items, recovery, 2, 30)).toBe(items);
      const live = mergeCodexWatch(stale, start, 2, 15);
      expect(mergeCodexWatch(live, recovery, 2, 20)).toBe(live);
      const complete = { ...recovery, recovered: undefined } as CodexWatchEvent;
      const final = mergeCodexWatch(stale, complete, 2, 18);
      expect(mergeCodexWatch(final, recovery, 2, 20)).toBe(final);
    }
  });
  it("keeps tool progress through metadata arrival and replaces disconnected fragments with the final result", () => {
    const progress: CodexWatchEvent = { type: "tool-progress", turnId: "t", itemId: "tool", text: "first", truncated: false };
    const start: CodexWatchEvent = { type: "tool-start", turnId: "t", itemId: "tool", toolKind: "mcp", name: "docs.search",
      arguments: "{}", output: null, error: null, durationMs: null, status: "inProgress", truncated: false, nonTextOmitted: false };
    expect(parseCodexWatchEvent(start)).toEqual(start);
    expect(parseCodexWatchEvent({ ...start, output: "x".repeat(16001) })).toBeUndefined();
    let items = mergeCodexWatch([], progress, 1, 1);
    expect(items[0]).toMatchObject({ partial: true, progress: "first" });
    items = mergeCodexWatch(items, start, 1, 2);
    expect(items[0]).toMatchObject({ partial: false, name: "docs.search", progress: "first" });
    items = mergeCodexWatch(markCodexWatchDisconnected(items, 1), { ...progress, text: "second" }, 2, 3);
    expect(items).toHaveLength(2);
    items = mergeCodexWatch(items, { ...start, type: "tool-complete", output: "final", status: "completed" }, 2, 4);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ complete: true, stale: false, output: "final", progress: "second" });
    expect(mergeCodexWatch(items, progress, 2, 5)).toBe(items);
    expect(visibleCodexWatch(items, indexCodexHistory([]))).toHaveLength(1);
    expect(boundRetainedCodexWatch(items).items).toEqual(items);
    expect(mergeCodexWatch(mergeCodexWatch([], start, 1, 1), { type: "turn-complete", turnId: "t", status: "completed" }, 1, 3)[0])
      .toMatchObject({ complete: false, stale: true, status: "inProgress" });
  });
  it("projects usage counters without untrusted price or model fields", () => {
    const event = { type: "usage-update", turnId: "turn", usage: { inputTokens: 1000, outputTokens: 0, contextTokens: 500, contextWindow: 1000 } };
    expect(parseCodexWatchEvent(event)).toEqual(event);
    expect(parseCodexWatchEvent({ ...event, usage: { ...event.usage, costUsd: 50, source: "other" } })).toEqual(event);
    expect(parseCodexWatchEvent({ ...event, usage: { outputTokens: -1 } })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...event, usage: { inputTokens: Number.MAX_SAFE_INTEGER + 1 } })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...event, usage: { contextWindow: 0 } })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...event, usage: {} })).toEqual({ ...event, usage: {} });
  });
  it("allows file acceptance only with a complete proposal", () => {
    const request = { type: "approval-request", approvalKind: "file", requestKey: "a".repeat(64), reviewToken: "b".repeat(64),
      turnId: "t", itemId: "f", command: "", cwd: "", reason: "", canAccept: false, incomplete: true,
      rejectDecision: "decline", delivery: null };
    expect(parseCodexWatchEvent(request)).toEqual(request);
    expect(parseCodexWatchEvent({ ...request, rejectDecision: "cancel" })).toBeDefined();
    expect(parseCodexWatchEvent({ ...request, rejectDecision: null })).toBeDefined();
    expect(parseCodexWatchEvent({ ...request, canAccept: true })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...request, rejectDecision: "acceptForSession" })).toBeUndefined();
    const files = [{ path: "/tmp/a", kind: "add", movePath: null, diff: "sample", truncated: false }];
    expect(parseCodexWatchEvent({ ...request, files, incomplete: false, canAccept: true })).toBeDefined();
    expect(parseCodexWatchEvent({ ...request, files: [], incomplete: false, canAccept: true })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...request, files, incomplete: true, canAccept: true })).toBeUndefined();
    expect(parseCodexWatchEvent({ ...request, files: [{ ...files[0], truncated: true }], incomplete: false, canAccept: true })).toBeUndefined();
  });

  it("merges bursts without changing item order, lifecycle, timestamps or baselines", () => {
    const baseline = ["saved"], later = ["later"];
    const events: { event: CodexWatchEvent; time: number; baseline?: string[] }[] = [
      { event: { type: "item-start", turnId: "t", itemId: "a", kind: "message" }, time: 1, baseline },
      { event: { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "one" }, time: 2, baseline },
      { event: { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "two" }, time: 3, baseline },
      { event: { type: "delta", turnId: "t", itemId: "b", kind: "plan", text: "plan" }, time: 4, baseline },
      { event: { type: "command-output", turnId: "t", itemId: "cmd", text: "first", truncated: false }, time: 5 },
      { event: { type: "command-output", turnId: "t", itemId: "cmd", text: " second", truncated: true }, time: 6 },
      { event: { type: "item-complete", turnId: "t", itemId: "a", kind: "message", text: "complete" }, time: 7, baseline },
      { event: { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "late" }, time: 8, baseline },
      { event: { type: "delta", turnId: "other", itemId: "a", kind: "message", text: "other" }, time: 0 },
      { event: { type: "delta", turnId: "other", itemId: "a", kind: "message", text: " turn" }, time: 10, baseline: later },
      { event: { type: "turn-complete", turnId: "t", status: "completed" }, time: 11 },
    ];
    const individual = events.reduce((items, value) => mergeCodexWatch(items, value.event, 7, value.time, value.baseline), [] as ReturnType<typeof mergeCodexWatch>);
    expect(mergeCodexWatchBatch([], events, 7)).toEqual(individual);
  });

  it("preserves text prefix and command tail truncation for large bursts", () => {
    const initial = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "x".repeat(999_990) }, 1, 1);
    const events: { event: CodexWatchEvent; time: number }[] = [
      { event: { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "first123456" }, time: 2 },
      { event: { type: "delta", turnId: "t", itemId: "a", kind: "message", text: "z".repeat(1_100_000) }, time: 3 },
      { event: { type: "command-output", turnId: "t", itemId: "cmd", text: "a".repeat(17_000), truncated: false }, time: 4 },
      { event: { type: "command-output", turnId: "t", itemId: "cmd", text: "tail", truncated: false }, time: 5 },
    ];
    const individual = events.reduce((items, value) => mergeCodexWatch(items, value.event, 1, value.time), initial);
    const combined = mergeCodexWatchBatch(initial, events, 1);
    expect(combined).toEqual(individual);
    expect(combined[0]).toMatchObject({ truncated: true, text: "x".repeat(999_990) + "first12345" });
    expect(combined[1]).toMatchObject({ outputTruncated: true, output: "a".repeat(15_996) + "tail" });
  });

  it("bounds retained text and marks only the disconnected generation stale", () => {
    let items = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "first", kind: "message", text: "a".repeat(800_000) }, 1, 1);
    items = mergeCodexWatch(items, { type: "delta", turnId: "t", itemId: "second", kind: "message", text: "b".repeat(800_000) }, 2, 2);
    items = markCodexWatchDisconnected(items, 1);
    expect(items.map(item => item.stale)).toEqual([true, false]);
    const retained = boundRetainedCodexWatch(items);
    expect(retained.omitted).toBe(true);
    expect(retained.items.map(item => item.itemId)).toEqual(["second"]);
    const many = Array.from({ length: 51 }, (_, index) => mergeCodexWatch([], {
      type: "delta", turnId: "t", itemId: String(index), kind: "message", text: "x" }, index + 1, index)[0]!);
    const counted = boundRetainedCodexWatch(many);
    expect(counted.omitted).toBe(true);
    expect(counted.items).toHaveLength(50);
    expect(counted.items[0]!.itemId).toBe("1");
  });

  it("never lets an older retained fragment replace a completed item", () => {
    const fragment = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "i", kind: "message", text: "old" }, 1, 1);
    const complete = mergeCodexWatch([], { type: "item-complete", turnId: "t", itemId: "i", kind: "message", text: "done" }, 2, 2);
    expect(mergeRetainedCodexWatch(complete, fragment)).toEqual(complete);
    expect(mergeRetainedCodexWatch(fragment, complete)).toEqual(complete);
  });

  it("reconciles a persisted native identity even if history arrives first or was initially unavailable", () => {
    let items = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "i", kind: "message", text: "后半段" }, 1, 10000);
    const history = indexCodexHistory([{ id: "line:10", role: "assistant", text: "前半段后半段", codexItem: { turnId: "t", itemId: "i" } }]);
    expect(visibleCodexWatch(items, history)).toHaveLength(0);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "i", kind: "message", text: "前半段后半段" }, 1, 11000);
    expect(visibleCodexWatch(items, history)).toHaveLength(0);
  });

  it("never treats a different native identity or changed text as the same answer", () => {
    const items = mergeCodexWatch([], { type: "item-complete", turnId: "t", itemId: "i", kind: "message", text: "same" }, 1, 10000, []);
    const history = (turnId: string, itemId: string, text = "same") => indexCodexHistory([
      { id: "new", role: "assistant", text, timestamp: new Date(10001).toISOString(), codexItem: { turnId, itemId } },
    ]);
    expect(visibleCodexWatch(items, history("other", "i"))).toHaveLength(1);
    expect(visibleCodexWatch(items, history("t", "other"))).toHaveLength(1);
    expect(visibleCodexWatch(items, history("t", "i", "different"))).toHaveLength(1);
    const mixed = indexCodexHistory([
      { id: "native", role: "assistant", text: "same", codexItem: { turnId: "other", itemId: "other" } },
      { id: "legacy", role: "assistant", text: "same", timestamp: new Date(10001).toISOString() },
    ]);
    expect(visibleCodexWatch(items, mixed)).toHaveLength(1);
  });

  it("reconciles disconnected fragments from the same saved message without hiding other replies", () => {
    let items = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "i", kind: "message", text: "first" }, 1, 10000);
    items = markCodexWatchDisconnected(items);
    items = mergeCodexWatch(items, { type: "delta", turnId: "t", itemId: "i", kind: "message", text: "later" }, 2, 11000);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "other", kind: "message", text: "first and later" }, 2, 12000, []);
    const history = indexCodexHistory([{ id: "persisted", role: "assistant", text: "first and later", codexItem: { turnId: "t", itemId: "i" } }]);
    expect(visibleCodexWatch(items, history).map(item => item.itemId)).toEqual(["other"]);
  });

  it("marks a mid-answer attachment partial and replaces it with the final snapshot", () => {
    let items = mergeCodexWatch([], { type: "delta", turnId: "t", itemId: "i", kind: "message", text: "后半段" }, 1, 10000, ["old"]);
    expect(items[0]).toMatchObject({ text: "后半段", partial: true, complete: false });
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "i", kind: "message", text: "前半段后半段" }, 1, 11000);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: "前半段后半段", partial: false, complete: true });
    expect(visibleCodexWatch(items, indexCodexHistory([{ id: "old", role: "assistant", text: "前半段后半段", timestamp: new Date(12000).toISOString() }]))).toHaveLength(1);
    expect(visibleCodexWatch(items, indexCodexHistory([{ id: "new", role: "assistant", text: "前半段后半段", timestamp: new Date(12000).toISOString() }]))).toHaveLength(0);
  });

  it("does not hide two identical live replies for one saved message", () => {
    const first = mergeCodexWatch([], { type: "item-complete", turnId: "t", itemId: "one", kind: "message", text: "same" }, 1, 10000, []);
    const items = mergeCodexWatch(first, { type: "item-complete", turnId: "t", itemId: "two", kind: "message", text: "same" }, 1, 10001, []);
    const history = indexCodexHistory([{ id: "new", role: "assistant", text: "same", timestamp: new Date(12000).toISOString() }]);
    expect(visibleCodexWatch(items, history).map(item => item.itemId)).toEqual(["two"]);
  });

  it("does not confuse a live plan with an identically worded saved answer", () => {
    const items = mergeCodexWatch([], { type: "item-complete", turnId: "t", itemId: "plan", kind: "plan", text: "same" }, 1, 10000, []);
    const history = indexCodexHistory([{ id: "new", role: "assistant", text: "same", timestamp: new Date(12000).toISOString() }]);
    expect(visibleCodexWatch(items, history)).toHaveLength(1);
  });

  it("does not join text across disconnections and replaces both fragments on completion", () => {
    let items = mergeCodexWatch([], { type: "item-start", turnId: "t", itemId: "i", kind: "plan" }, 1, 10000);
    items = mergeCodexWatch(items, { type: "delta", turnId: "t", itemId: "i", kind: "plan", text: "first" }, 1, 10001);
    items = markCodexWatchDisconnected(items);
    items = mergeCodexWatch(items, { type: "delta", turnId: "t", itemId: "i", kind: "plan", text: "later" }, 2, 11000);
    expect(items.map(item => item.kind === "message" || item.kind === "plan" ? item.text : null)).toEqual(["first", "later"]);
    expect(items.map(item => [item.stale, item.partial])).toEqual([[true, false], [false, true]]);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "i", kind: "plan", text: "complete" }, 2, 12000);
    expect(items.map(item => item.kind === "message" || item.kind === "plan" ? item.text : null)).toEqual(["complete"]);
  });

  it("ignores malformed or unknown events", () => {
    expect(parseCodexWatchEvent({ type: "delta", turnId: "t", itemId: "i", kind: "reasoning", text: "hidden" })).toBeUndefined();
    expect(parseCodexWatchEvent({ type: "delta", turnId: "t", itemId: "i", kind: "message", text: 1 })).toBeUndefined();
    expect(parseCodexWatchEvent({ type: "item-start", turnId: "t", itemId: "i", kind: "message" })).toBeTruthy();
  });

  it("keeps command and reply order while reconciling output with its final snapshot", () => {
    const start = { type: "command-start" as const, turnId: "t", itemId: "cmd", command: "printf ok", cwd: "/tmp",
      status: "inProgress" as const, metadataTruncated: false, output: null, outputTruncated: false, exitCode: null, durationMs: null };
    let items = mergeCodexWatch([], start, 1, 1);
    items = mergeCodexWatch(items, { type: "command-output", turnId: "t", itemId: "cmd", text: "frag", truncated: false }, 1, 2);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "reply", kind: "message", text: "done" }, 1, 3);
    items = mergeCodexWatch(items, { ...start, type: "command-complete", status: "completed", output: "fragment", exitCode: 0, durationMs: 20 }, 1, 4);
    expect(items.map(item => item.itemId)).toEqual(["cmd", "reply"]);
    expect(items[0]).toMatchObject({ kind: "command", output: "fragment", partial: false, complete: true, exitCode: 0 });
    items = mergeCodexWatch(items, { type: "command-output", turnId: "t", itemId: "cmd", text: "late", truncated: false }, 1, 5);
    expect(items[0]).toMatchObject({ output: "fragment", complete: true });
  });

  it("marks mid-command fragments and disconnects, then replaces them on final output", () => {
    let items = mergeCodexWatch([], { type: "command-output", turnId: "t", itemId: "cmd", text: "tail", truncated: false }, 1, 1);
    expect(items[0]).toMatchObject({ partial: true, output: "tail" });
    items = markCodexWatchDisconnected(items);
    items = mergeCodexWatch(items, { type: "command-output", turnId: "t", itemId: "cmd", text: "new", truncated: false }, 2, 2);
    expect(items).toHaveLength(2);
    items = mergeCodexWatch(items, { type: "command-complete", turnId: "t", itemId: "cmd", command: "echo x", cwd: "/tmp",
      status: "failed", metadataTruncated: false, output: "x", outputTruncated: false, exitCode: 1, durationMs: 8 }, 2, 3);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ output: "x", priorOutput: "new", status: "failed", complete: true, partial: false });
  });

  it("bounds command output and does not call missing final snapshots complete output", () => {
    let items = mergeCodexWatch([], { type: "command-output", turnId: "t", itemId: "cmd", text: "a".repeat(16001), truncated: false }, 1, 1);
    expect(items[0]).toMatchObject({ outputTruncated: true, output: "a".repeat(16000) });
    items = mergeCodexWatch(items, { type: "command-complete", turnId: "t", itemId: "cmd", command: "x", cwd: "/tmp",
      status: "completed", metadataTruncated: false, output: null, outputTruncated: false, exitCode: 0, durationMs: 1 }, 1, 2);
    expect(items[0]).toMatchObject({ partial: true, outputUnavailable: true, outputTruncated: true });
    expect(visibleCodexWatch(items, indexCodexHistory([]))).toHaveLength(1);
  });

  it("does not revive a completed command or reply when a reconnect replays its start or delta", () => {
    const command = { type: "command-complete" as const, turnId: "t", itemId: "cmd", command: "x", cwd: "/tmp",
      status: "completed" as const, metadataTruncated: false, output: "done", outputTruncated: false, exitCode: 0, durationMs: 1 };
    let items = mergeCodexWatch([], command, 1, 1);
    items = mergeCodexWatch(items, { ...command, type: "command-start", status: "inProgress" }, 2, 2);
    items = mergeCodexWatch(items, { type: "command-output", turnId: "t", itemId: "cmd", text: "old", truncated: false }, 2, 3);
    items = mergeCodexWatch(items, command, 2, 3);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "reply", kind: "message", text: "done" }, 1, 4);
    items = mergeCodexWatch(items, { type: "delta", turnId: "t", itemId: "reply", kind: "message", text: "old" }, 2, 5);
    expect(items.map(item => item.itemId)).toEqual(["cmd", "reply"]);
    expect(items[0]).toMatchObject({ complete: true, output: "done", generation: 1 });
  });

  it("keeps the latest disconnected fragment when the final command has no snapshot", () => {
    let items = mergeCodexWatch([], { type: "command-output", turnId: "t", itemId: "cmd", text: "retained", truncated: false }, 1, 1);
    items = markCodexWatchDisconnected(items);
    items = mergeCodexWatch(items, { type: "command-complete", turnId: "t", itemId: "cmd", command: "x", cwd: "/tmp",
      status: "completed", metadataTruncated: false, output: null, outputTruncated: false, exitCode: 0, durationMs: 1 }, 2, 2);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ output: "retained", outputUnavailable: true, partial: true });
  });

  it("preserves file snapshot order and does not revive completed changes on reconnect", () => {
    const files = [{ path: "x.txt", kind: "update" as const, movePath: null, diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false }];
    const start = { type: "files-start" as const, turnId: "t", itemId: "f", status: "inProgress" as const, files, filesTruncated: false };
    let items = mergeCodexWatch([], start, 1, 1);
    items = mergeCodexWatch(items, { type: "files-update", turnId: "t", itemId: "f", status: null,
      files: [...files, { path: "new.txt", kind: "add", movePath: null, diff: "new", truncated: false }], filesTruncated: false }, 1, 2);
    items = mergeCodexWatch(items, { type: "item-complete", turnId: "t", itemId: "reply", kind: "message", text: "done" }, 1, 3);
    items = mergeCodexWatch(items, { ...start, type: "files-complete", status: "completed" }, 1, 4);
    items = mergeCodexWatch(items, start, 2, 5);
    expect(items.map(item => item.itemId)).toEqual(["f", "reply"]);
    expect(items[0]).toMatchObject({ kind: "files", status: "completed", files, complete: true });
    expect(visibleCodexWatch(items, indexCodexHistory([]))).toHaveLength(2);
  });

  it("marks a mid-patch update incomplete until the final event arrives", () => {
    let items = mergeCodexWatch([], { type: "files-update", turnId: "t", itemId: "f", status: null, files: [], filesTruncated: true }, 1, 1);
    expect(items[0]).toMatchObject({ kind: "files", partial: true, filesTruncated: true });
    items = markCodexWatchDisconnected(items);
    expect(items[0]).toMatchObject({ stale: true });
    expect(parseCodexWatchEvent({ type: "files-update", turnId: "t", itemId: "f", status: null,
      files: [{ path: "x", kind: "unknown", movePath: null, diff: "", truncated: false }], filesTruncated: false })).toBeUndefined();
  });
});

