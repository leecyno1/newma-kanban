import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";

type SurfaceModule = typeof import("./TaskConversationContent");
const component = () => createElement("div");

async function delayedSurface() {
  vi.resetModules();
  vi.useFakeTimers();
  let release!: (value: Pick<SurfaceModule, "TaskConversationContent">) => void;
  const imported = new Promise<Pick<SurfaceModule, "TaskConversationContent">>(resolve => { release = resolve; });
  const factory = vi.fn(() => imported);
  vi.doMock("./TaskConversationContent", factory);
  const loader = await import("./conversation-surface-loader");
  return { ...loader, release, factory };
}

afterEach(() => { vi.useRealTimers(); vi.doUnmock("./TaskConversationContent"); vi.resetModules(); });

it("bounds a stalled code download without starting a new attempt automatically", async () => {
  const loader = await delayedSurface();
  const first = loader.loadConversationSurface();
  expect(loader.loadConversationSurface()).toBe(first);
  const result = first.then(() => "ready", () => "timed-out");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await Promise.race([result, Promise.resolve("still-pending")])).toBe("timed-out");
  expect(loader.preparedConversationSurface()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(loader.factory).toHaveBeenCalledOnce();
});

it("keeps an explicit new attempt when an expired download settles late", async () => {
  const loader = await delayedSurface();
  const first = loader.loadConversationSurface();
  const firstOutcome = first.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(15_000);
  const second = loader.loadConversationSurface();
  expect(second).not.toBe(first);
  expect(loader.loadConversationSurface()).toBe(second);
  loader.release({ TaskConversationContent: component });
  await vi.advanceTimersByTimeAsync(0);
  expect(await second).toEqual({ default: component });
  expect(await firstOutcome).toBeUndefined();
  expect(loader.preparedConversationSurface()).toBe(component);
  expect(vi.getTimerCount()).toBe(0);
});

it("clears the deadline on success and keeps ready code immediately available", async () => {
  const loader = await delayedSurface();
  const result = loader.loadConversationSurface();
  loader.release({ TaskConversationContent: component });
  await vi.advanceTimersByTimeAsync(0);
  expect(await result).toEqual({ default: component });
  expect(loader.preparedConversationSurface()).toBe(component);
  expect(loader.loadConversationSurface()).toBe(result);
  expect(vi.getTimerCount()).toBe(0);
});
