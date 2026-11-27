import { useRef } from "react";
import type { Workspace } from "./project-editor-drafts";
import { editorTabPaths } from "./project-editor-tabs";
import { useImeKeyboardGuard } from "./conversation-keyboard";

export function ProjectEditorTabs({ workspace, panelId, choose, close, focusSearch }: {
  workspace: Workspace; panelId: string; choose: (path: string) => void; close: (paths: string[]) => void; focusSearch: () => void;
}) {
  const paths = editorTabPaths(workspace), list = useRef<HTMLDivElement>(null);
  const ime = useImeKeyboardGuard(panelId);
  const recent = workspace.recentlyClosed?.at(-1);
  const hiddenDrafts = [...workspace.files].filter(([path, draft]) => workspace.hiddenFiles?.has(path) && (draft.text !== draft.disk.text || draft.unconfirmed || draft.saving));
  function focusTab(path: string) {
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[paths.indexOf(path)]?.focus({ preventScroll: true });
  }
  function closeOne(path: string, origin: HTMLElement) {
    const ownsFocus = document.activeElement === origin || document.activeElement === document.body;
    close([path]);
    if (!ownsFocus) return;
    if (workspace.selected) focusTab(workspace.selected); else focusSearch();
  }
  return <div className="kb-editor-tabbar">
    {!!paths.length && <div ref={list} className="kb-editor-tabs" role="tablist" aria-label="已打开文件" {...ime.bind}>
      {paths.map((path, index) => {
        const draft = workspace.files.get(path), dirty = draft && draft.text !== draft.disk.text;
        return <div className="kb-editor-tab" role="presentation" key={path}>
          <button type="button" role="tab" id={`${panelId}-tab-${index}`} aria-controls={panelId} aria-selected={workspace.selected === path}
            tabIndex={workspace.selected === path ? 0 : -1} title={`${path}${dirty ? " · 未保存" : ""} · 方向键切换，Delete 关闭标签`} aria-label={path}
            onClick={() => choose(path)} onFocus={event => {
              const box = event.currentTarget.parentElement!.getBoundingClientRect(), viewport = list.current!.getBoundingClientRect();
              if (box.left < viewport.left) list.current!.scrollLeft -= viewport.left - box.left;
              else if (box.right > viewport.right) list.current!.scrollLeft += box.right - viewport.right;
            }} onKeyDown={event => {
              if (ime.isComposingKey(event) || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
              const next = event.key === "Home" ? 0 : event.key === "End" ? paths.length - 1
                : event.key === "ArrowRight" ? (index + 1) % paths.length : event.key === "ArrowLeft" ? (index + paths.length - 1) % paths.length : -1;
              if (next >= 0) { event.preventDefault(); event.stopPropagation(); choose(paths[next]!); focusTab(paths[next]!); }
              else if (event.key === "Delete") { event.preventDefault(); event.stopPropagation(); if (!event.repeat) closeOne(path, event.currentTarget); }
            }}><span aria-hidden="true">{dirty ? "● " : ""}</span>{path}</button>
          <button type="button" className="kb-editor-tab-close" tabIndex={workspace.selected === path ? 0 : -1} aria-label={`关闭文件标签 ${path}`}
            title="⌘/Ctrl+K，再按 W · 只关闭标签；草稿保留，不删除文件" onClick={event => closeOne(path, event.currentTarget)}>×</button>
        </div>;
      })}
    </div>}
    <div className="kb-editor-tab-actions">
      {paths.length > 1 && <button type="button" onClick={() => close(paths.filter(path => path !== workspace.selected))}>关闭其他标签</button>}
      <button type="button" aria-disabled={!recent} title={recent ? recent + " · ⌘/Ctrl+K，再按 T" : "没有最近关闭的文件"} onClick={() => { if (recent) choose(recent); }}>重新打开关闭的文件</button>
      {!!hiddenDrafts.length && <details><summary>{hiddenDrafts.length} 个收起的草稿</summary><div className="kb-editor-file-list">
        {hiddenDrafts.map(([path]) => <button type="button" key={path} onClick={() => choose(path)} title={path}>{path}</button>)}
      </div><small>关闭文件标签不丢弃草稿；保存全部仍包含这些文件。</small></details>}
    </div>
  </div>;
}
