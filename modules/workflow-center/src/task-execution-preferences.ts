import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import { composerStorage } from "./composer-storage";

type Client = ReturnType<typeof createLocalSessionClient>;
export type ExecutionDraft = { nextForRun?: string; model?: string; targetId?: string; adapter?: string; effort?: string; variant?: string;
  skills?: { targetId: string; adapter: string; ids: string[] }; command?: { targetId: string; adapter: string; id: string };
  nativeAgent?: { targetId: string; adapter: string; id: string } };
// Shared by task creation and execution; only non-authorizing preferences survive refresh.
const drafts = new WeakMap<Client, Map<string, ExecutionDraft>>();
export function draftFor(client: Client, taskId: string) {
  let records = drafts.get(client);
  if (!records) { records = new Map(); drafts.set(client, records); }
  const storage = composerStorage(client, "preferences", taskId), key = JSON.stringify([storage.scope, taskId]);
  if (!records.has(key)) {
    const { value } = storage.read<ExecutionDraft>();
    records.set(key, value || {});
  }
  return records.get(key)!;
}
export function saveDraft(client: Client, taskId: string, update: ExecutionDraft) {
  const next = { ...draftFor(client, taskId), ...update };
  const storage = composerStorage(client, "preferences", taskId);
  drafts.get(client)!.set(JSON.stringify([storage.scope, taskId]), next);
  const { model, targetId, adapter, effort, variant, nextForRun, nativeAgent } = next;
  storage.save({ model, targetId, adapter, effort, variant, nextForRun, nativeAgent });
}

export function independentTaskPreferences(client: Client, task: BoardTask) {
  const saved = draftFor(client, task.id), source = task.nativeSource || task.branchSource, run = task.currentRun?.request;
  return { targetId: source?.targetId || saved.targetId || run?.targetId,
    adapter: source ? source.tool + "-native" : saved.adapter || run?.adapter,
    model: saved.model ?? run?.model ?? task.model ?? "", effort: saved.effort ?? run?.effort, variant: saved.variant ?? run?.variant };
}
export function seedIndependentTaskPreferences(client: Client, taskId: string, preferences: ReturnType<typeof independentTaskPreferences>) {
  saveDraft(client, taskId, preferences);
}
