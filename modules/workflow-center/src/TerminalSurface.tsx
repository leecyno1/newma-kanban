import { Component, useEffect, useState, type ComponentProps, type ReactNode } from "react";
import type TerminalView from "./TerminalView";
import { loadTerminalView, preparedTerminalView } from "./terminal-view-loader";

type Props = Omit<ComponentProps<typeof TerminalView>, "terminal" | "targetId"> & {
  terminal?: ComponentProps<typeof TerminalView>["terminal"];
  targetId?: string;
  prepare?: boolean;
};

class TerminalDisplayBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function FailedDisplay({ retry }: { retry: () => void }) {
  return <div className="kb-history-note"><span role="alert">终端界面暂未载入；不会重启或重建进程。</span>
    <button type="button" onClick={retry}>重新加载终端界面</button></div>;
}

/** A failed terminal download never replaces the conversation or its controls. */
export function TerminalSurface({ terminal, targetId, prepare = true, ...props }: Props) {
  const [Renderer, setRenderer] = useState(() => preparedTerminalView());
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  const preparing = prepare || !!terminal;
  useEffect(() => {
    if (Renderer || !preparing || failed) return;
    let active = true;
    void loadTerminalView().then(value => { if (active) setRenderer(() => value); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [Renderer, preparing, failed, attempt]);
  function retry() {
    setRenderer(() => preparedTerminalView()); setFailed(false); setAttempt(value => value + 1);
  }
  if (Renderer) return terminal && targetId ? <TerminalDisplayBoundary key={JSON.stringify([props.taskId, targetId, terminal.id, attempt])}
    fallback={<FailedDisplay retry={retry} />}><Renderer {...props} terminal={terminal} targetId={targetId} /></TerminalDisplayBoundary> : null;
  if (failed) return <FailedDisplay retry={retry} />;
  if (!failed && !terminal) return null;
  return <div className="kb-history-note">
    <span role="status">正在准备终端界面…</span>
  </div>;
}
