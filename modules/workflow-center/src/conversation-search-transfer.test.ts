import { expect, it } from "vitest";
import type { BoardTask } from "./local-session-client";
import { matchesSearchTransfer, searchTransfer } from "./conversation-search-transfer";

it("keeps a one-time search handoff bound to the client, account, task and original history", () => {
  let scope = "account-a";
  const client = { draftScope: () => scope }, otherClient = { draftScope: () => scope };
  const task = { id: "task-a", sessionId: "codex:a", nativeSource: undefined } as BoardTask;
  const transfer = searchTransfer(client, task, "needle", "runs", { kind: "message", key: "source:item" });
  expect(matchesSearchTransfer(client, task, transfer)).toBe(true);
  expect(matchesSearchTransfer(otherClient, task, transfer)).toBe(false);
  expect(matchesSearchTransfer(client, { ...task, id: "task-b" }, transfer)).toBe(false);
  expect(matchesSearchTransfer(client, { ...task, sessionId: "codex:b" }, transfer)).toBe(false);
  scope = "account-b";
  expect(matchesSearchTransfer(client, task, transfer)).toBe(false);

  scope = "account-a";
  const adopted = { ...task, sessionId: null, nativeSource: { sessionId: "codex:a", threadId: "a", targetId: "project",
    tool: "codex", confirmedAt: "", historyBoundary: "before-1" } } as BoardTask;
  const adoptedTransfer = searchTransfer(client, adopted, "needle", "source");
  expect(matchesSearchTransfer(client, adopted, adoptedTransfer)).toBe(true);
  expect(matchesSearchTransfer(client, { ...adopted, nativeSource: { ...adopted.nativeSource!, historyBoundary: "before-2" } }, adoptedTransfer)).toBe(false);
});
