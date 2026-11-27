import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PDFWorker } from "pdfjs-dist";
import { PdfWorkerPool } from "./pdf-worker-pool";

let pool: PdfWorkerPool;
const create = () => ({ destroyed: false, destroy: vi.fn(function (this: { destroyed: boolean }) { this.destroyed = true; }) }) as unknown as PDFWorker;
beforeEach(() => { vi.useFakeTimers(); pool = new PdfWorkerPool(); });
afterEach(() => { pool.clearIdle(); vi.useRealTimers(); });

it("reuses a released runtime without sharing an active document worker", () => {
  const first = pool.acquire(create), concurrent = pool.acquire(create);
  expect(first.worker).not.toBe(concurrent.worker);
  first.release();
  const next = pool.acquire(create);
  expect(next.worker).toBe(first.worker);
  first.release(); // A delayed duplicate release cannot offer an active worker.
  const other = pool.acquire(create);
  expect(other.worker).not.toBe(next.worker);
  next.release(); concurrent.release(); other.release();
  expect(concurrent.worker.destroy).toHaveBeenCalledOnce();
  expect(other.worker.destroy).toHaveBeenCalledOnce();
});

it("keeps at most one idle worker and expires it after 30 seconds", () => {
  const first = pool.acquire(create), second = pool.acquire(create);
  first.release(); second.release();
  expect(second.worker.destroy).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(29_999);
  expect(first.worker.destroy).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(first.worker.destroy).toHaveBeenCalledOnce();
  const next = pool.acquire(create);
  expect(next.worker).not.toBe(first.worker);
  next.release();
});

it("cancels idle expiry while the worker is in use", () => {
  const first = pool.acquire(create); first.release();
  vi.advanceTimersByTime(20_000);
  const next = pool.acquire(create);
  vi.advanceTimersByTime(40_000);
  expect(next.worker.destroy).not.toHaveBeenCalled();
  next.release(); vi.advanceTimersByTime(30_000);
  expect(next.worker.destroy).toHaveBeenCalledOnce();
});

it("discards a failed worker instead of returning it to the warm slot", () => {
  const failed = pool.acquire(create); failed.release(true);
  expect(failed.worker.destroy).toHaveBeenCalledOnce();
  const next = pool.acquire(create);
  expect(next.worker).not.toBe(failed.worker);
  next.release();
});
