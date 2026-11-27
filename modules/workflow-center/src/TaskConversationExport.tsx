import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BoardTask, createLocalSessionClient } from "./local-session-client";
import { collectConversationExport, conversationExportBlob, conversationExportFilename, type ConversationExport, type ExportProgress } from "./conversation-export";

export function TaskConversationExport({ task, client, close }: {
  task: BoardTask; client: ReturnType<typeof createLocalSessionClient>; close: () => void;
}) {
  const [includeSource, setIncludeSource] = useState(!!(task.sessionId || task.nativeSource));
  const [format, setFormat] = useState<"markdown" | "json">("markdown");
  const [data, setData] = useState<ConversationExport>();
  const [download, setDownload] = useState<{ url: string; format: typeof format }>();
  const [progress, setProgress] = useState<ExportProgress>();
  const [error, setError] = useState("");
  const truncatedCount = data?.sourceMessages.filter(message => message.truncated).length || 0;
  const request = useRef<AbortController | null>(null), prepareButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { prepareButton.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => () => { request.current?.abort(); }, []);
  useEffect(() => {
    if (!data) { setDownload(undefined); return; }
    try {
      const url = URL.createObjectURL(conversationExportBlob(data, format));
      setDownload({ url, format });
      return () => URL.revokeObjectURL(url);
    } catch { setDownload(undefined); setError("无法生成本地文件，请重新准备导出"); }
  }, [data, format]);
  async function prepare() {
    if (request.current) return;
    const controller = new AbortController(); request.current = controller;
    setData(undefined); setError(""); setProgress({ runs: 0, totalRuns: 0, messages: 0 });
    try {
      const result = await collectConversationExport(client, task, includeSource, controller.signal, setProgress);
      if (!controller.signal.aborted) setData(result);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "导出暂不可用");
    } finally {
      if (request.current === controller) { request.current = null; setProgress(undefined); }
    }
  }
  return <section className="kb-conversation-export" role="group" aria-label="导出任务对话" data-kb-child-layer>
    <div className="kb-export-controls"><strong>导出任务对话</strong>
      {(task.sessionId || task.nativeSource) && <label><input type="checkbox" checked={includeSource} disabled={!!progress}
        onChange={event => { setIncludeSource(event.target.checked); setData(undefined); }} />包含原会话</label>}
      <select aria-label="导出文件格式" value={format} onChange={event => setFormat(event.target.value as typeof format)}>
        <option value="markdown">Markdown</option><option value="json">JSON</option>
      </select>
      <button ref={prepareButton} type="button" disabled={!!progress} onClick={() => void prepare()}>{data ? "重新读取" : "准备导出"}</button>
      {progress && <button type="button" onClick={() => { request.current?.abort(); setError("已取消，未生成文件"); }}>取消读取</button>}
      {data && download?.format === format && <a href={download.url} download={conversationExportFilename(data.task.title, format)}>保存 {format === "json" ? "JSON" : "Markdown"}</a>}
      <button type="button" onClick={close} data-kb-child-layer-close aria-label="关闭对话导出">关闭</button>
    </div>
    <small role="status">{progress ? `正在读取：看板 ${progress.runs} / ${progress.totalRuns || "…"} 轮 · 原会话 ${progress.messages} 条`
      : data ? `已读取 ${data.runs.length} 轮、${data.sourceMessages.length} 条原会话消息。${truncatedCount ? `其中 ${truncatedCount} 条原会话正文已截断；文件保留缺失标记。` : ""}只生成本地文件，不调用模型。`
      : "逐页读取已有公开记录，不依赖屏幕已加载范围；不含附件正文和未保存内容。"}</small>
    {error && <small className="kb-inline-error" role="alert">{error}</small>}
    {data && <details><summary>导出范围与缺失说明（保存前请核对）</summary>
      {data.notes.map(note => <small key={note}>{note}</small>)}
      <small>{data.runs.filter(run => run.warnings.length).length} 轮存在未完成、不可读或窗口缺失提示，逐轮详情写入导出文件。</small>
    </details>}
  </section>;
}
