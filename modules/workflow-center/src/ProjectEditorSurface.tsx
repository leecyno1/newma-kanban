import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { ProjectEditor } from "./ProjectEditor";
import { editorWorkspace } from "./project-editor-drafts";
import { loadProjectEditor, preparedProjectEditor } from "./project-editor-loader";

type Props = ComponentProps<typeof ProjectEditor>;
/** Keep closed tools cheap; once opened, retain the editor instance and its drafts. */
export function ProjectEditorSurface(props: Props) {
  const [Renderer, setRenderer] = useState(() => preparedProjectEditor());
  const [activated, setActivated] = useState(!!props.requestedPath);
  const [open, setOpen] = useState(!!props.requestedPath);
  const [intent, setIntent] = useState<{ mode: "files" | "search" | "summary"; origin: Element | null; focus: boolean }>();
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const details = useRef<HTMLDetailsElement>(null);
  const workspace = editorWorkspace(props.client, props.taskId, props.targetId);
  const [, redraw] = useState(0);
  useEffect(() => {
    if (activated && Renderer) return;
    const listeners = workspace.listeners ||= new Set();
    const changed = () => redraw(value => value + 1);
    listeners.add(changed); return () => { listeners.delete(changed); };
  }, [workspace, activated, Renderer]);
  // Capture the navigation origin before the asynchronous download; later
  // completion cannot steal focus from a composer the reader returned to.
  const requestedPath = useMemo(() => props.requestedPath && { ...props.requestedPath,
    focusRequest: props.requestedPath.focusRequest || { origin: document.activeElement },
  }, [props.requestedPath]);
  useEffect(() => {
    if (requestedPath) { setActivated(true); setOpen(true); }
  }, [requestedPath]);
  useEffect(() => {
    if (!activated || Renderer) return;
    let current = true;
    void loadProjectEditor().then(value => { if (current) setRenderer(() => value); },
      () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [activated, Renderer, attempt]);
  useEffect(() => {
    const node = details.current;
    if (!node) return;
    const show = (mode: "files" | "search") => {
      setIntent({ mode, origin: document.activeElement, focus: true });
      setActivated(true); setOpen(true);
    };
    const files = () => show("files"), search = () => show("search");
    node.addEventListener("kb:project-files", files); node.addEventListener("kb:project-search", search);
    return () => { node.removeEventListener("kb:project-files", files); node.removeEventListener("kb:project-search", search); };
  }, [Renderer, activated]);
  if (activated && Renderer) return <Renderer {...props} requestedPath={requestedPath}
    initialView={{ open, mode: intent?.mode || "files", origin: intent?.origin || null, focus: !!intent?.focus && open }} />;
  return <details ref={details} className="kb-project-editor" data-kb-project-editor open={open}
    onToggle={event => {
      setOpen(event.currentTarget.open);
      if (event.currentTarget.open) {
        const origin = event.currentTarget.querySelector("summary");
        setIntent(value => value || { mode: "summary", origin, focus: document.activeElement === origin });
        setActivated(true);
      }
      else setIntent(undefined);
    }}>
    <summary title="快速打开文件 · ⌘/Ctrl+P">工程文件{[...workspace.files.values()].some(item => item.text !== item.disk.text) ? " · 有未保存草稿" : ""}</summary>
    {activated && <div className="kb-workspace-body">
      {failed ? <><small role="alert">工程编辑器暂未载入，对话和草稿不受影响。</small>
        <button type="button" onClick={event => {
          setIntent({ mode: intent?.mode || "files", origin: event.currentTarget, focus: true });
          setFailed(false); setAttempt(value => value + 1);
        }}>重新加载工程编辑器</button></>
        : <small role="status">加载工程编辑器…</small>}
    </div>}
  </details>;
}
