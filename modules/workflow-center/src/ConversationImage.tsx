import { useEffect, useState } from "react";

/** A local authenticated Blob only; the component never fetches an image URL. */
export function ConversationImage({ blob, name, label = "图片" }: { blob: Blob; name: string; label?: string }) {
  const [url, setUrl] = useState(""), [actual, setActual] = useState(false), [dimensions, setDimensions] = useState(""), [failed, setFailed] = useState(false);
  useEffect(() => {
    const next = URL.createObjectURL(blob); setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return <div className="kb-image-preview">
    <div className="kb-changes-toolbar"><small>{label} · {failed ? "解码失败" : dimensions || "正在解码…"}</small>
      <button type="button" data-kb-reading-action aria-pressed={actual} onClick={() => setActual(value => !value)}>{actual ? "适应宽度" : "原始大小"}</button></div>
    {failed ? <p role="alert" className="kb-inline-error">图片无法显示，请检查文件是否完整</p> : url && <div className="kb-image-viewport" tabIndex={0} role="region" aria-label="图片预览，可滚动">
      <img src={url} alt={name} data-actual-size={actual} decoding="async"
        onLoad={event => setDimensions(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`)} onError={() => setFailed(true)} />
    </div>}
  </div>;
}
