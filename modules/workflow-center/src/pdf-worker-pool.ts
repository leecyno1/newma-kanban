import type { PDFWorker } from "pdfjs-dist";

/** Keep only the worker runtime warm, never a document or its access decision. */
export class PdfWorkerPool {
  private idle?: { worker: PDFWorker; timer: ReturnType<typeof setTimeout> };

  acquire(create: () => PDFWorker) {
    const cached = this.idle;
    this.idle = undefined;
    if (cached) clearTimeout(cached.timer);
    const worker = cached && !cached.worker.destroyed ? cached.worker : create();
    let released = false;
    return {
      worker,
      // Call only after the loading task has finished destroying its document.
      release: (discard = false) => {
        if (released) return;
        released = true;
        if (discard || this.idle || worker.destroyed) { worker.destroy(); return; }
        const timer = setTimeout(() => this.clearIdle(), 30_000);
        this.idle = { worker, timer };
      },
    };
  }

  clearIdle() {
    const cached = this.idle;
    this.idle = undefined;
    if (cached) { clearTimeout(cached.timer); cached.worker.destroy(); }
  }
}

export const pdfWorkers = new PdfWorkerPool();
