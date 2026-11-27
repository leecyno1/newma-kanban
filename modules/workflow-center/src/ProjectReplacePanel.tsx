import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectTextResults, createLocalSessionClient } from "./local-session-client";
import type { Workspace } from "./project-editor-drafts";
import { ProjectReplace, type ReplaceState } from "./project-replace";
import { DiffBlock } from "./CodeDiff";

export function ProjectReplacePanel({ taskId, targetId, client, workspace, query, caseSensitive, complete, result, editable, revision, close }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>; workspace: Workspace;
  query: string; caseSensitive: boolean; complete: boolean; result?: ProjectTextResults; editable: boolean; revision: number; close: () => void;
}) {
  const [replacement, setReplacement] = useState(""), [state, setState] = useState<ReplaceState>();
  const allowed = useRef(editable); allowed.current = editable;
  const controller = useMemo(() => new ProjectReplace(client, taskId, targetId, workspace, () => allowed.current, setState), [client, taskId, targetId, workspace]);
  useEffect(() => { controller.cancel(); return () => controller.cancel(false); }, [controller, query, caseSensitive, replacement]);
  useEffect(() => { controller.changed(); }, [controller, editable, revision]);
  useEffect(() => { if (!complete) controller.invalidate("搜索范围已变化或结果不完整，请重新预览；整批未应用"); }, [controller, complete]);
  const busy = state?.phase === "loading" || state?.phase === "applying", applied = state?.phase === "applied";
  return <section className="kb-symbol-rename" aria-label="工程字面替换">
    <div className="kb-content-search-controls"><input aria-label="替换为" placeholder="替换为…（留空即删除）" maxLength={2000}
      disabled={busy || applied} value={replacement} onChange={event => setReplacement(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.stopPropagation(); }} />
      <button type="button" disabled={!editable || !complete || !query || !result?.matches.length || busy || applied}
        onClick={() => { if (result) void controller.preview(result, complete, query, replacement, caseSensitive); }}>{busy ? "核验文件…" : "预览替换"}</button>
      <button type="button" onClick={close}>{busy ? "取消核验" : "关闭替换"}</button></div>
    <small>{applied ? "已更新草稿；使用文件列表单独保存或全部保存。" : complete ? "仅替换本次搜索命中文件的全部字面匹配；预览不改文件。" : "需启用草稿搜索并得到完整结果，才能批量替换；结果截断时请细化搜索词。"}</small>
    {state?.error && <small role="alert" className="kb-inline-error">{state.error}</small>}
    {!!state?.files.length && <><small>{state.files.length} 个文件 · {state.files.reduce((count, file) => count + file.count, 0)} 处修改{applied ? " · 尚未自动保存" : " · 尚未应用"}</small>
      <div className="kb-symbol-rename-files">{state.files.map(file => <DiffBlock key={file.path} title={`${file.path} · ${file.count} 处`} diff={file.diff} />)}</div>
      <div className="kb-changes-toolbar">{applied
        ? <button type="button" disabled={!editable} onClick={() => controller.undo()}>撤销本次整批替换</button>
        : <button type="button" className="kb-primary" disabled={!editable || state.phase !== "preview"} onClick={() => void controller.apply()}>确认替换全部到草稿</button>}</div></>}
  </section>;
}
