import { afterEach, expect, it, vi } from "vitest";
import { nativeFollowJournal, type NativeFollowRequest } from "./native-follow-journal";

afterEach(() => vi.unstubAllGlobals());
const request: NativeFollowRequest = { requestId: "same-confirmation-id", revision: 3, authorizeTarget: false, targetId: "project",
  terminal: { id: "same-worker", cwd: "/synthetic", agent: { tool: "claude", nativeId: "original" } },
  observation: { nativeId: "switched", cwd: "/synthetic", observedAt: 10, model: "observed-model" } };
function fixture() {
  const records = new Map<string, string>();
  vi.stubGlobal("window", { sessionStorage: { getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => records.set(key, value), removeItem: (key: string) => records.delete(key) } });
  const client = { draftScope: () => "database-one" };
  return { records, client, journal: nativeFollowJournal(client, "original-card") };
}

it.each(["claude", "opencode"] as const)("%s round-trips only recovery identity in the same tab, database and task", tool => {
  const value = { ...request, terminal: { ...request.terminal, agent: { ...request.terminal.agent, tool } } };
  const f = fixture();
  expect(f.journal.save({ ...value, terminal: { ...value.terminal, status: "running", agentPid: 321, output: "not stored" } } as NativeFollowRequest)).toBe("");
  expect(JSON.parse([...f.records.values()][0]!).value).toEqual(value);
  expect(nativeFollowJournal({ draftScope: () => "database-one" }, "original-card").read()).toEqual({ request: value });
  expect(nativeFollowJournal({ draftScope: () => "database-two" }, "original-card").read()).toEqual({});
  expect(nativeFollowJournal(f.client, "different-card").read()).toEqual({});
  expect(nativeFollowJournal({}, "original-card").read()).toEqual({});
});

it("does not overwrite or clear a different unresolved confirmation", () => {
  const f = fixture(); f.journal.save(request);
  expect(f.journal.save({ ...request, requestId: "another-confirmation" })).toMatch(/已有待核验/);
  expect(f.journal.save({ ...request, authorizeTarget: true })).toMatch(/原跟随确认内容已变化/);
  f.journal.clear("another-confirmation");
  expect(f.journal.read()).toEqual({ request });
  expect(f.journal.save(request)).toBe("");
  f.journal.clear(request.requestId);
  expect(f.journal.read()).toEqual({}); expect(f.records.size).toBe(0);
});

it("leaves unreadable or mismatched records intact instead of treating them as a new confirmation", () => {
  const f = fixture(); f.journal.save(request);
  const key = [...f.records.keys()][0]!;
  f.records.set(key, JSON.stringify({ version: 1, value: { ...request, observation: { ...request.observation, cwd: "/other" } } }));
  expect(f.journal.read().request).toBeUndefined(); expect(f.journal.read().error).toMatch(/不可读/);
  expect(f.journal.save(request)).toMatch(/不可读/);
  f.journal.clear(request.requestId); expect(f.records.has(key)).toBe(true);
  f.records.set(key, "not-json"); expect(f.journal.read().error).toMatch(/不可读/);
});

it("requires a connected database identity and writable tab storage before submission", () => {
  fixture();
  expect(nativeFollowJournal({}, "original-card").save(request)).toMatch(/本次未提交/);
  vi.stubGlobal("window", { sessionStorage: { getItem: () => null, setItem: () => { throw Error("full"); } } });
  expect(nativeFollowJournal({ draftScope: () => "database-one" }, "original-card").save(request)).toMatch(/本次未提交/);
});
