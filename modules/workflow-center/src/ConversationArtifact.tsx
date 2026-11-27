import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import type { PdfReadingPosition } from "./PdfPreview";

const PdfPreview = lazy(() => import("./PdfPreview").then(module => ({ default: module.PdfPreview })));

/** Only receives a Blob already checked by the authenticated project endpoint. */
export function ConversationArtifact({ blob, reference, onReady, reading }: { blob: Blob; reference: string; onReady: () => void; reading?: PdfReadingPosition }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const next = URL.createObjectURL(blob); setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  useLayoutEffect(() => { if (url) onReady(); }, [url, onReady]);
  let name = reference.split("/").pop() || "成果文件";
  try { name = decodeURIComponent(name); } catch { /* Keep the original name. */ }
  const pdf = blob.type === "application/pdf";
  return <div className="kb-artifact-preview">
    <div className="kb-changes-toolbar"><small>{pdf ? "PDF 预览" : "Office 成果文件"} · 原工程只读</small>
      {url && <a href={url} download={name}>下载 {name}</a>}</div>
    {pdf && url && <Suspense fallback={<small role="status">正在加载 PDF 预览…</small>}><PdfPreview blob={blob} onReady={onReady} reading={reading} /></Suspense>}
    {!pdf && <small>下载后使用本机 Office 或兼容软件打开。</small>}
  </div>;
}
