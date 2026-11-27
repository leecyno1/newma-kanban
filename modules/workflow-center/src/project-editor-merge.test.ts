import { expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { history, undo, undoDepth } from "@codemirror/commands";
import { Chunk } from "@codemirror/merge";
import { createMergePlan, mergePlanCurrent } from "./project-editor-merge";
import { applyMergePlan, diskChunkChange } from "./project-editor-merge-engine";
import type { FileDraft, Workspace } from "./project-editor-drafts";
import type { ProjectDocument } from "./local-session-client";

const disk = (text: string, modified: string): ProjectDocument => ({ targetId: "project", path: "a.ts", text, modified, size: text.length, newline: "lf", bom: false, editable: true, note: "" });
function fixture() {
  const state = EditorState.create({ doc: "original\n", extensions: [history()] }).update({ changes: { from: 0, to: 9, insert: "mine\n" } }).state;
  const draft: FileDraft = { disk: disk("original\n", "base"), text: "mine\n", state, changedOnDisk: disk("external\n", "external") };
  const workspace: Workspace = { selected: "a.ts", files: new Map([["a.ts", draft]]) };
  return { draft, workspace, plan: createMergePlan(draft)! };
}
it.each([
  ["", "added\n"], ["added\n", ""], ["new", "old"], ["line\nextra\n", "line\n"],
  ["line", "line\n"], ["line\n", "line"], ["one\r\ntwo\r\n", "first\r\nlast"],
])("adopts complete line chunks correctly at EOF: %j versus %j", (source, target) => {
  const a = EditorState.create({ doc: source }); let b = EditorState.create({ doc: target });
  for (let count = 0; count < 20; count++) {
    const chunk = Chunk.build(a.doc, b.doc)[0];
    if (!chunk) break;
    b = b.update({ changes: diskChunkChange(a, b, chunk) }).state;
  }
  expect(b.doc.toString()).toBe(a.doc.toString());
});
it("applies one undoable draft transaction and changes only the expected disk baseline", () => {
  const { draft, workspace, plan } = fixture(); plan.result = "merged\n";
  const before = undoDepth(draft.state!);
  expect(applyMergePlan(workspace, plan)).toBe(true);
  expect(draft.text).toBe("merged\n"); expect(draft.disk).toEqual(plan.disk);
  expect(draft.changedOnDisk).toBeUndefined(); expect(undoDepth(draft.state!)).toBe(before + 1);
  expect(undo({ state: draft.state!, dispatch: tr => { draft.state = tr.state; } })).toBe(true);
  expect(draft.state!.doc.toString()).toBe("mine\n");
});
it("rejects a changed draft, changed baseline, replaced file or newer external version", () => {
  for (const mutate of [
    (draft: FileDraft, _workspace: Workspace) => { draft.text = "newer draft\n"; },
    (draft: FileDraft, _workspace: Workspace) => { draft.disk = disk("changed base\n", "new-base"); },
    (draft: FileDraft, _workspace: Workspace) => { draft.changedOnDisk = disk("new external\n", "later"); },
    (draft: FileDraft, workspace: Workspace) => { workspace.files.set("a.ts", { ...draft }); },
  ]) {
    const { draft, workspace, plan } = fixture(); plan.result = "should not apply"; mutate(draft, workspace);
    expect(mergePlanCurrent(workspace, plan)).toBe(false); expect(applyMergePlan(workspace, plan)).toBe(false);
    expect(draft.text).not.toBe(plan.result); expect(draft.changedOnDisk).toBeTruthy();
  }
});
it("does not apply while saving, awaiting verification, read-only or a file operation is in progress", () => {
  const { draft, workspace, plan } = fixture(); plan.result = "new result";
  draft.saving = true; expect(applyMergePlan(workspace, plan)).toBe(false); draft.saving = false;
  draft.unconfirmed = { text: draft.text, modified: draft.disk.modified }; expect(applyMergePlan(workspace, plan)).toBe(false); draft.unconfirmed = undefined;
  draft.changedOnDisk!.editable = false; expect(applyMergePlan(workspace, plan)).toBe(false); draft.changedOnDisk!.editable = true;
  workspace.operation = { kind: "create", path: "other.ts", status: "submitting" }; expect(applyMergePlan(workspace, plan)).toBe(false);
  expect(draft.text).toBe("mine\n"); expect(draft.disk.modified).toBe("base");
});
