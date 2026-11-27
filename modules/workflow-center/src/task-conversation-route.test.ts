import { expect, it } from "vitest";
import { conversationTaskId, taskConversationUrl, conversationHistoryLocation, parseHistoryLocation } from "./task-conversation-route";

it("uses a task identity, not a provider session id or prompt", () => {
  expect(conversationTaskId("#task=task-12345")).toBe("task-12345");
  expect(conversationTaskId("#task=codex%3Aoriginal")).toBe("");
  expect(conversationTaskId("#task=../private")).toBe("");
  expect(conversationTaskId("#task=" + "a".repeat(101))).toBe("");
});

it("builds a dedicated view without copying old query context", () => {
  const url = new URL(taskConversationUrl("task-12345", "http://127.0.0.1:18967/mod-runtime/workflow-center/?other=old#ignored"));
  expect(url.origin).toBe("http://127.0.0.1:18967");
  expect(url.pathname).toBe("/mod-runtime/workflow-center/");
  expect(url.search).toBe("?workspace=sessions&source=local&view=conversation");
  expect(url.hash).toBe("#task=task-12345");
  expect(() => taskConversationUrl("codex:1", url.href)).toThrow("无效任务");
});

it("parses only a saved run/anchor location, not prompts, credentials or provider thread IDs", () => {
  expect(conversationHistoryLocation("#task=task-12345&run=saved-run-123&anchor=child%3A%5B%22tool%22%2C%22message%22%5D"))
    .toEqual({ runId: "saved-run-123", anchor: 'child:["tool","message"]' });
  for (const value of [{ runId: "native:thread", anchor: "text:a" }, { runId: "saved-run-123", anchor: "" },
    { runId: "saved-run-123", anchor: "text:a", query: "private" }, { runId: "saved-run-123", anchor: "x".repeat(2049) }])
    expect(parseHistoryLocation(value)).toBeUndefined();
  expect(conversationHistoryLocation("#run=saved-run-123&anchor=text%3Aa%00")).toBeUndefined();
});
