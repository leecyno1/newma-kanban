import type { LocalSession } from "./local-session-client";
import { mergeFreshestById } from "./vendor/ccam/merge-by-id";

export const LOCAL_LANES = [
  { id: "todo", title: "未完成", hint: "空闲或等待继续", number: "01" },
  { id: "running", title: "进行中", hint: "原工具确认执行中", number: "02" },
  { id: "review", title: "待审核 / 处理", hint: "待审核、审批或异常", number: "03" },
  { id: "done", title: "已完成", hint: "由你确认任务完成", number: "04" },
  { id: "unknown", title: "待确认", hint: "尚无明确运行状态", number: "05" },
] as const;
export type LocalLane = typeof LOCAL_LANES[number]["id"];
export type SessionMarks = Record<string, { lane: "todo" | "review" | "done"; updatedAt: string | null }>;
export const MARKS_KEY = "newma.local-session-marks.v1";
export const PINS_KEY = "newma.local-session-pins.v1";
export type SessionPins = Record<string, boolean>;
export type BoardSort = "recent" | "oldest" | "title";

export const projectKey = (row: LocalSession) => row.cwd ? `path:${row.cwd}` : "unknown";
export const isPinned = (row: LocalSession, pins: SessionPins) => pins[row.id] ?? row.pinned;

export function readSessionPins(): SessionPins {
  try {
    const value = JSON.parse(localStorage.getItem(PINS_KEY) || "{}");
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
  } catch { return {}; }
}

export function projectOptions(rows: LocalSession[]) {
  const projects = new Map<string, { id: string; name: string; path: string; count: number }>();
  for (const row of rows) {
    const id = projectKey(row);
    const item = projects.get(id);
    if (item) item.count++;
    else projects.set(id, { id, name: row.projectName || "未命名项目", path: row.cwd, count: 1 });
  }
  return [...projects.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, "zh-CN"));
}

export function selectBoardRows(rows: LocalSession[], options: { project: string; pinnedOnly: boolean; pins: SessionPins; sort: BoardSort }) {
  const unique = mergeFreshestById<LocalSession>(row => row.updatedAt, rows);
  return unique.filter(row => (!options.project || projectKey(row) === options.project)
    && (!options.pinnedOnly || isPinned(row, options.pins))).sort((a, b) => {
    const pinOrder = Number(!!isPinned(b, options.pins)) - Number(!!isPinned(a, options.pins));
    if (pinOrder) return pinOrder;
    if (options.sort === "title") return a.title.localeCompare(b.title, "zh-CN") || a.id.localeCompare(b.id);
    const aTime = Date.parse(a.updatedAt || "");
    const bTime = Date.parse(b.updatedAt || "");
    if (!Number.isFinite(aTime) && Number.isFinite(bTime)) return 1;
    if (!Number.isFinite(bTime) && Number.isFinite(aTime)) return -1;
    return (options.sort === "oldest" ? aTime - bTime : bTime - aTime) || a.id.localeCompare(b.id);
  });
}

export function localLane(row: LocalSession, marks: SessionMarks): LocalLane {
  // Live activity always wins; a new conversation update expires a manual mark.
  if (row.status === "running" || row.lastReply?.status === "running") return "running";
  const mark = marks[row.id];
  if (mark && mark.updatedAt === row.updatedAt) return mark.lane;
  if (row.status === "attention" || row.lastReply?.status === "unconfirmed") return "review";
  if (row.status === "idle" || row.status === "queued") return "todo";
  return "unknown";
}

export function readSessionMarks(): SessionMarks {
  try {
    const value = JSON.parse(localStorage.getItem(MARKS_KEY) || "{}");
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, SessionMarks[string]] => {
      const mark = entry[1] as SessionMarks[string] | null;
      return !!mark && ["todo", "review", "done"].includes(mark.lane)
        && (mark.updatedAt === null || typeof mark.updatedAt === "string");
    }));
  } catch { return {}; }
}
