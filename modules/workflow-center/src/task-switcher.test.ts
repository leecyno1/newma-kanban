import { expect, it, vi } from "vitest";
import type { BoardTask } from "./local-session-client";
import { findSwitchTasks, indexSwitchTasks } from "./task-switcher";

const task = (id: string, extra: Partial<BoardTask> = {}) => ({ id, title: id, project: "Desk", tool: "codex", description: "", model: "sol", lane: "todo",
  disposition: "active", updatedAt: "2026-10-26T00:00:00Z", ...extra } as BoardTask);

it("matches combined Chinese, project, Agent, model and status terms without mutating cards", () => {
  const tasks = [task("a", { title: "显卡比价", project: "购物", lane: "review" }), task("b", { title: "其他", tool: "claude" })];
  const index = indexSwitchTasks(tasks);
  expect(findSwitchTasks(index, "购物 codex sol 待确认", "").map(t => t.id)).toEqual(["a"]);
  expect(findSwitchTasks(index, "显卡", "").map(t => t.id)).toEqual(["a"]);
  expect(tasks[0]!.lane).toBe("review");
});

it("ranks exact and title matches, and offers the current task first for an empty query", () => {
  const index = indexSwitchTasks([task("newer", { description: "任务", updatedAt: "2026-10-26T02:00:00Z" }), task("exact", { title: "任务" }), task("prefix", { title: "任务进展" })]);
  expect(findSwitchTasks(index, "任务", "newer").map(t => t.id)).toEqual(["exact", "prefix", "newer"]);
  expect(findSwitchTasks(index, "", "exact")[0]!.id).toBe("exact");
});

it("includes organized tasks only after the user opts in, without restoring them", () => {
  const archived = task("archived", { disposition: "archive" }), trash = task("trash", { disposition: "trash" });
  const index = indexSwitchTasks([task("active"), archived, trash]);
  expect(findSwitchTasks(index, "", "").map(t => t.id)).toEqual(["active"]);
  expect(findSwitchTasks(index, "归档", "", true)).toEqual([archived]);
  expect(findSwitchTasks(index, "回收站", "", true)).toEqual([trash]);
  expect(archived.disposition).toBe("archive");
});

it("prioritizes recently visited alternatives without outranking explicit title matches or revealing archived cards", () => {
  const index = indexSwitchTasks([task("current"), task("previous", { title: "计划细节" }), task("exact", { title: "计划" }),
    task("newest", { updatedAt: "2026-10-27T00:00:00Z" }), task("archived", { disposition: "archive" })]);
  const recent = ["current", "archived", "previous", "missing"];
  expect(findSwitchTasks(index, "", "current", false, recent).map(t => t.id)).toEqual(["previous", "current", "newest", "exact"]);
  expect(findSwitchTasks(index, "计划", "current", false, recent).map(t => t.id)).toEqual(["exact", "previous"]);
  expect(findSwitchTasks(index, "", "current", true, recent)[0]!.id).toBe("archived");
  expect(findSwitchTasks(index, "", "", false, recent)[0]!.id).toBe("current");
});

it("reuses unchanged task indexes when reopening or receiving one changed task", () => {
  let reads = 0;
  const tasks = Array.from({ length: 800 }, (_, i) => {
    const row = task('card-' + i);
    Object.defineProperty(row, 'description', { enumerable: true, get() { reads++; return '长需求 ' + i; } });
    return row;
  });
  const first = indexSwitchTasks(tasks);
  expect(reads).toBe(800);
  const reopened = indexSwitchTasks(tasks);
  expect(reopened).toBe(first);
  expect(reads).toBe(800);
  const updated = [...tasks];
  updated[22] = task('card-22', { title: '最新内容', description: '更新需求' });
  const next = indexSwitchTasks(updated);
  expect(reads).toBe(800);
  expect(next.find(row => row.task.id === 'card-21')).toBe(first.find(row => row.task.id === 'card-21'));
  expect(findSwitchTasks(next, '最新内容', '').map(row => row.id)).toEqual(['card-22']);
  expect(findSwitchTasks(next, '长需求 22', '').some(row => row.id === 'card-22')).toBe(false);
});

it("does not repeat static ID comparisons while typing across a large prepared index", () => {
  const tasks = Array.from({ length: 4000 }, (_, i) => task(`card-${i}`, { title: `合成任务 ${i}`, description: "共同需求" }));
  const index = indexSwitchTasks(tasks);
  const compare = vi.spyOn(String.prototype, "localeCompare");
  try {
    for (const query of ["", "合成", "合成任务", "共同需求", "Desk Codex"]) {
      expect(findSwitchTasks(index, query, "card-12", false, ["card-20", "card-12", "card-9"])).toHaveLength(4000);
    }
    expect(compare.mock.calls.length).toBe(0);
  } finally { compare.mockRestore(); }
});

it("keeps pin, session time and ID ordering fresh when a card changes, without reordering the snapshot", () => {
  const tasks = [task("z"), task("a"), task("pinned", { updatedAt: "2026-10-20T00:00:00Z", session: { pinned: true } as BoardTask["session"] }),
    task("newer", { updatedAt: "2026-10-27T00:00:00Z" }), task("session", { session: { updatedAt: "2026-10-28T00:00:00Z" } as BoardTask["session"] })];
  const index = indexSwitchTasks(tasks);
  expect(findSwitchTasks(index, "", "").map(row => row.id)).toEqual(["pinned", "session", "newer", "a", "z"]);
  const updated = tasks.map(row => row.id === "z" ? { ...row, session: { pinned: true } as BoardTask["session"] }
    : row.id === "pinned" ? { ...row, session: null } : row);
  expect(findSwitchTasks(indexSwitchTasks(updated), "", "").map(row => row.id)).toEqual(["z", "session", "newer", "a", "pinned"]);
  expect(tasks.map(row => row.id)).toEqual(["z", "a", "pinned", "newer", "session"]);
  expect(findSwitchTasks(index, "", "").map(row => row.id)).toEqual(["pinned", "session", "newer", "a", "z"]);
});
