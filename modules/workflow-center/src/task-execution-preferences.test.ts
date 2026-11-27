import { afterEach, expect, it, vi } from "vitest";
import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import { draftFor, independentTaskPreferences, saveDraft, seedIndependentTaskPreferences } from "./task-execution-preferences";

afterEach(() => vi.unstubAllGlobals());
function fixture() {
  const records = new Map<string, string>();
  vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value), removeItem: (key: string) => records.delete(key) } });
  let scope = "first";
  const client = { draftScope: () => scope } as ReturnType<typeof createLocalSessionClient>;
  return { client, scope: (value: string) => { scope = value; } };
}
it("shares the exact task preferences between creation and execution without inheriting tools or permissions", () => {
  const { client } = fixture();
  saveDraft(client, "source", { targetId: "project", adapter: "codex-native", model: "", effort: "low", nextForRun: "old-run",
    skills: { targetId: "project", adapter: "codex-native", ids: ["local-skill"] }, command: { targetId: "project", adapter: "codex-native", id: "review" } });
  const preferences = independentTaskPreferences(client, { id: "source", model: "old-model" } as BoardTask);
  expect(preferences).toEqual({ targetId: "project", adapter: "codex-native", model: "", effort: "low", variant: undefined });
  seedIndependentTaskPreferences(client, "created", preferences);
  expect(draftFor(client, "created")).toEqual(preferences);
  expect(draftFor(client, "source").skills?.ids).toEqual(["local-skill"]);
});
it("keeps database scopes separate and restores only persisted non-authorizing preferences", () => {
  const f = fixture();
  saveDraft(f.client, "card", { model: "first-model", effort: "low", skills: { targetId: "project", adapter: "codex-native", ids: ["local-only"] } });
  f.scope("second"); expect(draftFor(f.client, "card")).toEqual({});
  saveDraft(f.client, "card", { model: "second-model" });
  f.scope("first"); expect(draftFor(f.client, "card").model).toBe("first-model");
  const reconnected = { draftScope: () => "first" } as ReturnType<typeof createLocalSessionClient>;
  expect(draftFor(reconnected, "card")).toEqual({ model: "first-model", effort: "low" });
});
