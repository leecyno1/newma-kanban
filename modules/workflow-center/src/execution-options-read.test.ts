import { afterEach, expect, it, vi } from "vitest";
import { createLocalSessionClient, type ExecutionOptions } from "./local-session-client";

afterEach(() => vi.unstubAllGlobals());
const options: ExecutionOptions = { enabled: true, targets: [], adapters: [], note: "synthetic" };
function fixture() {
  const pending: { path: string; init: RequestInit; finish: (value: unknown, ok?: boolean) => void }[] = [];
  const fetch = vi.fn((path: string, init: RequestInit) => new Promise(resolve => {
    pending.push({ path, init, finish: (value, ok = true) => resolve({ ok, status: ok ? 200 : 503, json: async () => value }) });
  }));
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } });
  return { pending, fetch, client: createLocalSessionClient() };
}
async function tick() { for (let i = 0; i < 5; i++) await Promise.resolve(); }

it("shares four simultaneous options reads, then reads fresh options after completion", async () => {
  const { client, pending, fetch } = fixture();
  const reads = Array.from({ length: 4 }, () => client.executionOptions());
  await tick(); expect(fetch).toHaveBeenCalledOnce();
  expect(pending[0]!.path).toBe("/api/local-sessions/execution-options");
  pending[0]!.finish(options); expect(await Promise.all(reads)).toEqual([options, options, options, options]);
  const fresh = client.executionOptions(); await tick();
  expect(fetch).toHaveBeenCalledTimes(2); pending[1]!.finish({ ...options, enabled: false });
  expect((await fresh).enabled).toBe(false);
});

it("cancels one pane independently and aborts transport only after the last reader leaves", async () => {
  const { client, pending, fetch } = fixture();
  const first = new AbortController(), second = new AbortController();
  const one = client.executionOptions(first.signal).catch(error => error);
  const two = client.executionOptions(second.signal);
  await tick(); first.abort();
  expect((await one).name).toBe("AbortError"); expect(pending[0]!.init.signal!.aborted).toBe(false);
  pending[0]!.finish(options); expect(await two).toEqual(options);
  const third = new AbortController(), fourth = new AbortController();
  const three = client.executionOptions(third.signal).catch(error => error);
  const four = client.executionOptions(fourth.signal).catch(error => error);
  await tick(); third.abort(); fourth.abort();
  expect((await three).name).toBe("AbortError"); expect((await four).name).toBe("AbortError");
  expect(pending[1]!.init.signal!.aborted).toBe(true);
  const retry = client.executionOptions(); await tick(); expect(fetch).toHaveBeenCalledTimes(3);
  pending[1]!.finish({ ...options, note: "late" }); pending[2]!.finish(options);
  expect((await retry).note).toBe("synthetic");
});

it.each(["targets", "models"] as const)("does not join an options read started before or during a %s refresh", async kind => {
  const { client, pending } = fixture();
  const old = client.executionOptions(); await tick();
  const refresh = kind === "targets" ? client.refreshExecutionTargets() : client.refreshExecutionModels("codex-native");
  await tick(); expect(pending[1]!.init.method).toBe("POST");
  const during = client.executionOptions(); await tick(); expect(pending).toHaveLength(3);
  pending[1]!.finish(kind === "targets" ? { added: 1 } : { adapter: "codex-native", modelsLoading: false });
  await refresh;
  const after = client.executionOptions(); await tick(); expect(pending).toHaveLength(4);
  pending[0]!.finish({ ...options, note: "before" }); pending[2]!.finish({ ...options, note: "during" }); pending[3]!.finish(options);
  expect((await old).note).toBe("before"); expect((await during).note).toBe("during"); expect(await after).toEqual(options);
});

it("drops all old connection readers, including reads detached by a refresh", async () => {
  const { client, pending } = fixture();
  const old = client.executionOptions().catch(error => error); await tick();
  const refresh = client.refreshExecutionTargets(); await tick(); pending[1]!.finish({ added: 0 }); await refresh;
  const detached = client.executionOptions().catch(error => error); await tick();
  const connecting = client.connect(); await tick();
  expect((await old).name).toBe("AbortError"); expect((await detached).name).toBe("AbortError");
  expect(pending[0]!.init.signal!.aborted).toBe(true); expect(pending[2]!.init.signal!.aborted).toBe(true);
  pending[3]!.finish({ token: "synthetic-new-token", draftScope: "synthetic-new-scope" }); await connecting;
  const fresh = client.executionOptions(); await tick();
  expect((pending[4]!.init.headers as Record<string, string>)["X-Local-Session-Token"]).toBe("synthetic-new-token");
  pending[0]!.finish({ ...options, note: "late-old" }); pending[2]!.finish({ ...options, note: "late-detached" });
  pending[4]!.finish(options); expect(await fresh).toEqual(options);
});

it("keeps different clients isolated and retries a failed read rather than caching errors", async () => {
  const { client, pending } = fixture(), other = createLocalSessionClient();
  const one = client.executionOptions().catch(error => error), two = client.executionOptions().catch(error => error);
  const separate = other.executionOptions(); await tick(); expect(pending).toHaveLength(2);
  pending[0]!.finish({ detail: "synthetic unavailable" }, false); pending[1]!.finish(options);
  expect((await one).message).toBe("synthetic unavailable"); expect((await two).message).toBe("synthetic unavailable");
  expect(await separate).toEqual(options);
  const cancelled = new AbortController(); cancelled.abort();
  await expect(client.executionOptions(cancelled.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(pending).toHaveLength(2);
  const retry = client.executionOptions(); await tick(); pending[2]!.finish(options); expect(await retry).toEqual(options);
});
