import { afterEach, expect, it, vi } from "vitest";
import { undo } from "@codemirror/commands";
import type { ProjectDocument, ProjectTextResults, createLocalSessionClient } from "./local-session-client";
import type { Workspace } from "./project-editor-drafts";
import { literalFileReplacement, ProjectReplace } from "./project-replace";

afterEach(() => vi.useRealTimers());
function document(path: string, text: string): ProjectDocument { return { targetId: "sample", path, text, modified: "v1", editable: true, size: text.length, newline: "lf", bom: false, note: "" }; }
function setup() {
  const documents = new Map([["a.py", document("a.py", "🐱 Foo.bar[1] foo.bar[1]\n")], ["b.md", document("b.md", "foo.bar[1]\n")]]);
  const workspace: Workspace = { selected: "a.py", files: new Map([["a.py", { disk: documents.get("a.py")!, text: documents.get("a.py")!.text + "# keep draft\n" }]]) };
  const read = vi.fn(async (_task, _target, path: string, _signal?) => documents.get(path)!);
  const api = { projectDocument: read } as unknown as ReturnType<typeof createLocalSessionClient>;
  let allowed = true;
  const controller = new ProjectReplace(api, "task", "sample", workspace, () => allowed, vi.fn());
  const result: ProjectTextResults = { matches: [...documents.keys()].map(path => ({ path, line: 1, column: 1, matchText: "foo.bar[1]", preview: "", matchStart: 0, matchEnd: 10 })), stopped: null };
  const preview = () => controller.preview(result, true, "foo.bar[1]", "$&", false);
  return { documents, workspace, controller, result, read, preview, revoke: () => { allowed = false; } };
}

it("plans literal, case-sensitive and empty replacements with UTF-16 offsets, not regex interpolation", () => {
  const disk = document("a.py", "🐱 Foo.bar[1] foo.bar[1]\n");
  const value = literalFileReplacement(disk, disk.text, "foo.bar[1]", "$&", false);
  expect(value.count).toBe(2); expect(value.after).toBe("🐱 $& $&\n"); expect(value.diff).toContain("+🐱 $& $&");
  expect(literalFileReplacement(disk, disk.text, "foo.bar[1]", "", true).after).toBe("🐱 Foo.bar[1] \n");
  expect(literalFileReplacement(disk, disk.text, "foo.bar[1]", "foo.bar[1]", true).count).toBe(0);
  expect(() => literalFileReplacement(disk, "a".repeat(2001), "a", "b", true)).toThrow("2000");
});

it("previews without opening files, then applies and undoes opened/unopened drafts without saving", async () => {
  const { controller, workspace, preview, read } = setup(), before = workspace.files.get("a.py")!.text;
  await preview(); expect(controller.state?.phase).toBe("preview"); expect(workspace.files.size).toBe(1);
  expect(workspace.files.get("a.py")!.text).toBe(before);
  expect(controller.state?.files.map(file => file.count)).toEqual([2, 1]);
  await controller.apply(); expect(controller.state?.phase).toBe("applied");
  expect(workspace.files.get("a.py")!.text).toBe("🐱 $& $&\n# keep draft\n");
  expect(workspace.files.get("b.md")!.text).toBe("$&\n"); expect(read).toHaveBeenCalledTimes(4);
  controller.undo(); expect(controller.state).toBeUndefined();
  expect(workspace.files.get("a.py")!.text).toBe(before); expect(workspace.files.get("b.md")!.text).toBe("foo.bar[1]\n");
});

it("keeps per-file undo history for unopened files and refuses a partial batch undo", async () => {
  const { controller, workspace, preview } = setup(); await preview(); await controller.apply();
  const draft = workspace.files.get("b.md")!;
  const target = { state: draft.state!, dispatch: (transaction: any) => { draft.state = transaction.state; draft.text = transaction.state.doc.toString(); } };
  expect(undo(target)).toBe(true); expect(draft.text).toBe("foo.bar[1]\n");
  controller.undo(); expect(controller.state?.error).toContain("未整批撤销");
  expect(workspace.files.get("a.py")!.text).toContain("$&");
});

it("rejects incomplete searches and oversized file sets before reading anything", async () => {
  const { controller, result, workspace, read } = setup();
  await controller.preview({ ...result, stopped: "limit" }, true, "foo", "bar", true);
  expect(controller.state?.error).toContain("完整"); expect(read).not.toHaveBeenCalled();
  result.matches = Array.from({ length: 81 }, (_, index) => ({ ...result.matches[0]!, path: `${index}.py` }));
  await controller.preview(result, true, "foo", "bar", true);
  expect(controller.state?.error).toContain("80"); expect(read).not.toHaveBeenCalled(); expect(workspace.files.size).toBe(1);
});

it("rejects changed disk or draft versions as a whole, including changes during confirmation", async () => {
  for (const mode of ["disk", "draft", "readonly"] as const) {
    const { controller, workspace, documents, preview, read, revoke } = setup(); await preview();
    const before = workspace.files.get("a.py")!.text;
    if (mode === "disk") documents.set("b.md", { ...documents.get("b.md")!, modified: "v2" });
    else {
      const readNormally = read.getMockImplementation()!;
      read.mockImplementationOnce(async (...args) => { if (mode === "draft") workspace.files.get("a.py")!.text += "new input"; else revoke(); return readNormally(...args); });
    }
    await controller.apply(); expect(controller.state?.phase).toBe("stale");
    expect(workspace.files.size).toBe(1); expect(workspace.files.get("a.py")!.text).toBe(before + (mode === "draft" ? "new input" : ""));
  }
});

it("cancels pending reads, times out visibly and ignores late responses without applying", async () => {
  vi.useFakeTimers();
  for (const timeout of [false, true]) {
    const { controller, workspace, documents, preview, read } = setup();
    let finish!: (value: ProjectDocument) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = preview();
    if (timeout) { vi.advanceTimersByTime(20000); expect(controller.state?.error).toContain("超时"); }
    else { controller.cancel(); expect(controller.state).toBeUndefined(); }
    expect(read.mock.calls[0]![3].aborted).toBe(true);
    finish(documents.get("a.py")!); await pending;
    expect(workspace.files.size).toBe(1); expect(workspace.files.get("a.py")!.text).toContain("Foo.bar[1]");
    expect(controller.state?.phase).not.toBe("preview");
  }
  expect(vi.getTimerCount()).toBe(0);
});
