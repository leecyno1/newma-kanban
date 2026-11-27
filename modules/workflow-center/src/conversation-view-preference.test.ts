import { afterEach, expect, it, vi } from "vitest";
import { prefersNativeConversation, setNativeConversationPreference } from "./conversation-view-preference";

afterEach(() => vi.unstubAllGlobals());

it("restores only the selected task view in the same tab/database and remembers returning to chat", () => {
  const records = new Map<string, string>();
  vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value), removeItem: (key: string) => records.delete(key) } });
  let scope = "first";
  const client = { draftScope: () => scope };
  expect(prefersNativeConversation(client, "one")).toBe(false);
  setNativeConversationPreference(client, "one", true);
  expect(prefersNativeConversation({ draftScope: () => "first" }, "one")).toBe(true);
  expect(prefersNativeConversation(client, "two")).toBe(false);
  scope = "second"; expect(prefersNativeConversation(client, "one")).toBe(false);
  scope = "first"; expect(prefersNativeConversation(client, "one")).toBe(true);
  setNativeConversationPreference(client, "one", false);
  expect(prefersNativeConversation({ draftScope: () => "first" }, "one")).toBe(false);
  expect(records.size).toBe(0);
});

it("keeps the current view usable when tab storage is denied and never shares unscoped preferences", () => {
  vi.stubGlobal("window", { get sessionStorage() { throw Error("storage denied"); } });
  const client = { draftScope: () => "isolated" };
  expect(prefersNativeConversation(client, "one")).toBe(false);
  setNativeConversationPreference(client, "one", true);
  expect(prefersNativeConversation(client, "one")).toBe(true);
  expect(prefersNativeConversation({ draftScope: () => "isolated" }, "one")).toBe(false);
  const unscoped = {};
  setNativeConversationPreference(unscoped, "one", true);
  expect(prefersNativeConversation(unscoped, "one")).toBe(true);
  expect(prefersNativeConversation({}, "one")).toBe(false);
});
