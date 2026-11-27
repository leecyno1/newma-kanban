import { describe, expect, it, vi } from "vitest";
import { mergeConversationGap, mergeConversationHistory } from "./conversation-history";
import type { LocalMessages } from "./local-session-client";

const page = (ids: number[], nextCursor: string | null = "older"): LocalMessages => ({
  session: { id: "synthetic" } as LocalMessages["session"], sourceId: "source", historyNote: "visible", nextCursor,
  messages: ids.map(id => ({ id: String(id), order: [id, 0], role: "assistant", text: "same", timestamp: "same" })),
});
describe("conversation history pages", () => {
  it.each(["complete", "tail", "gap"] as const)("updates tool-reader availability on a %s refresh without rebuilding messages", mode => {
    const previous = page([1, 2], mode === "complete" ? null : "older");
    const latest = page(mode === "gap" ? [4, 5] : [1, 2], mode === "complete" ? null : "head");
    const current = mode === "gap" ? mergeConversationHistory(previous, latest) : previous;
    const enabled = mergeConversationHistory(current, { ...latest, toolHistory: true });
    expect(enabled.toolHistory).toBe(true);
    expect(enabled.messages).toBe(current.messages);
    const disabled = mergeConversationHistory(enabled, { ...latest, toolHistory: false });
    expect(disabled.toolHistory).toBe(false);
    expect(disabled.messages).toBe(current.messages);
    const omitted = mergeConversationHistory(enabled, latest);
    expect(omitted.toolHistory).toBeUndefined();
    expect(omitted.messages).toBe(current.messages);
    expect(mergeConversationHistory(enabled, { ...latest, toolHistory: true })).toBe(enabled);
  });
  it.each(["truncated", "textDetailAvailable"] as const)("updates %s even when the visible body is unchanged", field => {
    const previous = page([1, 2], null);
    for (const nextCursor of [null, "head"]) {
      const latest = page([1, 2], nextCursor);
      latest.messages[1]![field] = true;
      const updated = mergeConversationHistory(previous, latest);
      expect(updated.messages[1]![field]).toBe(true);
      expect(updated.messages[1]).not.toBe(previous.messages[1]);
      expect(updated.messages[0]).toBe(previous.messages[0]);
      const restored = mergeConversationHistory(updated, page([1, 2], nextCursor));
      expect(restored.messages[1]![field]).toBeUndefined();
      expect(restored.messages[0]).toBe(previous.messages[0]);
    }
  });
  it("does not let an older page revoke the current tool-reader availability", () => {
    const current = { ...page([2, 3]), toolHistory: true };
    expect(mergeConversationHistory(current, { ...page([1, 2], null), toolHistory: false }, true).toolHistory).toBe(true);
  });
  it("propagates native identity added after the message text was already loaded", () => {
    const previous = page([1], null);
    const latest = page([1], null);
    latest.messages[0]!.codexItem = { turnId: "turn", itemId: "item" };
    const updated = mergeConversationHistory(previous, latest);
    expect(updated.messages[0]!.codexItem).toEqual({ turnId: "turn", itemId: "item" });
    expect(updated.messages[0]).not.toBe(previous.messages[0]);
    const same = page([1], null);
    same.messages[0]!.codexItem = { turnId: "turn", itemId: "item" };
    expect(mergeConversationHistory(updated, same)).toBe(updated);
  });
  it("does not recompare old message contents when only a bounded live tail is refreshed", () => {
    const previous = page(Array.from({ length: 2000 }, (_, i) => i + 1), null);
    let oldContentReads = 0;
    for (const message of previous.messages.slice(0, 1950)) {
      const role = message.role;
      Object.defineProperty(message, "role", { get: () => { oldContentReads++; return role; } });
    }
    const latest = page(Array.from({ length: 50 }, (_, i) => i + 1951));
    const unchanged = mergeConversationHistory(previous, latest);
    expect(unchanged).toBe(previous);
    expect(oldContentReads).toBe(0);
    latest.messages[49]!.text = "updated";
    const updated = mergeConversationHistory(previous, latest);
    expect(updated.messages[0]).toBe(previous.messages[0]);
    expect(updated.messages[1999]!.text).toBe("updated");
    expect(oldContentReads).toBe(0);
  });
  it("reuses unchanged messages during a long conversation update without hiding edits or deletions", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => i + 1);
    const previous = page(ids, null);
    const streamed = page(ids, null);
    streamed.messages[999]!.text = "streaming";
    const update = mergeConversationHistory(previous, streamed);
    expect(update.messages.filter((message, i) => message === previous.messages[i])).toHaveLength(999);
    const next = page(ids.slice(1).concat(1001), null);
    next.messages[998]!.text = "updated tail";
    const result = mergeConversationHistory(previous, next);
    expect(result.messages).toHaveLength(1000);
    expect(result.messages[0]).toBe(previous.messages[1]);
    expect(result.messages[500]).toBe(previous.messages[501]);
    expect(result.messages[998]).not.toBe(previous.messages[999]);
    expect(result.messages[998]!.text).toBe("updated tail");
    expect(result.messages[999]!.id).toBe("1001");
    expect(result.messages.some(message => message.id === "1")).toBe(false);
  });
  it("keeps tool changes visible even when message text stays the same", () => {
    const previous = page([1], null);
    previous.messages[0]!.tools = [{ id: "tool-1", name: "bash", status: "running" }];
    const same = page([1], null);
    same.messages[0]!.tools = [{ id: "tool-1", name: "bash", status: "running" }];
    expect(mergeConversationHistory(previous, same)).toBe(previous);

    const completed = page([1], null);
    completed.messages[0]!.tools = [{ id: "tool-1", name: "bash", status: "completed", path: "result.txt" }];
    const updated = mergeConversationHistory(previous, completed);
    expect(updated.messages[0]!.tools).toEqual(completed.messages[0]!.tools);

    const truncated = page([1], null);
    truncated.messages[0]!.tools = completed.messages[0]!.tools;
    truncated.messages[0]!.toolsTruncated = true;
    expect(mergeConversationHistory(updated, truncated).messages[0]!.toolsTruncated).toBe(true);
    expect(mergeConversationHistory(updated, page([1], null)).messages[0]!.tools).toBeUndefined();
    expect(mergeConversationHistory(updated, previous, true).messages[0]!.tools).toEqual(completed.messages[0]!.tools);
  });
  it("compares long session snapshots without serializing them and still observes changes", () => {
    const previous = page([1, 2], null);
    previous.session = { ...previous.session, status: "running", lastReply: {
      id: "r", sessionId: "synthetic", status: "running", answer: "字".repeat(120000), error: "",
    } };
    const equal = { ...page([1, 2], null), session: { ...previous.session, lastReply: { ...previous.session.lastReply! } } };
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      expect(mergeConversationHistory(previous, equal)).toBe(previous);
      expect(stringify).not.toHaveBeenCalled();
      const changed = { ...equal, session: { ...equal.session, lastReply: { ...equal.session.lastReply!, status: "completed" as const } } };
      const merged = mergeConversationHistory(previous, changed);
      expect(merged.messages).toBe(previous.messages);
      expect(merged.session.lastReply?.status).toBe("completed");
    } finally { stringify.mockRestore(); }
  });
  it("updates session state without replacing unchanged messages", () => {
    const previous = page([1, 2], null);
    const next = { ...page([1, 2], null), session: { ...previous.session, stateObservedAt: 2, replySupported: false } };
    const merged = mergeConversationHistory(previous, next);
    expect(merged.session).toBe(next.session);
    expect(merged.messages).toBe(previous.messages);
    expect(mergeConversationHistory(merged, next)).toBe(merged);
    expect(mergeConversationHistory(merged, previous, true).session).toBe(next.session);
  });
  it("refreshes changed source positions even when visible messages are unchanged", () => {
    const previous = page([1, 2], null);
    const moved = page([1, 2], null);
    moved.messages[0]!.order = [3, 0];
    moved.messages[1]!.order = [4, 0];
    const refreshed = mergeConversationHistory(previous, moved);
    expect(refreshed.messages.map(message => message.order)).toEqual([[3, 0], [4, 0]]);
    const tail = page([2]);
    tail.messages[0]!.order = [4, 0];
    expect(mergeConversationHistory(refreshed, tail).messages.map(message => message.id)).toEqual(["1", "2"]);
  });
  it("does not duplicate an overlapping message whose source position moved", () => {
    const previous = page([1, 2]);
    const tail = page([2, 3]);
    tail.messages[0]!.order = [4, 0];
    tail.messages[1]!.order = [5, 0];
    const merged = mergeConversationHistory(previous, tail);
    expect(merged.messages.map(message => message.id)).toEqual(["1", "2", "3"]);
    expect(merged.messages[1]!.order).toEqual([4, 0]);
  });
  it("prepends by stable identity, then retains older pages during live tail updates", () => {
    const older = mergeConversationHistory(page([3, 4, 5]), page([1, 2, 3], null), true);
    expect(older.messages.map(m => m.id)).toEqual(["1", "2", "3", "4", "5"]);
    const latest = page([4, 5, 6]); latest.messages[0]!.text = "updated";
    const merged = mergeConversationHistory(older, latest);
    expect(merged.nextCursor).toBeNull();
    expect(merged.messages.map(m => m.id)).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(merged.messages[3]!.text).toBe("updated");
    expect(mergeConversationHistory(merged, latest)).toBe(merged);
  });
  it("does not overwrite streamed text with a late older page", () => {
    const current = page([3, 4]); current.messages[0]!.text = "latest version";
    const merged = mergeConversationHistory(current, page([1, 2, 3], null), true);
    expect(merged.messages[2]!.text).toBe("latest version");
  });
  it("retains both windows and bridges an unoverlapping live tail without claiming continuity", () => {
    const previous = page([1, 2, 3], "older-cursor");
    const pending = mergeConversationHistory(previous, page([20, 21], "gap-cursor"));
    expect(pending.messages.map(message => message.id)).toEqual(["1", "2", "3", "20", "21"]);
    expect(pending.historyGap?.cursor).toBe("gap-cursor");
    expect(pending.historyGap?.olderCursor).toBe("older-cursor");
    expect(pending.resetNote).toContain("可能不完整");
    const scanned = mergeConversationGap(pending, page([10, 11], "gap-next"));
    expect(scanned.historyGap?.cursor).toBe("gap-next");
    const bridged = mergeConversationGap(scanned, page([2, 3, 10], "ignored"));
    expect(bridged.messages.map(message => message.id)).toEqual(["1", "2", "3", "10", "11", "20", "21"]);
    expect(bridged.historyGap).toBeUndefined();
    expect(bridged.nextCursor).toBe("older-cursor");
  });
  it("resets a changed source instead of mixing histories", () => {
    const changed = { ...page([1]), sourceId: "changed" };
    expect(mergeConversationHistory(page([1, 2]), changed).resetNote).toContain("原记录已变更");
    const current = page([1, 2]); expect(mergeConversationHistory(current, changed, true)).toBe(current);
  });
  it("accepts empty scanned older pages and complete source removals", () => {
    const previous = page([3, 4]);
    expect(mergeConversationHistory(previous, page([], "further"), true).nextCursor).toBe("further");
    expect(mergeConversationHistory(previous, page([4], null)).messages.map(m => m.id)).toEqual(["4"]);
  });
  it("keeps loaded messages when the newest bounded page contains only tool records", () => {
    const previous = page([1, 2, 3], "oldest");
    const empty = page([], "gap-1");
    const pending = mergeConversationHistory(previous, empty);
    expect(pending.messages).toEqual(previous.messages);
    expect(pending.historyGap?.cursor).toBe("gap-1");
    expect(pending.resetNote).toContain("可能不完整");
    const scanned = mergeConversationGap(pending, page([4, 5], "gap-2"));
    expect(scanned.messages.map(message => message.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(scanned.historyGap?.cursor).toBe("gap-2");
    const bridged = mergeConversationGap(scanned, page([2, 3, 4], "ignored"));
    expect(bridged.messages.map(message => message.id)).toEqual(["1", "2", "3", "4", "5"]);
    expect(bridged.historyGap).toBeUndefined();
    expect(bridged.nextCursor).toBe("oldest");
  });
  it("keeps an explicit warning when a gap reaches the beginning without overlapping retained messages", () => {
    const pending = mergeConversationHistory(page([1, 2], null), page([], "gap"));
    const bridged = mergeConversationGap(pending, page([9], null));
    expect(bridged.messages.map(message => message.id)).toEqual(["1", "2", "9"]);
    expect(bridged.historyGap).toBeUndefined();
    expect(bridged.resetNote).toContain("无法确认");
  });
  it("does not roll back a newer message when a gap page arrives late", () => {
    const previous = page([1, 2], null);
    previous.messages[1]!.text = "newest";
    const pending = mergeConversationHistory(previous, page([], "gap"));
    const older = page([2, 3], null);
    older.messages[0]!.text = "old";
    expect(mergeConversationGap(pending, older).messages.find(message => message.id === "2")?.text).toBe("newest");
  });
  it("does not restart a gap scan for an identical latest window but does for a changed window", () => {
    const pending = mergeConversationHistory(page([1, 2], null), page([], "head"));
    const scanned = mergeConversationGap(pending, page([3], "scan-next"));
    expect(mergeConversationHistory(scanned, page([], "head")).historyGap?.cursor).toBe("scan-next");
    expect(mergeConversationHistory(scanned, page([], "new-head")).historyGap?.cursor).toBe("new-head");
  });
  it("reuses an unchanged gapped window while still updating session state and scan position", () => {
    const pending = mergeConversationHistory(page([1, 2], "oldest"), page([20, 21], "head"));
    const scanned = mergeConversationGap(pending, page([10, 11], "scan-next"));
    expect(mergeConversationHistory(scanned, page([20, 21], "head"))).toBe(scanned);
    const state = { ...page([20, 21], "head"), session: { ...scanned.session, stateObservedAt: 20, replySupported: false } };
    const updated = mergeConversationHistory(scanned, state);
    expect(updated.messages).toBe(scanned.messages);
    expect(updated.historyGap).toBe(scanned.historyGap);
    expect(updated.session.replySupported).toBe(false);
    expect(mergeConversationHistory(updated, page([20, 21], "new-head")).historyGap?.cursor).toBe("new-head");
  });
  it("only replaces changed gapped messages and preserves tool updates and the retained prefix", () => {
    const ids = Array.from({ length: 100 }, (_, i) => i + 200);
    const pending = mergeConversationHistory(page([1, 2]), page(ids, "head"));
    const latest = page(ids, "head");
    latest.messages[99]!.tools = [{ id: "tool", name: "read", status: "completed" }];
    const updated = mergeConversationHistory(pending, latest);
    expect(updated.messages.filter((message, i) => message === pending.messages[i])).toHaveLength(101);
    expect(updated.messages[101]!.tools).toEqual(latest.messages[99]!.tools);
    expect(updated.historyGap).toBe(pending.historyGap);
    expect(updated.resetNote).toContain("可能不完整");
  });
});
