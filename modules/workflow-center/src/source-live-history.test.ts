import { expect, it } from "vitest";
import { initialLiveHistory, mergeLiveWindow, prependLiveHistory } from "./source-live-history";

it.each([false, true])("refreshes tool labels and detail availability while preserving unaffected messages (gap=%s)", gap => {
  const stable = { id: "a", role: "assistant" as const, text: "kept" };
  const reply = { id: "b", role: "assistant" as const, text: "", tools: [{ id: "tool", name: "other", status: "completed" as const }] };
  const initial = initialLiveHistory([stable, reply], "older");
  const previous = gap ? mergeLiveWindow(initial, [{ id: "c", role: "assistant", text: "new window" }], "bridge") : initial;
  const labeled = { ...reply, tools: [{ ...reply.tools[0]!, label: "检索工程文件" }] };
  const renamed = mergeLiveWindow(previous, [labeled], "head");
  expect(renamed.messages.find(message => message.id === "b")?.tools?.[0]?.label).toBe("检索工程文件");
  const detailed = { ...labeled, tools: [{ ...labeled.tools[0]!, historyDetail: true }] };
  const updated = mergeLiveWindow(renamed, [detailed], "head");
  expect(updated.messages.find(message => message.id === "b")?.tools?.[0]?.historyDetail).toBe(true);
  expect(updated.messages[0]).toBe(stable);
  const liveDetail = { ...detailed, tools: [{ ...detailed.tools[0]!, detailAvailable: true }] };
  const enabled = mergeLiveWindow(updated, [liveDetail], "head");
  expect(enabled.messages.find(message => message.id === "b")?.tools?.[0]?.detailAvailable).toBe(true);
  const unchanged = mergeLiveWindow(enabled, [{ ...liveDetail, tools: liveDetail.tools.map(tool => ({ ...tool })) }], "head");
  expect(unchanged.messages).toBe(enabled.messages);
  const cleared = mergeLiveWindow(unchanged, [reply], "head");
  expect(cleared.messages.find(message => message.id === "b")?.tools?.[0]?.label).toBeUndefined();
  expect(cleared.messages.find(message => message.id === "b")?.tools?.[0]?.historyDetail).toBeUndefined();
  expect(cleared.messages.find(message => message.id === "b")?.tools?.[0]?.detailAvailable).toBeUndefined();
});

it("reuses unchanged messages while preserving tool and text updates", () => {
  const first = { id: "a", role: "assistant" as const, text: "first", tools: [{ id: "t", name: "bash", status: "running" as const }] };
  const second = { id: "b", role: "assistant" as const, text: "reply" };
  const rows = [first, second];
  const initial = initialLiveHistory(rows, "older");
  const next = mergeLiveWindow(initial, [{ ...first, tools: first.tools.map(tool => ({ ...tool })) }, { ...second, text: "reply updated" }], "head");
  expect(next.messages[0]).toBe(rows[0]);
  expect(next.messages[1]?.text).toBe("reply updated");
  const completed = mergeLiveWindow(next, [{ ...first, tools: [{ ...first.tools[0]!, status: "completed" }] }, { ...second, text: "reply updated" }], "head");
  expect(completed.messages[0]?.tools?.[0]?.status).toBe("completed");
  expect(completed.messages[1]).toBe(next.messages[1]);
});

it("keeps the newer anchor content and tool state when a late page bridges a gap", () => {
  const anchor = { id: "b", role: "assistant" as const, text: "latest", tools: [{ id: "t", name: "bash", status: "completed" as const }] };
  const initial = initialLiveHistory([{ id: "a", role: "assistant", text: "older" }, anchor], "older");
  const gap = mergeLiveWindow(initial, [{ id: "e", role: "assistant", text: "new window" }], "bridge");
  const bridged = prependLiveHistory(gap, "bridge", [
    { ...anchor, text: "stale", tools: [{ ...anchor.tools[0]!, status: "running" }] },
    { id: "c", role: "assistant", text: "middle" },
  ], null);
  expect(bridged.gap).toBe(false);
  expect(bridged.messages.map(message => message.id)).toEqual(["a", "b", "c", "e"]);
  expect(bridged.messages[1]).toBe(anchor);
  expect(bridged.messages[1]?.tools?.[0]?.status).toBe("completed");
  expect(bridged.cursor).toBe("older");
});

it("updates an existing anchor from a live window while its history gap is still open", () => {
  const anchor = { id: "b", role: "assistant" as const, text: "working", tools: [{ id: "t", name: "bash", status: "running" as const }] };
  const initial = initialLiveHistory([{ id: "a", role: "assistant", text: "older" }, anchor], "older");
  const gap = mergeLiveWindow(initial, [{ id: "e", role: "assistant", text: "new window" }], "bridge");
  const completed = { ...anchor, text: "finished", tools: [{ ...anchor.tools[0]!, status: "completed" as const }] };
  const refreshed = mergeLiveWindow(gap, [completed, { id: "c", role: "assistant", text: "middle" }, { id: "e", role: "assistant", text: "new window" }], "head");
  expect(refreshed.gap).toBe(true);
  expect(refreshed.bridge?.cursor).toBe("bridge");
  expect(refreshed.messages.map(message => message.id)).toEqual(["a", "b", "c", "e"]);
  expect(refreshed.messages[1]?.text).toBe("finished");
  expect(refreshed.messages[1]?.tools?.[0]?.status).toBe("completed");
  const bridged = prependLiveHistory(refreshed, "bridge", [anchor, { id: "c", role: "assistant", text: "stale middle" }], null);
  expect(bridged.gap).toBe(false);
  expect(bridged.messages[1]?.text).toBe("finished");
  expect(bridged.messages[2]?.text).toBe("middle");
});
