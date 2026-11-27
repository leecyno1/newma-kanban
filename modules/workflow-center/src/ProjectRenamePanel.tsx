import { useEffect, useRef, useState } from "react";
import { DiffBlock } from "./CodeDiff";
import { validSymbolName, type ProjectRename, type RenameState } from "./project-rename";

export function ProjectRenamePanel({ controller, state, disabled, choose }: {
  controller: ProjectRename; state: RenameState; disabled: boolean; choose: (path: string) => void;
}) {
  const [name, setName] = useState(state.newName), input = useRef<HTMLInputElement>(null), composing = useRef(false);
  const busy = state.phase === "loading" || state.phase === "applying", applied = state.phase === "applied";
  const editable = !disabled && !busy && !applied && state.phase !== "stale";
  useEffect(() => { input.current?.select(); }, []);
  return <section className="kb-symbol-rename" aria-label="符号重命名" onKeyDown={event => {
    if (event.key === "Escape" && !applied) { event.preventDefault(); event.stopPropagation(); controller.close(true); }
  }}><form onSubmit={event => { event.preventDefault(); if (editable && !composing.current) void controller.preview(name); }}>
      <div className="kb-changes-toolbar"><strong>重命名符号 · {state.oldName}</strong><small>预览 → 确认到草稿 → 保存</small></div>
      {!applied && <div className="kb-changes-toolbar"><input ref={input} autoFocus aria-label="新的符号名称" value={name} maxLength={256}
        disabled={!editable} onChange={event => setName(event.target.value)} onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }} onBlur={() => { composing.current = false; }} onKeyDown={event => {
          if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) { event.stopPropagation(); return; }
          if (event.key !== "Escape") event.stopPropagation();
        }} />
        <button type="submit" disabled={!editable || !validSymbolName(name) || name === state.oldName}>{state.phase === "loading" ? "生成预览…" : "预览改动"}</button></div>}
      {!!state.files.length && <small>{state.files.length} 个文件 · {state.files.reduce((n, file) => n + file.count, 0)} 处修改{applied ? " · 已应用到草稿，保存状态见文件列表" : " · 尚未应用"}</small>}
      {state.error && <small role="alert" className="kb-inline-error">{state.error}</small>}
      <div className="kb-symbol-rename-files">{state.files.map(file => <div key={file.path}>
        <DiffBlock title={`${file.path} · ${file.count} 处`} diff={file.diff} />
        {applied && <button type="button" onClick={() => choose(file.path)}>打开 {file.path}</button>}
      </div>)}</div>
      <div className="kb-changes-toolbar">{!applied && state.files.length > 0 && <button type="button" className="kb-primary"
        disabled={disabled || state.phase !== "preview" || name !== state.newName} onClick={() => void controller.apply()}>{state.phase === "applying" ? "核验文件版本…" : "确认应用全部到草稿"}</button>}
        {applied && <button type="button" disabled={disabled} onClick={() => controller.undoBatch()}>撤销本次整批草稿</button>}
        <button type="button" onClick={() => controller.close(true)}>{applied ? "关闭重命名结果" : "取消重命名"}</button></div>
      <small>使用语义符号，不替换同名字符串。相关文件会打开供预览；不会自动保存、重命名文件或执行命令。</small>
    </form></section>;
}
