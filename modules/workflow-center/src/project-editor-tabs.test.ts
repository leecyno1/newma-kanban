import { expect, it } from "vitest";
import type { Workspace } from "./project-editor-drafts";
import { closeEditorTabs, editorTabPaths, forgetEditorTab, openEditorTab } from "./project-editor-tabs";

function workspace(count = 3): Workspace {
  return { selected: "1.txt", files: new Map(Array.from({ length: count }, (_, i) => {
    const path = `${i}.txt`;
    return [path, { disk: { path, targetId: "sample", text: "disk", modified: "1:4", size: 4, editable: true, newline: "lf", bom: false, note: "" }, text: "draft" }];
  })) };
}

it("chooses the right then left neighbour without removing buffers or changing unrelated selection", () => {
  const state = workspace(), original = state.files.get("1.txt");
  closeEditorTabs(state, ["missing.txt"]); expect(state.selected).toBe("1.txt");
  closeEditorTabs(state, ["1.txt"]); expect(state.selected).toBe("2.txt");
  expect(state.files.get("1.txt")).toBe(original);
  closeEditorTabs(state, ["2.txt"]); expect(state.selected).toBe("0.txt");
  closeEditorTabs(state, ["0.txt"]); expect(state.selected).toBe(""); expect(editorTabPaths(state)).toEqual([]);
  expect(state.recentlyClosed).toEqual(["1.txt", "2.txt", "0.txt"]);
  openEditorTab(state, "1.txt"); expect(editorTabPaths(state)).toEqual(["1.txt"]);
  expect(state.recentlyClosed).toEqual(["2.txt", "0.txt"]);
});

it("limits recent history without resurrecting older hidden drafts, which remain explicitly reopenable", () => {
  const state = workspace(25);
  closeEditorTabs(state, editorTabPaths(state));
  expect(state.recentlyClosed).toHaveLength(20); expect(state.recentlyClosed?.at(-1)).toBe("1.txt");
  expect(editorTabPaths(state)).toEqual([]); expect(state.hiddenFiles?.size).toBe(25); expect(state.files.size).toBe(25);
  openEditorTab(state, "0.txt"); expect(editorTabPaths(state)).toEqual(["0.txt"]);
  expect(state.files.get("0.txt")?.text).toBe("draft");
});

it("allows closing a loading path and removes a renamed path from both closed sets", () => {
  const state = workspace(); openEditorTab(state, "loading.ts");
  expect(editorTabPaths(state)).toContain("loading.ts");
  closeEditorTabs(state, ["loading.ts"]); expect(state.selected).toBe("2.txt");
  forgetEditorTab(state, "loading.ts");
  expect(state.hiddenFiles?.has("loading.ts")).toBe(false); expect(state.recentlyClosed).not.toContain("loading.ts");
});
