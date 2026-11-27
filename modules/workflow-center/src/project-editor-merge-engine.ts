import { EditorState, Transaction } from "@codemirror/state";
import { history, isolateHistory } from "@codemirror/commands";
import { diff, type Chunk } from "@codemirror/merge";
import { mergePlanCurrent, type MergePlan } from "./project-editor-merge";
import type { Workspace } from "./project-editor-drafts";
import { mapCodeLocations } from "./project-editor-navigation";

// Loaded with the merge panel, never by the normal conversation startup path.
// Merge chunks are line-aligned; their end can be one position past EOF.
// Match the public MergeView revert semantics, including final newlines.
export function diskChunkChange(a: EditorState, b: EditorState, chunk: Chunk) {
  let insert = a.sliceDoc(chunk.fromA, Math.max(chunk.fromA, chunk.toA - 1));
  if (chunk.fromA !== chunk.toA && chunk.toB <= b.doc.length) insert += b.lineBreak;
  return { from: chunk.fromB, to: Math.min(b.doc.length, chunk.toB), insert };
}
export function applyMergePlan(workspace: Workspace, plan: MergePlan) {
  const draft = plan.draft;
  if (!mergePlanCurrent(workspace, plan) || !draft.disk.editable || !draft.changedOnDisk?.editable
    || draft.saving || draft.unconfirmed || draft.restored || workspace.operation || workspace.saveBatch?.running) return false;
  const state = draft.state || EditorState.create({ doc: plan.before, extensions: [history()] });
  if (state.doc.toString() !== EditorState.create({ doc: plan.before }).doc.toString()) return false;
  const result = EditorState.create({ doc: plan.result }).doc.toString();
  const changes = diff(state.doc.toString(), result, { scanLimit: 500, timeout: 50 }).map(change => ({
    from: change.fromA, to: change.toA, insert: result.slice(change.fromB, change.toB),
  }));
  const transaction = state.update({ changes, annotations: [Transaction.userEvent.of("input.merge"), isolateHistory.of("full")] });
  draft.state = transaction.state; draft.text = transaction.newDoc.toString(); draft.disk = { ...plan.disk };
  draft.changedOnDisk = undefined; draft.saved = false; draft.error = "";
  mapCodeLocations(workspace, plan.disk.path, transaction.changes);
  return true;
}
