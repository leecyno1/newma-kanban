import { Component, lazy, Suspense, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import type Editor from "./CodeEditor";
import { loadCodeEditor, preparedCodeEditor } from "./code-editor-loader";

type EditorProps = ComponentProps<typeof Editor>;
export class EditorLoadBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

/** One optional editor cannot take down the conversation or its terminal. */
export function CodeEditorSurface(props: EditorProps) {
  const [Renderer, setRenderer] = useState(() => preparedCodeEditor() || lazy(loadCodeEditor));
  const [attempt, setAttempt] = useState(0);
  const [retryFocus, setRetryFocus] = useState<{ draft: EditorProps["draft"]; previous: EditorProps["focusRequest"]; origin: Element }>();
  function retry(event: MouseEvent<HTMLButtonElement>) {
    setRetryFocus({ draft: props.draft, previous: props.focusRequest, origin: event.currentTarget });
    setRenderer(() => preparedCodeEditor() || lazy(loadCodeEditor));
    setAttempt(value => value + 1);
  }
  // A subsequent explicit file navigation owns focus again. Loading code must
  // never pull the reader back from a composer they returned to meanwhile.
  const focus = retryFocus?.draft === props.draft && retryFocus.previous === props.focusRequest ? retryFocus : props.focusRequest;
  return <EditorLoadBoundary key={attempt} fallback={<div className="kb-code-block" data-kb-editor-fallback>
    <div><small role="alert">代码编辑器暂不可用，文件内容仍保留。</small><button type="button" onClick={retry}>重新加载代码编辑器</button></div>
    <pre aria-label={"文件内容原文 " + props.draft.disk.path}>{props.draft.text}</pre>
  </div>}>
    <Suspense fallback={<small role="status">加载代码编辑器…</small>}>
      <Renderer {...props} focusRequest={focus} />
    </Suspense>
  </EditorLoadBoundary>;
}
