// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionBoard } from "../../modules/workflow-center/src/SessionBoard";
import { desktopSessionBoardParent } from "../../modules/workflow-center/src/session-board-model";

const bridge = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@newma-desk/mod-sdk", async original => ({ ...await original<typeof import("@newma-desk/mod-sdk")>(), connectModHost: bridge.connect }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("accepts only the exact loopback origin issued by the desktop proxy", () => {
  const origin = `http://${"a".repeat(36)}.localhost:64027`;
  const parse = (url: string) => desktopSessionBoardParent(new URLSearchParams({ deskSessionParentOrigin: url }).toString());
  expect(parse(origin)).toBe(origin);
  for (const invalid of [`${origin}/`, `${origin}?x=1`, origin.replace("64027", "65536"), origin.replace("http:", "https:"), "http://localhost:64027"]) {
    expect(parse(invalid)).toBeUndefined();
  }
});

async function mount(capabilities: string[] = ["sessions.open"]) {
  const snapshot = { source: "newma-hermes", scope: "default", fetchedAt: new Date().toISOString(), truncated: false, capabilities,
    sessions: ["first", "second"].map(id => ({ id, title: id, status: "idle", projectId: "p", projectName: "test",
      model: "native", attention: "", pinned: false, readOnly: id === "second", updatedAt: null, url: `https://newma.example/?session=${id}` })) };
  let update!: (config: any) => void;
  const config = { modId: "workflow-sessions", instanceId: "synthetic-instance", user: { id: "alice" }, workspace: { id: "workspace" },
    session: { id: "synthetic-session", accessToken: "synthetic-token", expiresAt: "2099-01-01T00:00:00Z" },
    grants: { permissions: ["sessions.read"], actions: ["sessions.snapshot", "sessions.open"] }, gateways: { actions: "https://desk.example/api" } };
  const host = { embedded: true, config, close: vi.fn(), setContextProvider: vi.fn(), publishContext: vi.fn(), setUiActionHandler: vi.fn(),
    subscribe: (handler: typeof update) => { update = handler; return () => {}; },
    update: (next: typeof config) => { host.config = next; update?.(next); },
    invokeAction: vi.fn(async (_action: string, input: any) => _action === "sessions.snapshot" ? snapshot : { ...input, opened: true }) };
  bridge.connect.mockResolvedValue(host);
  render(<SessionBoard />);
  await waitFor(() => expect((screen.getByRole("button", { name: "连接并读取会话" }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "连接并读取会话" }));
  await screen.findByRole("button", { name: "在右侧打开：first" });
  return host;
}

it("keeps a cloud-only board from linking to an unconfigured local console", async () => {
  await mount();
  expect(screen.queryByRole("link", { name: /本地 CLI 会话控制台/ })).toBeNull();
});

it("opens a card via the existing host without a popup or new tab", async () => {
  const open = vi.spyOn(window, "open").mockImplementation(() => null);
  const host = await mount();
  fireEvent.click(screen.getByRole("button", { name: "在右侧打开：first" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "在右侧打开：first" }).getAttribute("aria-pressed")).toBe("true"));
  expect(host.invokeAction).toHaveBeenLastCalledWith("sessions.open", { sessionId: "first", scope: "default" });
  expect(screen.getByRole("status").textContent).toBe("已在右侧打开原会话");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(open).not.toHaveBeenCalled();
});

it("labels a known read-only card before and after host confirmation", async () => {
  const host = await mount();
  const card = screen.getByRole("button", { name: "在右侧打开：second" });
  expect(card.textContent).toContain("在右侧查看（只读）");
  fireEvent.click(card);
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("已在右侧打开只读历史"));
  expect(host.invokeAction).toHaveBeenLastCalledWith("sessions.open", { sessionId: "second", scope: "default" });
});

it("publishes the new snapshot Context before acknowledging a page refresh", async () => {
  const host = await mount();
  const context = host.setContextProvider.mock.calls[0][0];
  const refresh = host.setUiActionHandler.mock.calls[0][0];
  const fetchedAt = new Date(Date.now() - 1000).toISOString();
  host.invokeAction.mockResolvedValueOnce({ source: "newma-hermes", scope: "next-profile",
    fetchedAt, truncated: false, capabilities: [], sessions: [] });
  await act(async () => {
    expect(await refresh("sessions.refresh")).toEqual({ refreshed: true });
    const expected = { data: { asOf: fetchedAt, freshness: "fresh", summary: { visible: 0 } },
      actions: [{ id: "sessions.refresh", label: "刷新会话", available: true }] };
    expect(context()).toMatchObject(expected);
    expect(host.publishContext.mock.calls.at(-1)?.[0]).toMatchObject(expected);
  });
});

it("old hosts offer an explicit link without silently opening a new conversation", async () => {
  const host = await mount([]);
  fireEvent.click(screen.getByRole("button", { name: "在右侧打开：first" }));
  expect(screen.getByRole("alert").textContent).toContain("尚未支持");
  expect(host.invokeAction).toHaveBeenCalledTimes(1);
  expect(screen.getAllByRole("link", { name: "打开原会话页面" })).toHaveLength(2);
});

it("rapid card switching ignores the old completion", async () => {
  const host = await mount();
  const completions = new Map<string, (value: any) => void>();
  host.invokeAction.mockImplementation((_action, input) => new Promise(resolve => completions.set(input.sessionId, resolve)));
  fireEvent.click(screen.getByRole("button", { name: "在右侧打开：first" }));
  fireEvent.click(screen.getByRole("button", { name: "在右侧打开：second" }));
  await act(async () => completions.get("second")!({ opened: true, sessionId: "second", scope: "default" }));
  await act(async () => completions.get("first")!({ opened: true, sessionId: "first", scope: "default" }));
  expect(screen.getByRole("button", { name: "在右侧打开：second" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "在右侧打开：first" }).getAttribute("aria-pressed")).toBe("false");
});

it("clears private cards and filters on account change without automatically reading again", async () => {
  const host = await mount();
  fireEvent.change(screen.getByRole("textbox", { name: "搜索会话" }), { target: { value: "first" } });
  act(() => host.update({ ...host.config, user: { id: "bob" } }));
  expect(screen.queryByRole("button", { name: "在右侧打开：first" })).toBeNull();
  expect((screen.getByRole("textbox", { name: "搜索会话" }) as HTMLInputElement).value).toBe("");
  expect(host.invokeAction).toHaveBeenCalledTimes(1);
  expect(host.publishContext.mock.calls.at(-1)?.[0]).toMatchObject({ selection: {}, data: { summary: { connected: false } } });
});

it("does not let a late old read restore cards or release the new account's loading state", async () => {
  const host = await mount();
  let finishOld!: (value: any) => void;
  let finishNew!: (value: any) => void;
  const old = { source: "newma-hermes", scope: "alice", fetchedAt: new Date().toISOString(), capabilities: [], sessions: [] };
  host.invokeAction.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishNew = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  act(() => host.update({ ...host.config, user: { id: "bob" } }));
  fireEvent.click(screen.getByRole("button", { name: "连接并读取会话" }));
  await act(async () => finishOld(old));
  expect((screen.getByRole("button", { name: "读取中…" }) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText(/Profile：alice/)).toBeNull();
  await act(async () => finishNew({ ...old, scope: "bob" }));
  expect(screen.getByText(/Profile：bob/)).toBeTruthy();
});

it("revoking the read grant clears cards but a theme update keeps them", async () => {
  const host = await mount();
  act(() => host.update({ ...host.config, environment: { theme: "dark" } } as typeof host.config));
  expect(screen.getByRole("button", { name: "在右侧打开：first" })).toBeTruthy();
  act(() => host.update({ ...host.config, grants: { ...host.config.grants, actions: [] } }));
  expect(screen.queryByRole("button", { name: "在右侧打开：first" })).toBeNull();
  expect((screen.getByRole("button", { name: "连接并读取会话" }) as HTMLButtonElement).disabled).toBe(true);
  expect(host.invokeAction).toHaveBeenCalledTimes(1);
});

it.each(["workspace", "session", "permissions"] as const)("invalidates private rows when %s changes on the same connection", async field => {
  const host = await mount();
  fireEvent.click(screen.getByRole("checkbox", { name: "15秒更新" }));
  const next = field === "workspace" ? { ...host.config, workspace: { id: "another-workspace" } }
    : field === "session" ? { ...host.config, session: { ...host.config.session, accessToken: "another-synthetic-token" } }
    : { ...host.config, grants: { ...host.config.grants, permissions: [] } };
  act(() => host.update(next));
  expect(screen.queryByRole("button", { name: "在右侧打开：first" })).toBeNull();
  expect((screen.getByRole("checkbox", { name: "15秒更新" }) as HTMLInputElement).checked).toBe(false);
  expect(host.invokeAction).toHaveBeenCalledTimes(1);
  expect((screen.getByRole("button", { name: "连接并读取会话" }) as HTMLButtonElement).disabled).toBe(field === "permissions");
});

it("does not adopt an old open receipt after A → B → A even if the Profile is unchanged", async () => {
  const host = await mount();
  let finishOpen!: (value: any) => void;
  host.invokeAction.mockImplementationOnce(() => new Promise(resolve => { finishOpen = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "在右侧打开：first" }));
  const alice = host.config;
  act(() => { host.update({ ...alice, user: { id: "bob" } }); host.update(alice); });
  fireEvent.click(screen.getByRole("button", { name: "连接并读取会话" }));
  await screen.findByRole("button", { name: "在右侧打开：first" });
  await act(async () => finishOpen({ opened: true, sessionId: "first", scope: "default" }));
  expect(screen.getByRole("button", { name: "在右侧打开：first" }).getAttribute("aria-pressed")).toBe("false");
  expect(host.publishContext.mock.calls.at(-1)?.[0].selection).toEqual({});
  expect(host.invokeAction).toHaveBeenCalledTimes(3);
});
