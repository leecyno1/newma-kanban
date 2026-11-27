import { ChangeSet, Transaction } from "@codemirror/state";
import { batchNavigationMapped, draftEditors } from "./draft-editors";
import { receiveDocument, type FileDraft, type Workspace } from "./project-editor-drafts";
import { mapCodeLocations } from "./project-editor-navigation";
import type { ProjectDocument } from "./local-session-client";

export function receiveLiveDocument(workspace: Workspace, draft: FileDraft | undefined, disk: ProjectDocument) {
  const next = receiveDocument(draft, disk);
  if (!draft || next === draft) return next;
  // Clean buffers adopt disk changes in place: keep the view, focus and mapped
  // selection. A dirty buffer was already retained by receiveDocument above.
  const before = draft.text, after = next.text;
  let from = 0, endA = before.length, endB = after.length;
  while (from < endA && from < endB && before[from] === after[from]) from++;
  while (endA > from && endB > from && before[endA - 1] === after[endB - 1]) { endA--; endB--; }
  const changes = ChangeSet.of({ from, to: endA, insert: after.slice(from, endB) }, before.length);
  const views = draftEditors(draft);
  const bases = views.length ? views.map(view => view.state) : draft.state ? [draft.state] : [];
  const transactions = bases.map(state => state.update({ changes,
    annotations: [Transaction.addToHistory.of(false), batchNavigationMapped.of(true)] }));
  draft.disk = next.disk; draft.text = next.text; draft.changedOnDisk = undefined; draft.saved = false;
  draft.state = transactions[0]?.state;
  mapCodeLocations(workspace, disk.path, changes);
  views.forEach((view, index) => view.dispatch(transactions[index]!));
  return draft;
}
