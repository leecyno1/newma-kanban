import { expect, it } from "vitest";
import { sourceMessageSearchText, sourceToolName, sourceToolStatus } from "./source-message-search";

it("indexes body, visible tool names, canonical names, literal paths and observed status", () => {
  const message = { text: "原始需求", tools: [{ id: "private-step-id", name: "edit", path: "src/[X]+.TS", status: "completed" as const, historyDetail: true }] };
  const text = sourceMessageSearchText(message);
  for (const term of ["原始需求", "edit", "编辑文件", "src/[x]+.ts", "已返回"]) expect(text.includes(term)).toBe(true);
  expect(text.includes("private-step-id")).toBe(false);
  expect(sourceToolStatus(message.tools[0]!)).toBe("已返回");
});

it("uses the same labels as the renderer and never treats object prototype names as tools", () => {
  const custom = { id: "one", name: "other", label: "mcp_public_lookup", status: "error" as const, historyDetail: true };
  expect(sourceToolName(custom)).toBe("mcp_public_lookup");
  expect(sourceToolName({ ...custom, historyDetail: false, detailAvailable: true })).toBe("mcp_public_lookup");
  expect(sourceMessageSearchText({ text: "", tools: [{ ...custom, historyDetail: false }] })).toContain("mcp_public_lookup");
  expect(sourceMessageSearchText({ text: "", tools: [custom] })).toContain("失败");
  expect(sourceToolName({ ...custom, name: "constructor" })).toBe("其他工具");
  expect(sourceMessageSearchText({ text: "正文" })).toBe("正文");
});
