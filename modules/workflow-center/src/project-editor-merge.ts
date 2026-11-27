import type { FileDraft, Workspace } from "./project-editor-drafts";
import type { ProjectDocument } from "./local-session-client";

export type MergePlan = { draft: FileDraft; before: string; baseline: ProjectDocument; disk: ProjectDocument; result: string };
// Keep unconfirmed work with the same in-memory draft, not in browser storage.
const pendingMerges = new WeakMap<FileDraft, MergePlan>();
export function pendingMergePlan(draft: FileDraft | undefined) { return draft ? pendingMerges.get(draft) : undefined; }
export function cacheMergePlan(draft: FileDraft, plan?: MergePlan) {
  if (plan) pendingMerges.set(draft, plan);
  else pendingMerges.delete(draft);
}
export function createMergePlan(draft: FileDraft): MergePlan | undefined {
  if (!draft.changedOnDisk || draft.saving || draft.unconfirmed || draft.restored) return;
  return { draft, before: draft.text, baseline: { ...draft.disk }, disk: { ...draft.changedOnDisk }, result: draft.text };
}
export function mergePlanCurrent(workspace: Workspace, plan: MergePlan) {
  const draft = plan.draft;
  return workspace.files.get(plan.disk.path) === draft && draft.text === plan.before
    && draft.disk.modified === plan.baseline.modified && draft.disk.text === plan.baseline.text
    && draft.changedOnDisk?.modified === plan.disk.modified && draft.changedOnDisk?.text === plan.disk.text;
}
