import type { Workspace } from "./project-editor-drafts";

export function editorTabPaths(workspace: Workspace) {
  // Include the selected path immediately, so even a slow/failed read can be closed.
  const paths = [...workspace.files.keys()];
  if (workspace.selected && !workspace.files.has(workspace.selected)) paths.push(workspace.selected);
  return paths.filter(path => !workspace.hiddenFiles?.has(path));
}

export function openEditorTab(workspace: Workspace, path: string) {
  workspace.hiddenFiles?.delete(path);
  workspace.recentlyClosed = workspace.recentlyClosed?.filter(item => item !== path);
  workspace.selected = path;
}

export function closeEditorTabs(workspace: Workspace, paths: string[]) {
  const visible = editorTabPaths(workspace), closing = new Set(paths.filter(path => visible.includes(path)));
  if (!closing.size) return;
  const hidden = workspace.hiddenFiles ||= new Set();
  for (const path of closing) hidden.add(path);
  // Closing only affects presentation. Keep draft identity, undo and in-flight saves intact.
  const history = (workspace.recentlyClosed || []).filter(path => !closing.has(path));
  history.push(...[...closing].filter(path => path !== workspace.selected));
  if (closing.has(workspace.selected)) history.push(workspace.selected);
  workspace.recentlyClosed = history.slice(-20);
  if (closing.has(workspace.selected)) {
    const index = visible.indexOf(workspace.selected);
    workspace.selected = visible.slice(index + 1).find(path => !closing.has(path))
      || visible.slice(0, index).reverse().find(path => !closing.has(path)) || "";
  }
}

export function forgetEditorTab(workspace: Workspace, path: string) {
  workspace.hiddenFiles?.delete(path);
  workspace.recentlyClosed = workspace.recentlyClosed?.filter(item => item !== path);
}
