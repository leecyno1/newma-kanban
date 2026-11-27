import type { ChangeDesc } from "@codemirror/state";
import type { Workspace } from "./project-editor-drafts";

export type CodeLocation = { path: string; anchor: number; head: number };
export type CodeNavigation = { back: CodeLocation[]; forward: CodeLocation[] };
const LIMIT = 50;

function currentLocation(workspace: Workspace): CodeLocation | undefined {
  const draft = workspace.files.get(workspace.selected);
  if (!draft) return;
  const selection = draft.state?.selection.main || draft.selection;
  return { path: workspace.selected, anchor: selection?.anchor || 0, head: selection?.head || 0 };
}
function push(stack: CodeLocation[], location: CodeLocation) {
  const last = stack.at(-1);
  if (last?.path === location.path && last.anchor === location.anchor && last.head === location.head) return;
  stack.push(location);
  if (stack.length > LIMIT) stack.shift();
}
export function rememberCodeLocation(workspace: Workspace) {
  const location = currentLocation(workspace);
  if (!location) return;
  const navigation = workspace.navigation ||= { back: [], forward: [] };
  push(navigation.back, location);
  navigation.forward = [];
}
export function travelCodeLocation(workspace: Workspace, step: -1 | 1) {
  const navigation = workspace.navigation;
  if (!navigation) return;
  const source = step === -1 ? navigation.back : navigation.forward;
  let destination: CodeLocation | undefined;
  // Renamed/discarded buffers are not silently reopened at a stale path.
  while ((destination = source.pop())) if (workspace.files.has(destination.path)) break;
  if (!destination) return;
  const current = currentLocation(workspace);
  if (current) push(step === -1 ? navigation.forward : navigation.back, current);
  return { ...destination };
}
export function mapCodeLocations(workspace: Workspace, path: string, changes: ChangeDesc) {
  const draft = workspace.files.get(path);
  if (draft?.scroll) draft.scroll = draft.scroll.map(changes);
  const navigation = workspace.navigation;
  if (!navigation) return;
  for (const location of [...navigation.back, ...navigation.forward]) {
    if (location.path !== path) continue;
    location.anchor = changes.mapPos(Math.min(location.anchor, changes.length));
    location.head = changes.mapPos(Math.min(location.head, changes.length));
  }
}
