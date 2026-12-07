// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StatuslineHistoryPage } from "../../modules/workflow-center/src/StatuslineHistoryPage";
import type { StatuslineHistory } from "../../modules/workflow-center/src/local-session-client";

const connection = vi.hoisted(() => ({ connect: vi.fn(), statuslineHistory: vi.fn() }));
vi.mock("../../modules/workflow-center/src/local-session-client", () => ({ createLocalSessionClient: () => connection }));

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  window.history.replaceState({}, "", "/");
});

function page(title: string): StatuslineHistory {
  return { title, toolName: "Codex", messages: [{ role: "user", text: title + " history" }], nextCursor: null, historyNote: "" };
}

it("requires local connection again after changing the link and discards the previous receipt", async () => {
  const session = "144167fa-1822-477c-8584-dd8ec32709c5";
  const hash = (scope: string) => `#tool=codex&session=${session}&scope=${scope.repeat(64)}`;
  let releaseOld!: (value: StatuslineHistory) => void;
  connection.statuslineHistory.mockResolvedValueOnce(page("original"))
    .mockReturnValueOnce(new Promise<StatuslineHistory>(resolve => { releaseOld = resolve; }))
    .mockResolvedValueOnce(page("current"));
  window.history.replaceState({}, "", hash("a"));
  render(<StatuslineHistoryPage />);
  expect(connection.connect).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("original history");
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(connection.statuslineHistory).toHaveBeenCalledTimes(2));
  act(() => {
    window.history.replaceState({}, "", hash("b"));
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  expect(screen.queryByText("original history")).toBeNull();
  expect(connection.statuslineHistory.mock.calls[1][3].aborted).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "连接本机" }));
  await screen.findByText("current history");
  await act(async () => releaseOld(page("stale")));
  expect(screen.queryByText("stale history")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(connection.connect).toHaveBeenCalledTimes(3);
});
