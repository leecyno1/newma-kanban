// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DeskKanban, deskKanbanUrl } from "../../modules/workflow-center/src/DeskKanban";
import { SessionBoard } from "../../modules/workflow-center/src/SessionBoard";
import { KanbanHandoff } from "../../modules/workflow-center/src/KanbanHandoff";
import type { BoardTask } from "../../modules/workflow-center/src/local-session-client";

const bridge = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@newma-desk/mod-sdk", async original => ({ ...await original<typeof import("@newma-desk/mod-sdk")>(), connectModHost: bridge.connect }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); window.history.replaceState({}, "", "/"); });
const url = "http://127.0.0.1:18989/mod-runtime/workflow-center/?workspace=sessions&source=local&host=desk&parentOrigin=http%3A%2F%2Flocalhost%3A3000";
function mount() {
  let update!: (config: any) => void;
  const host = { embedded: true, config: { environment: { theme: "light" } }, close: vi.fn(), publishContext: vi.fn(),
    setContextProvider: vi.fn(), subscribe: (handler: typeof update) => { update = handler; return vi.fn(); } };
  bridge.connect.mockResolvedValue(host);
  const view = render(<DeskKanban url={url} cloud={<p>合成云端视图</p>} />);
  const frame = screen.getByTitle("newma看板") as HTMLIFrameElement;
  const post = vi.spyOn(frame.contentWindow!, "postMessage");
  const send = (origin = "http://127.0.0.1:18989", source: MessageEventSource | null = frame.contentWindow) => act(() => window.dispatchEvent(new MessageEvent("message", {
    origin, source, data: { protocol: "kanban:host:v1", type: "ready", host: "desk" },
  })));
  return { ...view, host, frame, post, send, update: (theme: string) => act(() => update({ environment: { theme } })) };
}
it("constructs only the fixed route on an explicitly configured loopback origin", () => {
  expect(deskKanbanUrl("http://127.0.0.1:18989", "http://localhost:3000/")).toBe(url);
  for (const origin of [undefined, "https://remote.example", "http://127.0.0.1:18989/path", "http://user:secret@127.0.0.1:18989", "http://localhost:3000", "null"])
    expect(deskKanbanUrl(origin, "http://localhost:3000/")).toBeUndefined();
  expect(deskKanbanUrl("http://127.0.0.1:18989", "https://remote.example/")).toBeUndefined();
});
it("uses Kanban for the configured Desk entry", () => {
  vi.stubEnv("VITE_LOCAL_SESSIONS_ORIGIN", "http://127.0.0.1:18989");
  bridge.connect.mockResolvedValue({ embedded: false, close: vi.fn() });
  render(<SessionBoard />);
  expect(screen.getByTitle("newma看板")).toBeTruthy();
  expect(screen.queryByText("连接并读取会话")).toBeNull();
});
it("preserves the local frame when switching to cloud and publishes no conversation content or execute actions", async () => {
  const { frame, host } = mount();
  await waitFor(() => expect(host.publishContext).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "云端" }));
  expect(screen.getByText("合成云端视图")).toBeTruthy();
  expect(frame.parentElement!.hidden).toBe(true);
  expect(host.close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "本机" }));
  expect(screen.getByTitle("newma看板")).toBe(frame);
  expect(frame.parentElement!.hidden).toBe(false);
  expect(host.publishContext.mock.calls[0][0]).toMatchObject({ actions: [], data: { contentAvailable: false, executionOwner: "original-agent" } });
});
it("requires a bound ready receipt, not iframe load; theme updates retain the frame", async () => {
  const { host, frame, post, send, update } = mount();
  await waitFor(() => expect(host.publishContext).toHaveBeenCalled());
  fireEvent.load(frame);
  expect(screen.getByRole("status").textContent).toContain("正在打开");
  expect(post).toHaveBeenLastCalledWith({ protocol: "kanban:host:v1", type: "probe" }, "http://127.0.0.1:18989");
  send("http://127.0.0.1:9999"); send(undefined, window);
  expect(screen.getByRole("status")).toBeTruthy();
  send();
  expect(screen.queryByRole("status")).toBeNull();
  update("dark");
  expect(post).toHaveBeenLastCalledWith({ protocol: "kanban:host:v1", type: "appearance", theme: "dark" }, "http://127.0.0.1:18989");
  expect(screen.getByTitle("newma看板")).toBe(frame);
});
it("hides the error frame and retries only the local frame on request", () => {
  vi.useFakeTimers();
  const { frame, post, send } = mount();
  const previousWindow = frame.contentWindow;
  act(() => vi.advanceTimersByTime(15000));
  expect(screen.getByRole("status").textContent).toContain("本机看板连接超时");
  expect(frame.hidden).toBe(true);
  expect(frame.getAttribute("src")).toBe(url);
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  const retried = screen.getByTitle("newma看板") as HTMLIFrameElement;
  expect(retried).not.toBe(frame);
  expect(retried.getAttribute("src")).toBe(url);
  expect(screen.getByRole("status").textContent).toContain("正在打开");
  send(undefined, previousWindow);
  expect(retried.hidden).toBe(true);
  send(undefined, retried.contentWindow);
  expect(retried.hidden).toBe(false);
  expect(screen.queryByRole("status")).toBeNull();
});
it("does not advertise Desk import/return support", () => {
  window.history.replaceState({}, "", "/?host=desk&parentOrigin=http://127.0.0.1:8911");
  render(<KanbanHandoff task={{ session: { tool: "codex", nativeId: "synthetic" } } as BoardTask} />);
  expect(screen.queryByRole("group")).toBeNull();
});
