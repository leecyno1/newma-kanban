import { describe, expect, it } from "vitest";
import { localLane, selectBoardRows, projectKey, projectOptions, type SessionMarks } from "./local-session-layout";
import { mergeFreshestById } from "./vendor/ccam/merge-by-id";
import type { LocalSession } from "./local-session-client";

const row = { id: "codex:one", status: "idle", updatedAt: "2026-10-24T01:00:00Z" } as LocalSession;
describe("local session kanban", () => {
  it("does not treat idle or a delivered response as task completion", () => {
    expect(localLane(row, {})).toBe("todo");
    expect(localLane({ ...row, status: "unknown" }, {})).toBe("unknown");
    expect(localLane({ ...row, lastReply: { status: "delivered" } as LocalSession["lastReply"] }, {})).toBe("todo");
  });
  it("keeps confirmed completion until the original conversation changes", () => {
    const marks: SessionMarks = { [row.id]: { lane: "done", updatedAt: row.updatedAt } };
    expect(localLane(row, marks)).toBe("done");
    expect(localLane({ ...row, updatedAt: "2026-10-24T02:00:00Z" }, marks)).toBe("todo");
    expect(localLane({ ...row, status: "running" }, marks)).toBe("running");
  });
  it("surfaces attention separately and permits manual review", () => {
    expect(localLane({ ...row, status: "attention" }, {})).toBe("review");
    expect(localLane(row, { [row.id]: { lane: "review", updatedAt: row.updatedAt } })).toBe("review");
  });
  it("merges same-provider duplicate sessions using the newest event", () => {
    const next = { ...row, updatedAt: "2026-10-24T02:00:00Z", status: "running" as const };
    const other = { ...row, id: "qoder:one" };
    expect(mergeFreshestById<LocalSession>(r => r.updatedAt, [row, other], [next])).toEqual([next, other]);
    expect(mergeFreshestById<LocalSession>(r => r.updatedAt, [row], [{ ...row, title: "tie" }])).toEqual([row]);
  });
  it("prioritizes locally pinned sessions without modifying native records", () => {
    const newer = { ...row, id: "codex:two", updatedAt: "2026-10-24T02:00:00Z" };
    const opts = { project: "", pinnedOnly: false, pins: { [row.id]: true }, sort: "recent" as const };
    expect(selectBoardRows([newer, row], opts)).toEqual([row, newer]);
    expect(selectBoardRows([newer, row], { ...opts, pinnedOnly: true })).toEqual([row]);
    expect(selectBoardRows([{ ...newer, pinned: true }, row], { ...opts, pinnedOnly: true, pins: { [newer.id]: false } })).toEqual([]);
    expect(row.pinned).toBeUndefined();
  });
  it("distinguishes equal project names by their real paths", () => {
    const a = { ...row, cwd: "/a/app", projectName: "app" };
    const b = { ...row, id: "codex:two", cwd: "/b/app", projectName: "app" };
    expect(projectOptions([a, b])).toHaveLength(2);
    expect(selectBoardRows([a, b], { project: projectKey(b), pinnedOnly: false, pins: {}, sort: "recent" })).toEqual([b]);
  });
  it("sorts oldest-first while keeping unknown timestamps last", () => {
    const next = { ...row, id: "codex:two", updatedAt: "2026-10-24T02:00:00Z" };
    const unknown = { ...row, id: "codex:none", updatedAt: null };
    expect(selectBoardRows([unknown, next, row], { project: "", pinnedOnly: false, pins: {}, sort: "oldest" })).toEqual([row, next, unknown]);
  });
});
