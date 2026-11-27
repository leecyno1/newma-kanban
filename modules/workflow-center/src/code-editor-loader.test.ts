import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";

type EditorModule = Pick<typeof import("./CodeEditor"), "default">;
const component = () => createElement("div");
async function delayedEditor() {
  vi.resetModules(); vi.useFakeTimers();
  let release!: (value: EditorModule) => void;
  const download = new Promise<EditorModule>(resolve => { release = resolve; });
  const factory = vi.fn(() => download);
  vi.doMock("./CodeEditor", factory);
  return { ...await import("./code-editor-loader"), release, factory };
}
afterEach(() => { vi.useRealTimers(); vi.doUnmock("./CodeEditor"); vi.resetModules(); });

it("shares a download and bounds its wait without retrying automatically", async () => {
  const loader = await delayedEditor(), first = loader.loadCodeEditor();
  expect(loader.loadCodeEditor()).toBe(first);
  const result = first.then(() => "ready", () => "timed-out");
  await vi.advanceTimersByTimeAsync(15_000);
  expect(await Promise.race([result, Promise.resolve("still-pending")])).toBe("timed-out");
  expect(loader.preparedCodeEditor()).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(loader.factory).toHaveBeenCalledOnce();
});
it("keeps a rejected attempt failed when its import eventually succeeds during an explicit retry", async () => {
  const loader = await delayedEditor(), first = loader.loadCodeEditor();
  const firstOutcome = first.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(15_000);
  const second = loader.loadCodeEditor();
  expect(second).not.toBe(first); expect(loader.loadCodeEditor()).toBe(second);
  loader.release({ default: component });
  await vi.advanceTimersByTimeAsync(0);
  expect(await second).toEqual({ default: component }); expect(await firstOutcome).toBeUndefined();
  expect(loader.preparedCodeEditor()).toBe(component); expect(vi.getTimerCount()).toBe(0);
});
it("clears a successful download deadline and makes ready code available synchronously", async () => {
  const loader = await delayedEditor(), result = loader.loadCodeEditor();
  loader.release({ default: component }); await vi.advanceTimersByTimeAsync(0);
  expect(await result).toEqual({ default: component }); expect(loader.preparedCodeEditor()).toBe(component);
  expect(loader.loadCodeEditor()).toBe(result); expect(vi.getTimerCount()).toBe(0);
});
it("clears a rejected import so only a new explicit load attempts it again", async () => {
  vi.resetModules(); vi.useFakeTimers();
  const failed = vi.fn(async () => { throw new Error("Synthetic chunk failure"); });
  vi.doMock("./CodeEditor", failed);
  const loader = await import("./code-editor-loader");
  await expect(loader.loadCodeEditor()).rejects.toThrow();
  expect(loader.preparedCodeEditor()).toBeUndefined(); expect(vi.getTimerCount()).toBe(0);
  vi.doMock("./CodeEditor", () => ({ default: component }));
  await expect(loader.loadCodeEditor()).resolves.toEqual({ default: component });
  expect(failed).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
});
