import { useEffect, useRef } from "react";
import { DiffBlock } from "./CodeDiff";
import type { ProjectQuickFix, QuickFixState } from "./project-quick-fix";

export function ProjectQuickFixPanel({ controller, state, disabled, choose }: {
  controller: ProjectQuickFix; state: QuickFixState; disabled: boolean; choose: (path: string) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { controller.focusPanel(panel.current); }, [controller, state.focusRequest]);
  const applied = state.phase === "applied", busy = ["loading", "previewing", "applying"].includes(state.phase);
  return <section ref={panel} tabIndex={-1} className="kb-symbol-rename" aria-label="快速修复" onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); controller.close(true); }
  }}>
    <div className="kb-changes-toolbar"><strong>快速修复{state.title ? ` · ${state.title}` : ""}</strong><small>选择 → 预览 → 确认到草稿</small></div>
    {busy && <small role="status">{state.phase === "loading" ? "读取修复建议…" : state.phase === "previewing" ? "生成修复预览…" : "核验文件版本…"}</small>}
    {state.phase === "choosing" && !state.items.length && <small>此处暂无快速修复。请将光标移到错误标记处，等待诊断后重试。</small>}
    {!applied && state.phase !== "stale" && <div aria-label="修复建议" className="kb-symbol-rename-files">{state.items.map((fix, index) => <div key={`${index}:${fix.title}`}>
      <button type="button" disabled={disabled || busy || !!fix.disabled} aria-pressed={state.title === fix.title}
        onClick={() => void controller.preview(index)}>{fix.title}</button>
      {fix.disabled && <small>{fix.disabled.reason}</small>}
    </div>)}</div>}
    {state.truncated && <small>仅展示前50项建议；可缩小选择范围后重试。</small>}
    {state.error && <small role="alert" className="kb-inline-error">{state.error}</small>}
    {!!state.files.length && <small>{state.files.length} 个文件 · {state.files.reduce((total, file) => total + file.count, 0)} 处修改{applied ? " · 已更新草稿，尚未自动保存" : " · 尚未应用"}</small>}
    <div className="kb-symbol-rename-files">{state.files.map((file, index) => <div key={file.path}>
      <DiffBlock title={`${file.path} · ${file.count} 处`} diff={file.diff} initialOpen={index === 0} />
      {applied && <button type="button" onClick={() => choose(file.path)}>打开 {file.path}</button>}
    </div>)}</div>
    <div className="kb-changes-toolbar">
      {state.phase === "preview" && <button type="button" className="kb-primary" disabled={disabled} onClick={() => void controller.apply()}>确认应用修复到草稿</button>}
      {applied && <button type="button" disabled={disabled} onClick={() => controller.undoBatch()}>撤销本次快速修复</button>}
      <button type="button" onClick={() => controller.close(true)}>{applied ? "关闭修复结果" : "取消快速修复"}</button>
    </div>
    <small>仅应用 TypeScript / JavaScript 文本修复，不自动保存、安装依赖或执行命令。可重新在错误处按 ⌘/Ctrl+. 读取。</small>
  </section>;
}
