import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";

type ViewModule = Pick<typeof import("./TerminalView"), "default">;
const component = () => createElement("div");
async function delayedView() {
  vi.resetModules(); vi.useFakeTimers();
  let finish!: (value: ViewModule) => void;
  const download = new Promise<ViewModule>(resolve => { finish = resolve; });
  const factory = vi.fn(() => download);
  vi.doMock("./TerminalView", factory);
  return { ...await import("./terminal-view-loader"), finish, factory };
}
afterEach(() => { vi.useRealTimers(); vi.doUnmock("./TerminalView"); vi.resetModules(); });

it("shares terminal code preparation but ends a stalled wait without automatic retries", async () => {
  const loader = await delayedView(), first = loader.loadTerminalView();
  expect(loader.loadTerminalView()).toBe(first);
  const result = first.then(() => "ready", () => "timed-out");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await Promise.race([result, Promise.resolve("pending")])).toBe("timed-out");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(loader.factory).toHaveBeenCalledOnce(); expect(loader.preparedTerminalView()).toBeUndefined();
});

it("caches late terminal code for an explicit retry without reviving the timed-out display", async () => {
  const loader = await delayedView(), first = loader.loadTerminalView();
  const outcome = first.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(15_000);
  loader.finish({ default: component }); await vi.advanceTimersByTimeAsync(0);
  expect(await outcome).toBeUndefined(); expect(loader.preparedTerminalView()).toBe(component);
  await expect(loader.loadTerminalView()).resolves.toBe(component);
  expect(loader.factory).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});

it("clears the terminal download deadline after success or rejection", async () => {
  const loader = await delayedView(), request = loader.loadTerminalView();
  loader.finish({ default: component }); await vi.advanceTimersByTimeAsync(0);
  expect(await request).toBe(component); expect(vi.getTimerCount()).toBe(0);
  vi.resetModules();
  vi.doMock("./TerminalView", async () => { throw Error("Synthetic failure"); });
  const failed = await import("./terminal-view-loader");
  await expect(failed.loadTerminalView()).rejects.toThrow();
  expect(failed.preparedTerminalView()).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
});
