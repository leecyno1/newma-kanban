import { expect, it, vi } from "vitest";
import { cacheMergePlan, createMergePlan, mergePlanCurrent, pendingMergePlan } from "./project-editor-merge";
import type { FileDraft, Workspace } from "./project-editor-drafts";
import type { ProjectDocument } from "./local-session-client";

// Normal conversation startup uses these helpers before any editor is opened.
vi.mock("@codemirror/state", () => { throw new Error("Merge planning eagerly loaded the editor state"); });
vi.mock("@codemirror/commands", () => { throw new Error("Merge planning eagerly loaded editor commands"); });
vi.mock("@codemirror/merge", () => { throw new Error("Merge planning eagerly loaded the merge engine"); });

it("retains and validates a pending merge without loading the editor engine", () => {
  const disk = (text: string, modified: string): ProjectDocument => ({ targetId: "sample", path: "entry.ts", text, modified,
    size: text.length, newline: "lf", bom: false, editable: true, note: "" });
  const draft: FileDraft = { disk: disk("base", "base"), text: "my draft", changedOnDisk: disk("external", "external") };
  const workspace: Workspace = { selected: "entry.ts", files: new Map([["entry.ts", draft]]) };
  const plan = createMergePlan(draft)!;
  cacheMergePlan(draft, plan);
  expect(pendingMergePlan(draft)).toBe(plan);
  expect(mergePlanCurrent(workspace, plan)).toBe(true);
  expect(draft.text).toBe("my draft");
  draft.changedOnDisk = disk("newer external", "later");
  expect(mergePlanCurrent(workspace, plan)).toBe(false);
  expect(pendingMergePlan(draft)?.result).toBe("my draft");
  cacheMergePlan(draft);
  expect(pendingMergePlan(draft)).toBeUndefined();
});
