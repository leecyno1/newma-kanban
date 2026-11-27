import { afterEach, expect, it, vi } from "vitest";
import { workflowClient } from "./api";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(["overview", "run", "runtimeExecutions", "runtimeExecution", "runtimeTriggers"] as const)(
  "bounds a stalled %s read and ignores a late response", async method => {
    vi.useFakeTimers();
    let resolve!: (response: Response) => void;
    const fetchMock = vi.fn((_url: RequestInfo | URL, _options?: RequestInit) => new Promise<Response>(done => { resolve = done; }));
    vi.stubGlobal("fetch", fetchMock);
    const client = workflowClient({ userId: "user", workspaceId: "workspace" }, "");
    const read = method === "overview" ? client.overview() : method === "run" ? client.run("run") :
      method === "runtimeExecutions" ? client.runtimeExecutions("run") : method === "runtimeExecution" ? client.runtimeExecution("execution") : client.runtimeTriggers("run");
    const failure = expect(read).rejects.toThrow(/读取超时/);
    await vi.advanceTimersByTimeAsync(15_000);
    await failure;
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    resolve(new Response(JSON.stringify({ late: true }), { status: 200 }));
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  }, 2_000,
);

it("bounds a stalled read body and returns a completed read normally", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: () => new Promise(() => {}) })
    .mockResolvedValueOnce(new Response(JSON.stringify({ executions: [] }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const client = workflowClient({ userId: "user", workspaceId: "workspace" }, "");
  const pending = client.runtimeExecutions("run");
  const failure = expect(pending).rejects.toThrow(/读取超时/);
  await vi.advanceTimersByTimeAsync(15_000);
  await failure;
  await expect(client.runtimeExecutions("run")).resolves.toEqual({ executions: [] });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("shows a read timeout when the transport reacts to abort", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, options: RequestInit) => new Promise<Response>((_, reject) => {
    options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })));
  const pending = workflowClient({ userId: "user", workspaceId: "workspace" }, "").overview();
  const failure = expect(pending).rejects.toThrow(/读取超时/);
  await vi.advanceTimersByTimeAsync(15_000);
  await failure;
});

it("does not treat an aborted response body as an empty successful read", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, options: RequestInit) => ({ ok: true,
    json: () => new Promise((_resolve, reject) => options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
  }) as Response));
  const pending = workflowClient({ userId: "user", workspaceId: "workspace" }, "").overview();
  const failure = expect(pending).rejects.toThrow(/读取超时/);
  await vi.advanceTimersByTimeAsync(15_000);
  await failure;
});
