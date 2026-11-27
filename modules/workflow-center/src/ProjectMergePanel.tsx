import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { basicSetup } from "codemirror";
import { Compartment, EditorState } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { MergeView } from "@codemirror/merge";
import { codeEditorTheme, codeLanguage } from "./CodeEditor";
import { applyMergePlan, diskChunkChange } from "./project-editor-merge-engine";
import type { MergePlan } from "./project-editor-merge";
import type { Workspace } from "./project-editor-drafts";

export function ProjectMergePanel({ plan, workspace, readonly, stale, apply, close }: {
  plan: MergePlan; workspace: Workspace; readonly: boolean; stale: boolean; apply: (applied: boolean) => void; close: () => void;
}) {
  const container = useRef<HTMLDivElement>(null), merge = useRef<MergeView>(undefined), writable = useRef(new Compartment());
  const locked = useRef(readonly || stale); locked.current = readonly || stale;
  const [index, setIndex] = useState(0), [count, setCount] = useState(0), [precise, setPrecise] = useState(true), [note, setNote] = useState("");
  useEffect(() => {
    const syntaxA = new Compartment(), syntaxB = new Compartment();
    const noSave = keymap.of([{ key: "Mod-s", run: () => { setNote("此处只准备合并；请先确认合并到草稿，再明确保存文件。"); return true; } }]);
    const view = new MergeView({ parent: container.current!,
      a: { doc: plan.disk.text, extensions: [basicSetup, codeEditorTheme, syntaxA.of([]),
        EditorState.readOnly.of(true), EditorView.editable.of(false), noSave,
        EditorView.contentAttributes.of({ "aria-label": `磁盘版本 ${plan.disk.path}`, tabindex: "0", spellcheck: "false" })] },
      b: { doc: plan.result, extensions: [basicSetup, codeEditorTheme, syntaxB.of([]), noSave,
        writable.current.of([EditorState.readOnly.of(locked.current), EditorView.editable.of(!locked.current)]),
        EditorView.contentAttributes.of({ "aria-label": `合并结果 ${plan.disk.path}`, spellcheck: "false", tabindex: "0" }),
        EditorView.updateListener.of(update => { if (update.docChanged) {
          plan.result = update.state.doc.toString();
          setCount(view.chunks.length); setPrecise(view.chunks.every(chunk => chunk.precise));
          setIndex(value => Math.min(value, Math.max(0, view.chunks.length - 1))); setNote("");
        } })] },
      diffConfig: { scanLimit: 500, timeout: 50 }, highlightChanges: true,
    });
    merge.current = view; setIndex(0); setNote(""); setCount(view.chunks.length); setPrecise(view.chunks.every(chunk => chunk.precise));
    let active = true;
    void codeLanguage(plan.disk.path).then(syntax => { if (active) {
      view.a.dispatch({ effects: syntaxA.reconfigure(syntax) }); view.b.dispatch({ effects: syntaxB.reconfigure(syntax) });
    } }).catch(() => { /* Plain text comparison remains available. */ });
    return () => { active = false; plan.result = view.b.state.doc.toString(); view.destroy(); merge.current = undefined; };
  }, [plan]);
  useLayoutEffect(() => {
    merge.current?.b.dispatch({ effects: writable.current.reconfigure([EditorState.readOnly.of(readonly || stale), EditorView.editable.of(!readonly && !stale)]) });
  }, [readonly, stale]);
  function reveal(next: number) {
    const view = merge.current, chunk = view?.chunks[next];
    if (!view || !chunk) return;
    setIndex(next);
    for (const [editor, position] of [[view.a, chunk.fromA], [view.b, chunk.fromB]] as const) {
      const anchor = Math.min(position, editor.state.doc.length);
      editor.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "center" }) });
    }
  }
  function adopt() {
    const view = merge.current, chunk = view?.chunks[index];
    if (!view || !chunk || locked.current) return;
    view.b.dispatch({ changes: diskChunkChange(view.a.state, view.b.state, chunk), userEvent: "input.merge-chunk" });
    reveal(Math.min(index, Math.max(0, view.chunks.length - 1)));
  }
  async function copy() {
    try { await navigator.clipboard.writeText(merge.current?.b.state.doc.toString() ?? plan.result); setNote("已复制合并结果，原草稿和磁盘未改动。"); }
    catch { setNote("复制失败，请在合并结果中选中文字后使用系统复制。"); }
  }
  return <section className="kb-file-merge" aria-label="文件版本合并" onKeyDown={event => {
    if (event.key === "Escape" || event.metaKey || event.ctrlKey || ["F2", "F3", "F12"].includes(event.key)) event.stopPropagation();
  }}>
    <div className="kb-changes-toolbar"><strong>逐块合并</strong><small role="status">{count ? `${index + 1} / ${count} 处差异` : "两版内容一致"}</small>
      <button type="button" disabled={!count} onClick={() => reveal((index + count - 1) % count)}>上一处差异</button>
      <button type="button" disabled={!count} onClick={() => reveal((index + 1) % count)}>下一处差异</button>
      <button type="button" disabled={readonly || stale || !count} onClick={adopt}>采纳此块磁盘内容</button>
    </div>
    <small>左侧磁盘只读，右侧从你的草稿开始。可逐块采纳磁盘内容，也可直接编辑右侧；未采纳的差异将保留为你的修改。</small>
    {!precise && <small role="status">差异较大，部分块按较粗范围显示，请完整核对后采纳。</small>}
    {stale && <small role="alert" className="kb-inline-error">原草稿或磁盘版本又变了，本次比较已过期；可复制结果，关闭后重新比较。没有覆盖草稿。</small>}
    {readonly && !stale && <small role="status">当前任务或权限不允许编辑，保留合并结果供查看。</small>}
    <div className="kb-merge-scroll"><div className="kb-merge-labels"><strong>当前磁盘 · 只读</strong><strong>合并结果 · 尚未应用</strong></div><div ref={container} /></div>
    <div className="kb-changes-toolbar">
      <button type="button" className="kb-primary" disabled={readonly || stale} onClick={() => { if (!locked.current) apply(applyMergePlan(workspace, plan)); }}>确认合并到草稿</button>
      <button type="button" onClick={() => void copy()}>复制合并结果</button>
      <button type="button" onClick={close}>取消合并，保留原草稿</button>
    </div>
    <small>确认仅更新草稿和磁盘基线，可在原编辑器撤销文字；不自动保存、暂存或提交。同一连接内关闭卡片、切换文件可继续合并；刷新页面不保证恢复临时结果。</small>
    {note && <small role="status">{note}</small>}
  </section>;
}
