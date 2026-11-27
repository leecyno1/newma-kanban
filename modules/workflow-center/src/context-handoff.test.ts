import { describe, expect, it } from "vitest";
import { handoffSource, handoffText } from "./context-handoff";
import type { BoardRun } from "./local-session-client";

const run: BoardRun = { id: "source", taskId: "task", status: "completed", gatewayTaskId: null, error: "", startedAt: "2026-10-30T00:00:00Z", completedAt: null,
  title: "测试任务", description: "原始说明", answer: "已检查入口", request: { requestId: "source", revision: 1, targetId: "project", adapter: "codex-native", model: "", text: "本轮需求" } };

describe("explicit text handoff", () => {
  it("offers another Agent or directory but not an ordinary model change in the same scope", () => {
    expect(handoffSource([run], "claude-native", "project", run)).toBe(run);
    expect(handoffSource([run], "codex-native", "other", run)).toBe(run);
    expect(handoffSource([run], "codex-native", "project", run)).toBeUndefined();
  });
  it("does not substitute old results for an active, unknown or not-yet-loaded round", () => {
    for (const status of ["running", "queued", "unconfirmed", "submitting"] as const) {
      const current = { ...run, id: "new", status };
      expect(handoffSource([current, run], "claude-native", "project", current)).toBeUndefined();
    }
    expect(handoffSource([run], "claude-native", "project", { ...run, id: "new" })).toBeUndefined();
  });
  it("skips a completed compaction rather than presenting its receipt as the preceding answer", () => {
    const compact = { ...run, id: "compact", request: { ...run.request, operation: "compact" as const } };
    expect(handoffSource([compact, run], "claude-native", "project", compact)).toBe(run);
  });
  it("carries visible text and delivered follow-ups only, never configuration or attachments", () => {
    const input = { requestId: "input", expectedTurnId: "turn", text: "补充要求", createdAt: "now", error: "", status: "delivered" as const };
    const source = { ...run, inputs: { sent: input, waiting: { ...input, status: "queued" as const, text: "未执行的要求" } },
      request: { ...run.request, attachmentIds: ["private-attachment"], mcpServers: ["private-server"], skillIds: ["private-skill"] } };
    const text = handoffText(source, "Codex", "工程甲");
    expect(text).toContain("原始说明"); expect(text).toContain("本轮需求"); expect(text).toContain("补充要求"); expect(text).toContain("已检查入口");
    expect(text).toContain("未纳入本交接"); expect(text).not.toContain("未执行的要求"); expect(text).not.toContain("private-");
  });
  it("bounds long previews with explicit omissions and keeps the end of the answer", () => {
    const text = handoffText({ ...run, description: "d".repeat(9000), request: { ...run.request, text: "q".repeat(16000) }, answer: "a".repeat(30000) + "下一步结论" }, "Codex", "工程甲");
    expect(text.length).toBeLessThan(15000); expect(text).toContain("中段已省略"); expect(text).toContain("下一步结论");
  });
  it("labels interrupted and missing answers without implying no work happened", () => {
    const text = handoffText({ ...run, status: "cancelled", answer: "" }, "Codex", "工程甲");
    expect(text).toContain("不代表没有执行或修改"); expect(text).toContain("未正常完成");
  });
});
