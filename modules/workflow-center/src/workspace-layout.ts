import { composerStorage } from "./composer-storage";
import { connectionRecords } from "./conversation-cache";

export type WorkspaceLayout = { slots: string[]; layout: 2 | 4; active: number; column: number; row: number };
const records = connectionRecords<WorkspaceLayout>();
const split = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? Math.max(20, Math.min(80, value)) : 50;

function normalize(value: Partial<WorkspaceLayout> | undefined): WorkspaceLayout {
  const seen = new Set<string>();
  const slots = Array.from({ length: 4 }, (_, index) => {
    const id = Array.isArray(value?.slots) ? value.slots[index] : undefined;
    if (typeof id !== "string" || !id || id.length > 256 || seen.has(id)) return "";
    seen.add(id); return id;
  });
  const layout = value?.layout === 4 || slots[2] || slots[3] ? 4 : 2;
  const at = value?.active;
  const active = typeof at === "number" && Number.isInteger(at) && at >= 0 && at < layout ? at : 0;
  return { slots, layout, active, column: split(value?.column), row: split(value?.row) };
}

/** Layout only: no titles, messages, permissions or execution receipts. */
export function restoreWorkspaceLayout(client: object, taskId = ""): WorkspaceLayout {
  const cache = records(client);
  if (!cache.has("layout")) {
    const { value } = composerStorage(client, "workspace-layout", "main").read<WorkspaceLayout>();
    cache.set("layout", normalize(value));
  }
  const saved = normalize(cache.get("layout"));
  if (taskId) {
    const existing = saved.slots.indexOf(taskId);
    if (existing >= 0) saved.active = existing;
    else saved.slots[saved.active] = taskId;
  }
  return saved;
}

export function saveWorkspaceLayout(client: object, layout: WorkspaceLayout) {
  const saved = normalize(layout);
  records(client).set("layout", saved);
  composerStorage(client, "workspace-layout", "main").save(saved);
}
