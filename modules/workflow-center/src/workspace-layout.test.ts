import { afterEach, expect, it, vi } from "vitest";
import { restoreWorkspaceLayout, saveWorkspaceLayout } from "./workspace-layout";

afterEach(() => vi.unstubAllGlobals());
function storage() {
  const entries = new Map<string, string>();
  vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value), removeItem: (key: string) => entries.delete(key) } });
  return entries;
}

it("restores only identifiers and layout in the same tab and database", () => {
  const entries = storage(), client = { draftScope: () => "one" };
  saveWorkspaceLayout(client, { slots: ["a", "b", "c", ""], layout: 4, active: 2, column: 60, row: 40 });
  const saved = restoreWorkspaceLayout({ draftScope: () => "one" });
  expect(saved).toEqual({ slots: ["a", "b", "c", ""], layout: 4, active: 2, column: 60, row: 40 });
  expect(restoreWorkspaceLayout({ draftScope: () => "two" }).slots).toEqual(["", "", "", ""]);
  const raw = JSON.parse([...entries.values()][0]!);
  expect(Object.keys(raw.value).sort()).toEqual(["active", "column", "layout", "row", "slots"]);
  expect(raw.version).toBe(1);
});

it("focuses an existing task without duplicate panes or replacing unrelated tasks", () => {
  storage(); const client = { draftScope: () => "selected" };
  saveWorkspaceLayout(client, { slots: ["a", "b", "c", ""], layout: 4, active: 1, column: 60, row: 40 });
  expect(restoreWorkspaceLayout(client, "c")).toEqual({ slots: ["a", "b", "c", ""], layout: 4, active: 2, column: 60, row: 40 });
  expect(restoreWorkspaceLayout(client, "new").slots).toEqual(["a", "new", "c", ""]);
  expect(restoreWorkspaceLayout(client).slots).toEqual(["a", "b", "c", ""]);
});

it("keeps layout usable without storage and does not share unscoped connections", () => {
  vi.stubGlobal("window", { get sessionStorage() { throw Error("denied"); } });
  const client = {};
  saveWorkspaceLayout(client, { slots: ["a", "a", "c", ""], layout: 2, active: 99, column: 100, row: NaN });
  expect(restoreWorkspaceLayout(client)).toEqual({ slots: ["a", "", "c", ""], layout: 4, active: 0, column: 80, row: 50 });
  expect(restoreWorkspaceLayout({}).slots).toEqual(["", "", "", ""]);
});
