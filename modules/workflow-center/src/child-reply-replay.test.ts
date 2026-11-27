import { expect, it } from "vitest";
import { createChildReplyReplay } from "./child-reply-replay";
import type { RunEvent } from "./local-session-client";

const event = (sequence: number, data: RunEvent["data"], taskId = "gateway"): RunEvent => ({ taskId, sequence, type: "progress", data });

it("replays distinct replies and replaces snapshots only for the same message", () => {
  const replay = createChildReplyReplay("child");
  replay.add(event(1, { kind: "tool", itemId: "child", childMessageId: "1", childOutput: "先" }));
  replay.add(event(2, {}));
  replay.add(event(3, { kind: "tool", itemId: "child", childMessageId: "1", childOutput: "第一条" }));
  replay.add(event(4, { kind: "tool", itemId: "child", childMessageId: "2", childOutput: "第二条", childOutputTruncated: true }));
  expect(replay.result()).toEqual({ messages: [{ id: "1", text: "第一条", truncated: false }, { id: "2", text: "第二条", truncated: true }], incomplete: false });
});

it("bounds history, reports missing identities and rejects gaps or another task", () => {
  const replay = createChildReplyReplay("child", 2, 10);
  replay.add(event(1, { kind: "tool", itemId: "child", childMessageId: "1", childOutput: "first" }));
  replay.add(event(2, { kind: "tool", itemId: "child", childMessageId: "2", childOutput: "next" }));
  replay.add(event(3, { kind: "tool", itemId: "child", childMessageId: "3", childOutput: "last" }));
  replay.add(event(4, { kind: "tool", itemId: "child", childOutput: "legacy" }));
  expect(replay.result()).toEqual({ messages: [{ id: "2", text: "next", truncated: false }, { id: "3", text: "last", truncated: false }], incomplete: true });
  expect(() => replay.add(event(6, {}))).toThrow();
  expect(() => replay.add(event(5, {}, "other"))).toThrow();
});

it("does not retain half a Unicode character when clipping", () => {
  const replay = createChildReplyReplay("child", 2, 4);
  replay.add(event(1, { kind: "tool", itemId: "child", childMessageId: "1", childOutput: "a😀xyz" }));
  expect(replay.result()).toEqual({ messages: [{ id: "1", text: "xyz", truncated: true }], incomplete: false });
});
