import { expect, it, vi } from "vitest";
import { mergeRunHistory } from "./task-run-history";
import { createLocalSessionClient, type BoardRun, type RunHistoryPage } from "./local-session-client";

const page = (ids: number[], cursor: string | null = "older"): RunHistoryPage => ({
  runs: ids.map(id => ({ id: String(id), status: "completed", request: { adapter: "codex-native", targetId: "sample" } } as BoardRun)), nextCursor: cursor, totalRuns: 70,
  continuations: [{ adapter: "claude-native", targetId: "old" }],
});
it("reuses a long unchanged run without serializing its answer and detects nested changes", () => {
  const current = page([4, 3]);
  current.runs[0]!.answer = "合成回复".repeat(60000);
  current.runs[0]!.inputs = { one: { text: "补充", requestId: "one", expectedTurnId: "turn", status: "delivered", error: "", createdAt: "" } };
  const incoming = structuredClone(current);
  const stringify = vi.spyOn(JSON, "stringify");
  const merged = mergeRunHistory(current, incoming);
  const calls = stringify.mock.calls.length; stringify.mockRestore();
  expect(calls).toBe(0);
  expect(merged.runs[0]).toBe(current.runs[0]);
  expect(merged.runs).toBe(current.runs);
  incoming.runs[0]!.inputs!.one!.text = "更新";
  expect(mergeRunHistory(current, incoming).runs[0]!.inputs!.one!.text).toBe("更新");
});
it("merges old pages without reverting newer inputs/status and keeps complete continuation metadata", () => {
  const current = page([4, 3]); current.runs[1]!.inputs = { sent: { text: "latest", requestId: "sent", expectedTurnId: "turn", status: "delivered", error: "", createdAt: "" } };
  const older = mergeRunHistory(current, page([3, 2, 1], null), true);
  expect(older.runs.map(r => r.id)).toEqual(["4", "3", "2", "1"]);
  expect(older.runs[1]).toBe(current.runs[1]);
  const next = mergeRunHistory(older, page([5, 4]));
  expect(next.runs.map(r => r.id)).toEqual(["5", "4", "3", "2", "1"]);
  expect(next.nextCursor).toBeNull(); expect(next.continuations).toEqual(current.continuations);
  expect(next.runs[1]).toBe(current.runs[0]);
});
it("retains unchanged input receipts across summary changes but applies changed or removed server records", () => {
  const current = page([4], null), run = current.runs[0]!;
  run.inputs = {
    first: { text: "第一条", requestId: "first", expectedTurnId: "turn", status: "delivered", error: "", createdAt: "", attachmentIds: ["a"] },
    last: { text: "后一条", requestId: "last", expectedTurnId: "turn", status: "queued", error: "", createdAt: "" },
  };
  const snapshot = structuredClone(current); snapshot.runs[0]!.pendingApprovals = 1;
  const summary = mergeRunHistory(current, snapshot).runs[0]!;
  expect(summary.pendingApprovals).toBe(1); expect(summary.inputs).toBe(run.inputs);
  snapshot.runs[0]!.inputs!.last!.status = "delivered";
  const changed = mergeRunHistory(current, snapshot).runs[0]!;
  expect(changed.inputs!.first).toBe(run.inputs.first);
  expect(changed.inputs!.last!.status).toBe("delivered");
  expect(run.inputs.last!.status).toBe("queued");
  expect(snapshot.runs[0]!.inputs!.first).not.toBe(run.inputs.first);
  snapshot.runs[0]!.inputs!.first!.attachmentIds = ["b"];
  const attached = mergeRunHistory(current, snapshot).runs[0]!;
  expect(attached.inputs!.first!.attachmentIds).toEqual(["b"]);
  delete snapshot.runs[0]!.inputs!.last;
  expect(mergeRunHistory(current, snapshot).runs[0]!.inputs).not.toHaveProperty("last");
  delete snapshot.runs[0]!.inputs;
  expect(mergeRunHistory(current, snapshot).runs[0]!.inputs).toBeUndefined();
});
it("does not pretend disjoint recent pages are continuous", () => {
  const next = mergeRunHistory(page([5, 4]), page([50, 49], "new-boundary"));
  expect(next.runs.map(r => r.id)).toEqual(["50", "49"]); expect(next.nextCursor).toBe("new-boundary"); expect(next.note).toContain("较多更新");
});
it("uses abortable scoped GETs for an older page and one exact round", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ runs: [] }) });
  vi.stubGlobal("fetch", fetchMock);
  try {
    const client = createLocalSessionClient(), signal = new AbortController().signal;
    await client.taskRuns("card/a", signal, "run/b"); await client.taskRun("card/a", "run/b", signal);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      "/api/local-sessions/tasks/card%2Fa/runs?before=run%2Fb", "/api/local-sessions/tasks/card%2Fa/runs/run%2Fb",
    ]);
    for (const call of fetchMock.mock.calls) { expect(call[1].signal).toBe(signal); expect(call[1].method).toBeUndefined(); }
  } finally { vi.unstubAllGlobals(); }
});
