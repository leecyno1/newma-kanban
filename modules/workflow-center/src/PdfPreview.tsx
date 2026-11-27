import { useEffect, useRef, useState } from "react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask, TextLayer } from "pdfjs-dist";
import { PdfCMapReaderFactory } from "./pdf-cmaps";
import { pdfWorkers } from "./pdf-worker-pool";

export type PdfReadingPosition = { page: number; top: number };

/** Render one page locally so WebViews do not depend on a native PDF plugin. */
export function PdfPreview({ blob, onReady, reading }: { blob: Blob; onReady: () => void; reading?: PdfReadingPosition }) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const liveDocument = useRef<PDFDocumentProxy | undefined>(undefined);
  const [pageNumber, setPageNumber] = useState(1);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [textStatus, setTextStatus] = useState<"loading" | "ready" | "unavailable">("loading");
  const container = useRef<HTMLDivElement>(null);
  const pdfLibrary = useRef<typeof import("pdfjs-dist") | undefined>(undefined);
  const ready = useRef(onReady);
  const notified = useRef(false);
  const position = useRef(reading); position.current = reading;
  ready.current = onReady;

  useEffect(() => {
    let cancelled = false;
    let loading: PDFDocumentLoadingTask | undefined;
    let lease: ReturnType<typeof pdfWorkers.acquire> | undefined;
    const dispose = (discard = false) => {
      const task = loading, owned = lease;
      loading = undefined; lease = undefined;
      if (task) void task.destroy().then(() => owned?.release(discard), () => owned?.release(true));
      else owned?.release(discard);
    };
    setPdf(undefined); setPageNumber(1); setStatus("loading"); notified.current = false;
    void Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url"), blob.arrayBuffer()])
      .then(async ([library, worker, data]) => {
        if (cancelled) return;
        pdfLibrary.current = library;
        library.GlobalWorkerOptions.workerSrc = worker.default;
        lease = pdfWorkers.acquire(() => new library.PDFWorker());
        loading = library.getDocument({ data, worker: lease.worker, isEvalSupported: false, CMapReaderFactory: PdfCMapReaderFactory, useWorkerFetch: false });
        const result = await loading.promise;
        if (!cancelled) {
          liveDocument.current = result;
          setPageNumber(Math.max(1, Math.min(result.numPages, position.current?.page || 1)));
          setPdf(result);
        }
      }).catch(() => { if (!cancelled) { dispose(true); setStatus("error"); } });
    return () => { cancelled = true; liveDocument.current = undefined; dispose(); };
  }, [blob]);

  useEffect(() => {
    if (!pdf || pdf !== liveDocument.current || !container.current || !pdfLibrary.current) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    let layer: TextLayer | undefined, resize: ResizeObserver | undefined;
    let sheet: HTMLDivElement | undefined;
    let textContainer: HTMLDivElement | undefined;
    let onResize: (() => void) | undefined;
    setStatus("loading"); setTextStatus("loading");
    void Promise.resolve().then(() => pdf.getPage(pageNumber)).then(async page => {
      if (cancelled || !container.current || !pdfLibrary.current) return;
      const viewport = page.getViewport({ scale: 1.5 });
      const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_000_000 / (viewport.width * viewport.height)));
      sheet = document.createElement("div");
      sheet.className = "kb-pdf-sheet";
      sheet.style.width = `${viewport.width}px`;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d", { alpha: false });
      if (!context) throw new Error("Canvas unavailable");
      canvas.width = Math.max(1, Math.floor(viewport.width * ratio));
      canvas.height = Math.max(1, Math.floor(viewport.height * ratio));
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", `PDF 第 ${pageNumber} 页`);
      sheet.append(canvas);
      container.current.replaceChildren(sheet);
      const restoreTop = position.current?.page === pageNumber ? position.current.top : 0;
      container.current.scrollTop = restoreTop;
      render = page.render({ canvasContext: context, viewport, transform: [ratio, 0, 0, ratio, 0, 0] });
      await render.promise;
      if (cancelled) return;
      if (container.current) container.current.scrollTop = restoreTop;
      if (position.current) { position.current.page = pageNumber; position.current.top = container.current?.scrollTop || 0; }
      setStatus("ready");
      if (!notified.current) { notified.current = true; ready.current(); }
      try {
        const text = await page.getTextContent();
        if (cancelled || !sheet || !pdfLibrary.current) return;
        if (text.items.length > 10000 || !text.items.some(item => "str" in item && item.str.trim())) {
          setTextStatus("unavailable"); return;
        }
        textContainer = document.createElement("div");
        textContainer.className = "kb-pdf-text-layer";
        sheet.append(textContainer);
        let scale = (sheet.getBoundingClientRect().width || viewport.width) / viewport.width * viewport.scale;
        textContainer.style.setProperty("--scale-factor", String(scale));
        layer = new pdfLibrary.current.TextLayer({ textContentSource: text, container: textContainer, viewport: page.getViewport({ scale }) });
        await layer.render();
        if (cancelled) return;
        onResize = () => {
          const width = sheet?.getBoundingClientRect().width || 0;
          if (!width || !layer) return;
          const next = width / viewport.width * viewport.scale;
          if (Math.abs(next - scale) < 0.0001) return;
          scale = next;
          textContainer?.style.setProperty("--scale-factor", String(scale));
          layer.update({ viewport: page.getViewport({ scale }) });
        };
        if (typeof ResizeObserver !== "undefined") { resize = new ResizeObserver(onResize); resize.observe(sheet); }
        else window.addEventListener("resize", onResize);
        onResize();
        setTextStatus("ready");
      } catch {
        if (!cancelled) { layer?.cancel(); textContainer?.remove(); setTextStatus("unavailable"); }
      }
    }).catch(() => { if (!cancelled) setStatus("error"); });
    return () => {
      cancelled = true; render?.cancel(); layer?.cancel(); resize?.disconnect();
      if (onResize) window.removeEventListener("resize", onResize);
      sheet?.remove();
    };
  }, [pdf, pageNumber]);

  return <>
    {pdf && <div className="kb-pdf-controls">
      <button type="button" disabled={pageNumber <= 1} onClick={() => setPageNumber(page => page - 1)}>上一页</button>
      <span>第 {pageNumber} / {pdf.numPages} 页</span>
      <button type="button" disabled={pageNumber >= pdf.numPages} onClick={() => setPageNumber(page => page + 1)}>下一页</button>
      {pdf.numPages > 1 && <form key={pageNumber} className="kb-pdf-jump" aria-label="PDF 跳页" onSubmit={event => {
        event.preventDefault(); event.stopPropagation();
        const input = event.currentTarget.elements.namedItem("page") as HTMLInputElement;
        const next = input.valueAsNumber;
        if (!Number.isInteger(next) || next < 1 || next > pdf.numPages) return;
        setPageNumber(next); container.current?.focus({ preventScroll: true });
      }}>
        <input name="page" type="number" inputMode="numeric" min={1} max={pdf.numPages} step={1} required
          aria-label="跳转到页码" placeholder="页码" />
        <button type="submit">跳转</button>
      </form>}
      <small>{textStatus === "ready" ? "可选择并复制当前页文字；搜索或打印请下载原文件" : textStatus === "loading" ? "正在准备文字选择…" : "当前页文字暂不可选择；搜索、复制或打印请下载原文件"}</small>
    </div>}
    {status === "loading" && <small role="status">正在加载 PDF 预览…</small>}
    {status === "error" && <small role="alert">PDF 预览失败，请下载后打开。</small>}
    <div className="kb-pdf-page" ref={container} aria-label="PDF 成果预览" tabIndex={0}
      title="聚焦预览后，← / → 翻页" aria-keyshortcuts="ArrowLeft ArrowRight" onKeyDown={event => {
        if (!pdf || event.target !== event.currentTarget || event.defaultPrevented || event.nativeEvent.isComposing
            || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
            || !["ArrowLeft", "ArrowRight"].includes(event.key) || !window.getSelection()?.isCollapsed) return;
        event.preventDefault(); event.stopPropagation();
        setPageNumber(page => Math.max(1, Math.min(pdf.numPages, page + (event.key === "ArrowLeft" ? -1 : 1))));
      }} onScroll={event => {
      if (status === "ready" && position.current) position.current.top = event.currentTarget.scrollTop;
    }} />
  </>;
}
