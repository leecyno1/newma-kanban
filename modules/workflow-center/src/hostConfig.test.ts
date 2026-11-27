import { expect, it, vi } from "vitest";
import { connectModHost, type ModHostRuntime } from "@newma-desk/mod-sdk";

it("the installed SDK updates the existing workflow connection across A → B → A", async () => {
  let listener: ((event: MessageEvent) => void) | undefined;
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const child = { parent, addEventListener: (_: string, callback: EventListener) => { listener = callback as typeof listener; }, removeEventListener: vi.fn() } as unknown as Window;
  const runtime: ModHostRuntime = { window: child, setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) };
  const pending = connectModHost({ modId: "workflow-settings", parentOrigin: "https://desk.example", applyAppearance: false }, runtime);
  const alice = { type: "vibedesk:init", protocolVersion: "1.0", modId: "workflow-settings", instanceId: "synthetic-instance",
    user: { id: "alice" }, workspace: { id: "workspace" }, environment: { theme: "light", locale: "zh-CN", timezone: "Asia/Shanghai" },
    session: { id: "synthetic-session", accessToken: "synthetic-token", expiresAt: "2099-01-01T00:00:00Z" },
    gateways: { actions: "https://desk.example/api/actions", data: "https://desk.example/api/data" },
    grants: { permissions: ["workflow.read"], actions: ["workflow.refresh"] } };
  const send = (data: unknown) => listener?.({ source: parent, origin: "https://desk.example", data } as MessageEvent);
  send(alice);
  const host = await pending;
  if (!host.embedded) throw new Error("Expected embedded workflow connection");
  try {
    const seen = [host.config.user.id];
    host.subscribe(config => seen.push(config.user.id));
    send({ ...alice, user: { id: "bob" } });
    expect(host.config.user.id).toBe("bob");
    send(alice);
    expect(seen).toEqual(["alice", "bob", "alice"]);
  } finally { host.close(); }
});
