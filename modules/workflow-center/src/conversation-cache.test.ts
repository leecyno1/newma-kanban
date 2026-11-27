import { afterEach, expect, it, vi } from "vitest";
import { scopedComposerRecords } from "./conversation-cache";

afterEach(() => vi.unstubAllGlobals());
function sharedReferences() {
  let available = true;
  vi.stubGlobal("WeakRef", class<T extends object> {
    constructor(private value: T) {}
    deref() { return available ? this.value : undefined; }
  });
  return () => { available = false; };
}

it("keeps a live connection's draft and undo when the weak handoff entry is unavailable", () => {
  const clearShared = sharedReferences(), records = scopedComposerRecords<{ text: string; undo: string[] }>();
  const client = { draftScope: () => "drafts" }, value = { text: "current", undo: ["previous"] };
  records(client).set("task", value);
  clearShared();
  expect(records(client).has("task")).toBe(true);
  expect(records(client).get("task")).toBe(value);
  expect(records(client).get("task")!.undo).toEqual(["previous"]);
});

it.each(["get", "has"] as const)("retains a shared draft after a reconnect adopts it via %s", method => {
  const clearShared = sharedReferences(), records = scopedComposerRecords<{ text: string }>();
  const original = { draftScope: () => "shared" }, reconnected = { draftScope: () => "shared" }, value = { text: "draft" };
  records(original).set("task", value);
  records(reconnected)[method]("task");
  clearShared();
  expect(records(reconnected).get("task")).toBe(value);
  expect(records({ draftScope: () => "different" }).get("task")).toBeUndefined();
  expect(records({}).get("task")).toBeUndefined();
});
