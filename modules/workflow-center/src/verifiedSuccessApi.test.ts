import { afterEach, expect, it, vi } from "vitest";
import { workflowClient } from "./api";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("bounds a stalled verification without retrying or asserting the operation failed", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn((_url: RequestInfo | URL, _options?: RequestInit) => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetchMock);
  const client = workflowClient({ userId: "user", workspaceId: "workspace" }, "");
  const pending = client.verifyRuntimeJob("execution", "job", 1, "external record");
  const rejection = expect(pending).rejects.toThrow(/未确认/);
  await vi.advanceTimersByTimeAsync(15_000);
  await rejection;
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it("bounds a stalled response body too", async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () => ({ ok: true, json: () => new Promise(() => {}) }) as Response);
  vi.stubGlobal("fetch", fetchMock);
  const pending = workflowClient({ userId: "user", workspaceId: "workspace" }, "").verifyRuntimeJob("execution", "job", 1, "external record");
  const rejection = expect(pending).rejects.toThrow(/未确认/);
  await vi.advanceTimersByTimeAsync(15_000);
  await rejection;
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("reports unknown rather than a generic abort when the browser honours cancellation", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", vi.fn((_url: RequestInfo | URL, options: RequestInit) => new Promise<Response>((_, reject) => {
    options.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
  })));
  const pending = workflowClient({ userId: "user", workspaceId: "workspace" }, "").verifyRuntimeJob("execution", "job", 1, "external record");
  const rejection = expect(pending).rejects.toThrow(/未确认/);
  await vi.advanceTimersByTimeAsync(15_000);
  await rejection;
});

it.each([
  {},
  { id: "other", organizationId: "workspace", jobs: [{ id: "job", attempt: 1, status: "completed" }] },
  { id: "execution", organizationId: "other", jobs: [{ id: "job", attempt: 1, status: "completed" }] },
  { id: "execution", organizationId: "workspace", jobs: [{ id: "job", attempt: 2, status: "completed" }] },
  { id: "execution", organizationId: "workspace", jobs: [{ id: "job", attempt: 1, status: "outcome_unknown" }] },
])("does not treat a malformed or mismatched response as a confirmed receipt: %#", async response => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(response), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await expect(workflowClient({ userId: "user", workspaceId: "workspace" }, "").verifyRuntimeJob("execution", "job", 1, "external record")).rejects.toThrow(/未确认/);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("accepts a matching verified job receipt", async () => {
  const response = { id: "execution", organizationId: "workspace", jobs: [{ id: "job", organizationId: "workspace", executionId: "execution", attempt: 1, status: "completed" }] };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(response), { status: 200 })));
  await expect(workflowClient({ userId: "user", workspaceId: "workspace" }, "").verifyRuntimeJob("execution", "job", 1, "external record")).resolves.toMatchObject(response);
});
