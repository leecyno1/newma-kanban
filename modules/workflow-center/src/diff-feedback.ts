export interface DiffFeedback {
  side: "old" | "new";
  lines: { number: number; text: string }[];
  comment: string;
}

export function formatDiffFeedback(value: DiffFeedback, path: string, stage: "staged" | "unstaged", project: string) {
  const code = value.lines.map(line => `L${line.number}: ${line.text}`).join("\n");
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) || []).map(run => run.length + 1)));
  return `差异反馈 · 工程 ${JSON.stringify(project)}\n文件 ${JSON.stringify(path)} · ${stage === "staged" ? "已暂存" : "未暂存/未跟踪"} · ${value.side === "old" ? "修改前（旧行号）" : "修改后（新行号）"}\n所选补丁快照；仅包含已展示补丁中的行，不代表当前文件全部内容。\n${fence}\n${code}\n${fence}${value.comment.trim() ? "\n修改意见：\n" + value.comment.trim() : ""}\n\n`;
}

export function formatProposedDiffFeedback(value: DiffFeedback, path: string, project: string) {
  const code = value.lines.map(line => `L${line.number}: ${line.text}`).join("\n");
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) || []).map(run => run.length + 1)));
  return `拟修改反馈 · 工程 ${JSON.stringify(project)}\n文件 ${JSON.stringify(path)} · 审批前拟修改（当时尚未执行） · ${value.side === "old" ? "修改前（旧行号）" : "修改后（新行号）"}\n所选内容是历史拟修改补丁快照，不代表文件当前状态。\n${fence}\n${code}\n${fence}${value.comment.trim() ? "\n修改意见：\n" + value.comment.trim() : ""}\n\n`;
}

export function formatCommitDiffFeedback(value: DiffFeedback, path: string, commitId: string, parentId: string | null | undefined, project: string) {
  const code = value.lines.map(line => `L${line.number}: ${line.text}`).join("\n");
  const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) || []).map(run => run.length + 1)));
  return `历史提交反馈 · 工程 ${JSON.stringify(project)}\n提交 ${commitId}${parentId ? " · 第一父提交 " + parentId : " · 根提交或本地历史边界"}\n文件 ${JSON.stringify(path)} · ${value.side === "old" ? "修改前（父提交旧行号）" : "修改后（该提交新行号）"}\n所选历史补丁快照；不代表当前工作区内容，也不执行回退。\n${fence}\n${code}\n${fence}${value.comment.trim() ? "\n修改意见：\n" + value.comment.trim() : ""}\n\n`;
}
