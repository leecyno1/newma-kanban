import { Annotation } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { FileDraft } from "./project-editor-drafts";

const editors = new WeakMap<FileDraft, Set<EditorView>>();
/** Batch edits map shared navigation once, not once per visible editor. */
export const batchNavigationMapped = Annotation.define<boolean>();
export function registerDraftEditor(draft: FileDraft, view: EditorView) {
  let views = editors.get(draft);
  if (!views) { views = new Set(); editors.set(draft, views); }
  views.add(view);
  return () => { views.delete(view); if (!views.size) editors.delete(draft); };
}
export function draftEditors(draft: FileDraft) { return [...(editors.get(draft) || [])]; }
