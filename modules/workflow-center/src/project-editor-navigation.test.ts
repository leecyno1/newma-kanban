import { expect, it } from "vitest";
import { ChangeSet } from "@codemirror/state";
import type { Workspace } from "./project-editor-drafts";
import { mapCodeLocations, rememberCodeLocation, travelCodeLocation } from "./project-editor-navigation";

function workspace(): Workspace {
  return { selected: "one.ts", files: new Map(["one.ts", "two.ts"].map(path => [path, {
    disk: { targetId: "test", path, text: "abcdef", modified: "1", size: 6, editable: true, newline: "lf", bom: false, note: "" },
    text: "abcdef", selection: { anchor: 2, head: 4 },
  }])) };
}
it("deduplicates origins, branches history and keeps independent workspaces separate", () => {
  const first = workspace(), second = workspace();
  rememberCodeLocation(first); rememberCodeLocation(first);
  expect(first.navigation?.back).toHaveLength(1);
  first.selected = "two.ts";
  expect(travelCodeLocation(first, -1)?.path).toBe("one.ts");
  expect(first.navigation?.forward).toHaveLength(1);
  first.selected = "one.ts"; rememberCodeLocation(first);
  expect(first.navigation?.forward).toHaveLength(0);
  expect(second.navigation).toBeUndefined();
});
it("maps selections through edits and skips removed buffers, with bounded history", () => {
  const state = workspace(); rememberCodeLocation(state);
  mapCodeLocations(state, "one.ts", ChangeSet.of({ from: 0, insert: "new\n" }, 6));
  expect(state.navigation?.back[0]).toEqual({ path: "one.ts", anchor: 6, head: 8 });
  state.selected = "two.ts";
  state.files.delete("one.ts"); expect(travelCodeLocation(state, -1)).toBeUndefined();
  for (let index = 0; index < 80; index++) {
    state.files.get("two.ts")!.selection = { anchor: index, head: index }; rememberCodeLocation(state);
  }
  expect(state.navigation?.back).toHaveLength(50);
});
