import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { ProjectFilePreview, createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollWithin } from "./conversation-scroll";

export function ProjectFilePicker({ taskId, targetId, client, disabled, add }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>; disabled: boolean;
  add: (preview: ProjectFilePreview) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<ProjectFilePreview>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [error, setError] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const ime = useImeKeyboardGuard(`${taskId}:${targetId}`);
  function close() { setOpen(false); button.current?.focus({ preventScroll: true }); }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain) {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) close(); return;
    }
    if (event.key === "Enter") {
      // Enter inside file selection must never submit the surrounding task form.
      event.stopPropagation();
      if (!plain || event.repeat || event.target === search.current) {
        event.preventDefault();
        if (plain && !event.repeat && event.target === search.current && !disabled && !loading && files[0]) setSelected(files[0]);
      }
      return;
    }
    if (!plain || disabled) return;
    const items = [...(results.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") || [])];
    if (event.target === search.current && event.key === "ArrowDown" && items.length) {
      event.preventDefault(); event.stopPropagation(); items[0]!.focus({ preventScroll: true });
      scrollWithin(results.current, items[0]); return;
    }
    const index = items.indexOf(event.target as HTMLButtonElement);
    if (index < 0 || !["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "ArrowUp" && index === 0) { search.current?.focus({ preventScroll: true }); return; }
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : Math.min(items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1));
    items[next]?.focus({ preventScroll: true });
    scrollWithin(results.current, items[next]);
  }
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true); setFiles([]); setSelected(""); setPreview(undefined); setError("");
    const timer = setTimeout(() => {
      void client.projectFiles(taskId, targetId, query, controller.signal).then(result => {
        if (!controller.signal.aborted) { setFiles(result.files); setMore(result.hasMore); setLoading(false); }
      }).catch(e => { if (!controller.signal.aborted) { setError(e instanceof Error ? e.message : "文件列表暂不可读"); setLoading(false); } });
    }, 160);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, taskId, targetId, query, client]);
  useEffect(() => {
    setPreview(undefined);
    setPreviewLoading(false);
    if (!open || !selected) return;
    const controller = new AbortController(); setError(""); setPreviewLoading(true);
    void client.previewProjectFile(taskId, targetId, selected, controller.signal).then(value => {
      if (!controller.signal.aborted) setPreview(value);
    }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "文件预览失败"); })
      .finally(() => { if (!controller.signal.aborted) setPreviewLoading(false); });
    return () => controller.abort();
  }, [open, selected, taskId, targetId, client]);
  return <div className="kb-project-files">
    <button ref={button} type="button" disabled={disabled} aria-expanded={open} onClick={() => setOpen(value => !value)}>＠ 工程文件</button>
    {open && <section {...ime.bind} className="kb-file-picker" aria-label="引用工程文件" onKeyDown={keyDown}>
      <div className="kb-file-picker-head"><input ref={search} aria-label="搜索工程文件" placeholder="按文件名或路径搜索…" autoFocus value={query} maxLength={200}
        onChange={e => setQuery(e.target.value)} disabled={disabled} />
        <button type="button" data-kb-file-picker-close onClick={close} aria-label="关闭工程文件">×</button></div>
      <div ref={results} className="kb-file-results" aria-label="工程文件列表">{files.map(path => <button type="button" key={path} title={path}
        aria-pressed={selected === path} disabled={disabled} onClick={() => setSelected(path)}>{path}</button>)}
        {loading ? <small role="status">读取文件列表…</small> : !files.length && !error ? <small>没有匹配的文本/代码文件</small> : null}
        {!loading && more && <small>显示前60项，请输入更多路径缩小范围</small>}</div>
      {previewLoading && <small role="status">正在预览文件…</small>}
      {preview && <div className="kb-file-preview"><div className="kb-composer-bottom"><small title={preview.path}>{preview.path} · {Math.ceil(preview.size / 1024)}KB</small>
        <button type="button" className="kb-primary" disabled={disabled} onClick={() => { void add(preview).then(added => { if (added) close(); }); }}>加入本次上下文</button></div>
        <pre>{preview.text}</pre>{preview.previewTruncated && <small>仅预览前1.2万字；{preview.truncated ? "发送前6万字" : "发送完整文件"}。</small>}</div>}
      {error && <small className="kb-inline-error" role="alert">{error}</small>}
      <small className="kb-file-note">仅列所选工程未忽略的文本/代码。加入时保存快照；确认发送后才交给 Agent。</small>
    </section>}
  </div>;
}
