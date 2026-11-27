import { expect, it, vi } from "vitest";
import { confirmedRunInTask } from "./run-sync";
import type { BoardRun, BoardTask, createLocalSessionClient } from "./local-session-client";

function fixture() {
  const original = { id: "first", taskId: "card", status: "completed", request: { revision: 4 } } as BoardRun;
  const task = { id: "card", currentRun: { id: "later", taskId: "card", request: { revision: 8 } } } as BoardTask;
  const taskRun = vi.fn(async () => original);
  const client = { taskRun } as unknown as ReturnType<typeof createLocalSessionClient>;
  return { original, task, taskRun, client };
}

it("accepts the exact current run without another read", async () => {
  const { original, task, taskRun, client } = fixture();
  expect(await confirmedRunInTask(client, { ...task, currentRun: original }, "first")).toBe(true);
  expect(taskRun).not.toHaveBeenCalled();
});

it("accepts a verified terminal run only when the card shows a newer revision", async () => {
  const { task, taskRun, client } = fixture();
  expect(await confirmedRunInTask(client, task, "first")).toBe(true);
  expect(taskRun).toHaveBeenCalledWith("card", "first");
});

it.each(["wrong-task", "wrong-run", "unfinished", "same-revision", "older-revision", "missing-revision"])("keeps sync protection for %s", async reason => {
  const { original, task, taskRun, client } = fixture();
  if (reason === "wrong-task") original.taskId = "other";
  if (reason === "wrong-run") original.id = "other";
  if (reason === "unfinished") original.status = "unconfirmed";
  if (reason === "same-revision") task.currentRun!.request.revision = 4;
  if (reason === "older-revision") task.currentRun!.request.revision = 3;
  if (reason === "missing-revision") task.currentRun!.request.revision = undefined as unknown as number;
  expect(await confirmedRunInTask(client, task, "first")).toBe(false);
  expect(taskRun).toHaveBeenCalledTimes(1);
});
