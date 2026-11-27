import type { Workspace } from "./project-editor-drafts";
import { notifyDrafts } from "./project-editor-save";

const labels = { queued: "待保存", saving: "保存中", saved: "已保存", conflict: "需处理冲突", failed: "保存失败", unknown: "结果待核验", skipped: "已跳过", stopped: "未发送" };
export function ProjectSaveAll({ workspace, disabled, save, choose }: {
  workspace: Workspace; disabled: boolean; save: () => void; choose: (path: string) => void;
}) {
  const batch = workspace.saveBatch, dirty = [...workspace.files.values()].filter(draft => draft.text !== draft.disk.text).length;
  if (!dirty && !batch) return null;
  const finished = batch?.items.filter(item => !["queued", "saving"].includes(item.status)).length || 0;
  const saved = batch?.items.filter(item => item.status === "saved").length || 0;
  return <section className="kb-save-all" aria-label="批量保存草稿">
    <div className="kb-changes-toolbar"><strong>{dirty} 个未保存文件</strong>
      <button type="button" className="kb-primary" disabled={disabled || !dirty || !!batch?.running} onClick={save} title="⌘/Ctrl+Shift+S">
        {batch?.running ? `保存中 ${finished}/${batch.items.length}` : `保存全部草稿（${dirty}）`}</button>
      {batch?.running && <button type="button" disabled={batch.stopRequested} onClick={() => { batch.stopRequested = true; notifyDrafts(workspace); }}>{batch.stopRequested ? "停止请求已记录" : "停止后续保存"}</button>}
    </div>
    <small>仅当前任务和工程 · ⌘/Ctrl+Shift+S · 逐文件保存，不是整批回滚。切卡或关窗停止未发送项，已发出的保存等待回执。</small>
    {batch && <><small role="status">{batch.running ? `已处理 ${finished}/${batch.items.length}` : "本轮结束"} · 已保存 {saved} · 其余 {batch.items.length - saved}{batch.items.some(item => item.status === "unknown") ? " · 结果待核验的文件请先读取磁盘版本，不会自动重发" : ""}</small>
      <details open={batch.items.some(item => ["conflict", "failed", "unknown", "skipped", "stopped"].includes(item.status))}>
        <summary>查看本轮 {batch.items.length} 个文件结果</summary>
        <ul>{batch.items.map(item => <li key={item.path} data-save-status={item.status}>
          <button type="button" onClick={() => choose(item.path)} title={item.path}>{item.path}</button>
          <span>{labels[item.status]}</span>{item.message && <small>{item.message}</small>}
        </li>)}</ul>
      </details></>}
  </section>;
}
