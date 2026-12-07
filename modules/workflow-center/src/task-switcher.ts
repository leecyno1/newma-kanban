import type { BoardCard } from "./dsh-board-sessions";
import { TASK_LANES, BOARD_SOURCE_NAMES, taskTime } from "./task-board-model";
import { composerStorage } from "./composer-storage";

const visits = new WeakMap<object, { scope?: string; ids: string[]; unsaved: boolean }>();
/** Local navigation preference only: IDs, never messages, titles or authorization. */
export function recentSwitchTasks(client: object): string[] {
  const storage = composerStorage(client, "navigation", "recent-tasks"), memory = visits.get(client);
  const fallback = memory?.scope === storage.scope ? memory : undefined;
  if (!storage.enabled || fallback?.unsaved) return fallback?.ids || [];
  const saved = storage.read<string[]>();
  if (saved.error) return fallback?.ids || [];
  return Array.isArray(saved.value) ? saved.value.filter(id => typeof id === "string").slice(0, 40) : [];
}

export function rememberTaskVisit(client: object, id: string) {
  const recent = recentSwitchTasks(client);
  if (!id || recent[0] === id) return;
  const ids = [id, ...recent.filter(previous => previous !== id)].slice(0, 40);
  const storage = composerStorage(client, "navigation", "recent-tasks");
  visits.set(client, { scope: storage.scope, ids, unsaved: !!storage.save(ids) });
}

type SwitchIndexRow = { task: BoardCard; title: string; text: string; time: number };
const taskIndexes = new WeakMap<BoardCard, SwitchIndexRow>();
const snapshotIndexes = new WeakMap<readonly BoardCard[], SwitchIndexRow[]>();

/** Board snapshots are immutable; cache query-independent ordering once per snapshot. */
export function indexSwitchTasks(tasks: readonly BoardCard[]) {
  const cached = snapshotIndexes.get(tasks);
  if (cached) return cached;
  const index = tasks.map(task => {
    let row = taskIndexes.get(task);
    if (!row) {
      row = { task, title: task.title.toLocaleLowerCase(),
        text: [task.title, task.id, task.project, task.tool, BOARD_SOURCE_NAMES[task.tool], ...(task.source === "dsh" ? [task.nativeId, task.cwd] : [task.model, task.description]),
          TASK_LANES.find(lane => lane.id === task.lane)?.title,
          task.disposition === "archive" ? "归档" : task.disposition === "trash" ? "回收站" : ""].join(" ").toLocaleLowerCase(),
        time: Date.parse(taskTime(task)) || 0 };
      taskIndexes.set(task, row);
    }
    return row;
  }).sort((a, b) => Number(b.task.source !== "dsh" && !!b.task.session?.pinned) - Number(a.task.source !== "dsh" && !!a.task.session?.pinned)
    || b.time - a.time || a.task.id.localeCompare(b.task.id));
  snapshotIndexes.set(tasks, index);
  return index;
}

export function findSwitchTasks(index: ReturnType<typeof indexSwitchTasks>, query: string, currentId: string, includeOrganized = false, recentIds: readonly string[] = []) {
  const needle = query.trim().toLocaleLowerCase(), terms = needle.split(/\s+/).filter(Boolean);
  const recent = new Map(recentIds.filter(id => id !== currentId).map((id, i) => [id, i]));
  const score = (row: (typeof index)[number]) => !needle ? recent.has(row.task.id) ? 0 : row.task.id === currentId ? 1 : 2
    : row.title === needle ? 0 : row.title.startsWith(needle) ? 1 : row.title.includes(needle) ? 2 : 3;
  const groups = Array.from({ length: needle ? 4 : 3 }, () => new Map<number, BoardCard[]>());
  for (const row of index) {
    if ((!includeOrganized && row.task.disposition !== "active") || !terms.every(term => row.text.includes(term))) continue;
    const group = groups[score(row)]!, rank = recent.get(row.task.id) ?? recent.size;
    const matches = group.get(rank);
    if (matches) matches.push(row.task);
    else group.set(rank, [row.task]);
  }
  // Each group already has pin/time/ID order; only sort the small recent-visit ranks.
  return groups.flatMap(group => [...group.keys()].sort((a, b) => a - b).flatMap(rank => group.get(rank)!));
}
