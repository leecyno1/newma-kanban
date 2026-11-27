import { EditorState, Text, Transaction } from "@codemirror/state";
import { history, isolateHistory } from "@codemirror/commands";
import { batchNavigationMapped, draftEditors } from "./draft-editors";
import { mapCodeLocations } from "./project-editor-navigation";
import type { FileDraft, Workspace } from "./project-editor-drafts";
import type { TextFileChange } from "./project-text-change";

/** Validate every buffer/view before one synchronous, local-only commit. */
export function applyDraftBatch(workspace: Workspace, files: TextFileChange[], beforeCommit?: () => void) {
  if (workspace.operation || workspace.saveBatch?.running || [...workspace.files.values()].some(draft => draft.saving))
    throw new Error("工程有文件操作进行中，整批草稿未应用");
  if (new Set(files.map(file => file.path)).size !== files.length) throw new Error("批量修改包含重复文件，整批未应用");
  const plans = files.map(file => {
    const draft: FileDraft = workspace.files.get(file.path) || { disk: file.disk, text: file.before };
    if (!draft.disk.editable || draft.restored || draft.unconfirmed || draft.changedOnDisk || draft.saving
      || draft.text !== file.before || draft.disk.modified !== file.disk.modified || draft.disk.text !== file.disk.text)
      throw new Error("草稿、磁盘基线或编辑权限已变化，整批未应用");
    const views = draftEditors(draft), bases = views.length ? views.map(view => view.state)
      : [draft.state || EditorState.create({ doc: file.before, extensions: [history()] })];
    const transactions = bases.map(base => {
      if (base.doc.toString() !== file.before || base.readOnly) throw new Error("编辑器版本或权限已变化，整批未应用");
      return base.update({ changes: file.changes, annotations: [Transaction.userEvent.of("input.batch"), isolateHistory.of("full"), batchNavigationMapped.of(true)] });
    });
    return { file, draft, views, transactions };
  });
  beforeCommit?.();
  for (const { file, draft, transactions } of plans) {
    draft.text = file.after; draft.state = transactions[0]!.state; draft.saved = false; draft.error = "";
    workspace.files.set(file.path, draft); mapCodeLocations(workspace, file.path, file.changes);
  }
  for (const { views, transactions } of plans) views.forEach((view, index) => view.dispatch(transactions[index]!));
  workspace.persist?.(true); workspace.listeners?.forEach(listener => listener(false));
}

export function undoDraftBatch(workspace: Workspace, files: TextFileChange[], beforeCommit?: () => void) {
  applyDraftBatch(workspace, files.map(file => ({ ...file, before: file.after, after: file.before,
    changes: file.changes.invert(Text.of(file.before.split("\n"))) })), beforeCommit);
}
