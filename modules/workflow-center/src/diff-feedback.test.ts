import { expect, it } from "vitest";
import { formatCommitDiffFeedback } from "./diff-feedback";

it("labels historical line snapshots without implying working-tree changes or a checkout", () => {
  const text = formatCommitDiffFeedback({ side: "new", lines: [{ number: 8, text: "const value = `literal`;" }], comment: "  改善命名  " },
    "src/中文 name.ts", "a".repeat(40), "b".repeat(40), "工程名");
  expect(text).toContain('文件 "src/中文 name.ts"'); expect(text).toContain("该提交新行号");
  expect(text).toContain("L8: const value = `literal`;"); expect(text).toContain("修改意见：\n改善命名");
  expect(text).toContain("第一父提交 " + "b".repeat(40)); expect(text).toContain("不代表当前工作区内容，也不执行回退");
  expect(text).not.toContain("未暂存");
});

it("uses a safe fence for selected code and identifies the local history boundary", () => {
  const text = formatCommitDiffFeedback({ side: "old", lines: [{ number: 2, text: "````" }], comment: "" }, "removed.md", "a".repeat(40), null, "repo");
  expect(text).toContain("`````\nL2: ````\n`````"); expect(text).toContain("根提交或本地历史边界");
  expect(text).toContain("父提交旧行号"); expect(text).not.toContain("修改意见：");
});
