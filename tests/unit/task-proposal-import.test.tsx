// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LocalSessionError, type BoardTask, type createLocalSessionClient } from "../../modules/workflow-center/src/local-session-client";
import { TaskProposalImport } from "../../modules/workflow-center/src/TaskProposalImport";
import { previewProposal } from "../../modules/workflow-center/src/task-edit-proposal";

afterEach(cleanup);
const row: BoardTask = { id: "fixture-card", revision: 3, sessionId: null, session: null, description: "原需求", title: "测试", project: "保留",
  tool: "codex", model: "", lane: "todo", disposition: "active", previousDisposition: "active", source: "manual",
  createdAt: "", updatedAt: "", manualLane: false, running: false };
const proposal = { kind: "kanban.task.edit.v1", boardId: "fixture-board", taskId: row.id, revision: 3, changes: { description: "新需求" } };
const saved = { ...row, ...proposal.changes, revision: 4 };

function setup() {
  const client = { draftScope: vi.fn(() => proposal.boardId), task: vi.fn().mockResolvedValue(row), editTask: vi.fn().mockResolvedValue(saved) };
  const verified = vi.fn();
  const view = render(<TaskProposalImport client={client as unknown as ReturnType<typeof createLocalSessionClient>} task={row}
    available close={() => view.unmount()} verified={verified} />);
  fireEvent.input(screen.getByRole("textbox"), { target: { value: JSON.stringify(proposal) } });
  fireEvent.click(screen.getByText("预览变更"));
  expect(screen.getByText("原需求")).toBeTruthy();
  expect(screen.getByText("新需求")).toBeTruthy();
  expect(client.task).not.toHaveBeenCalled();
  expect(client.editTask).not.toHaveBeenCalled();
  return { ...client, verified, view };
}
const confirm = () => fireEvent.click(screen.getByText("确认写入当前任务"));

it("checks the selected task, writes once and independently reads back all editable fields", async () => {
  const api = setup();
  api.task.mockResolvedValueOnce(row).mockResolvedValueOnce(saved);
  const button = screen.getByText("确认写入当前任务");
  act(() => { button.click(); button.click(); });
  expect(await screen.findByText(/已回读当前任务/)).toBeTruthy();
  expect(api.editTask).toHaveBeenCalledExactlyOnceWith({ id: row.id, revision: 3, title: row.title, project: row.project,
    tool: row.tool, model: row.model, description: saved.description }, expect.any(AbortSignal));
  expect(api.task).toHaveBeenCalledTimes(2);
  expect(api.verified).toHaveBeenCalledWith(saved);
});
it("discards a preview on cancel", () => {
  const api = setup();
  fireEvent.click(screen.getByText("取消导入"));
  expect(api.task).not.toHaveBeenCalled();
  expect(api.editTask).not.toHaveBeenCalled();
});

it("cancels during the pre-write read", async () => {
  const api = setup();
  let resolve!: (task: BoardTask) => void;
  api.task.mockReturnValueOnce(new Promise<BoardTask>(done => { resolve = done; }));
  confirm(); fireEvent.click(screen.getByText("取消导入"));
  await act(async () => resolve(row));
  expect(api.editTask).not.toHaveBeenCalled();
});

it.each([["revision", { revision: 4 }], ["identity", { id: "another-card" }], ["unknown", { running: undefined }],
  ["running", { running: true }], ["archive", { disposition: "archive" }], ["native", { source: "session" }],
  ["unconfirmed", { currentRun: { status: "unconfirmed" } }]])("refuses %s in the fresh read", async (_, change) => {
  const api = setup();
  api.task.mockResolvedValue({ ...row, ...change as object }); confirm();
  await screen.findByRole("alert");
  expect(api.editTask).not.toHaveBeenCalled();
  expect(api.verified).not.toHaveBeenCalled();
});

it("abandons preflight when the task database switches", async () => {
  const api = setup();
  let resolve!: (task: BoardTask) => void;
  api.task.mockReturnValueOnce(new Promise<BoardTask>(done => { resolve = done; }));
  confirm(); api.draftScope.mockReturnValue("other-board");
  await act(async () => resolve(row));
  expect(api.editTask).not.toHaveBeenCalled();
});

it.each([401, 403, 409])("surfaces a rejected write (%s) without replay", async status => {
  const api = setup();
  api.editTask.mockRejectedValue(new LocalSessionError("版本冲突", status)); confirm();
  expect((await screen.findByRole("alert")).textContent).toContain(status === 409 ? "版本冲突" : "无权");
  expect(api.task).toHaveBeenCalledTimes(1);
  expect(api.editTask).toHaveBeenCalledTimes(1);
  expect(api.verified).not.toHaveBeenCalled();
});

it.each(["lost response", "read denied", "wrong readback", "malformed receipt"])("recovers %s using only GET", async failure => {
  const api = setup();
  if (failure === "lost response") api.editTask.mockRejectedValue(new Error("连接中断"));
  if (failure === "read denied") api.task.mockResolvedValueOnce(row).mockRejectedValueOnce(new LocalSessionError("拒绝读取", 403));
  if (failure === "wrong readback") api.task.mockResolvedValueOnce(row).mockResolvedValueOnce({ ...saved, project: "错误" });
  if (failure === "malformed receipt") api.editTask.mockResolvedValueOnce({ ...saved, id: "another-card" });
  confirm();
  await screen.findByText(/写入结果待核验/);
  expect(api.verified).not.toHaveBeenCalled();
  expect(screen.queryByText("确认写入当前任务")).toBeNull();
  api.task.mockResolvedValueOnce(saved);
  fireEvent.click(screen.getByText("仅回读核验"));
  await screen.findByText(/已回读当前任务/);
  expect(api.editTask).toHaveBeenCalledTimes(1);
  expect(api.verified).toHaveBeenCalledWith(saved);
});

it.each([{ boardId: "another" }, { taskId: "another" }, { revision: "3" }, { kind: "future.v2" },
  { extra: true }, { changes: { lane: "done" } }, { changes: { description: 42 } }, { changes: { title: "   " } },
  { changes: { description: "a".repeat(16001) } }, { changes: { tool: "constructor" } }, { changes: {} }])(
  "rejects an invalid envelope or field", override => {
    expect(() => previewProposal(JSON.stringify({ ...proposal, ...override }), row, proposal.boardId)).toThrow();
  });

it("accepts an entire fenced Agent response and previews normalized text", () => {
  const raw = JSON.stringify({ ...proposal, changes: { description: "  第一行\n第二行 ", model: "模型" } });
  const result = previewProposal(["```json", raw, "```"].join("\n"), row, proposal.boardId);
  expect(result.differences).toEqual([{ field: "description", before: row.description, after: "第一行\n第二行" },
    { field: "model", before: "", after: "模型" }]);
});
