import type { LocalMessage, SourceLiveTool } from "./local-session-client";

const names: Record<string, string> = {
  bash: "终端", read: "读取文件", edit: "编辑文件", write: "写入文件", glob: "查找文件", grep: "搜索内容",
  webfetch: "读取网页", websearch: "网络搜索", codesearch: "代码搜索", task: "子任务", todowrite: "更新待办",
  question: "提问", skill: "技能", apply_patch: "应用修改", list: "列出文件", other: "其他工具",
};
export const sourceToolStatuses: Record<SourceLiveTool["status"], string> = {
  pending: "等待中", running: "运行中", completed: "已完成", error: "失败", unknown: "状态未知",
};
export function sourceToolName(tool: SourceLiveTool) {
  return tool.name === "other" && tool.label ? tool.label
    : Object.prototype.hasOwnProperty.call(names, tool.name) ? names[tool.name]! : "其他工具";
}
export function sourceToolStatus(tool: SourceLiveTool) {
  return tool.historyDetail && tool.status === "completed" ? "已返回"
    : Object.prototype.hasOwnProperty.call(sourceToolStatuses, tool.status) ? sourceToolStatuses[tool.status] : sourceToolStatuses.unknown;
}

/** Only the already-loaded body and tool summaries; never fetch private tool details. */
export function sourceMessageSearchText(message: Pick<LocalMessage, "text" | "tools">) {
  return [message.text, ...(message.tools || []).map(tool =>
    [tool.name, sourceToolName(tool), tool.path || "", sourceToolStatus(tool)].join("\n"))].join("\n").toLocaleLowerCase();
}
