import { useEffect, useState, type ComponentProps } from "react";
import type { NativeAgentTerminal } from "./NativeAgentTerminal";
import { loadNativeTerminal, preparedNativeTerminal } from "./native-terminal-loader";

/** Optional terminal code must not suspend the conversation or its composer. */
export function NativeTerminalSurface(props: ComponentProps<typeof NativeAgentTerminal>) {
  const [Renderer, setRenderer] = useState(() => preparedNativeTerminal());
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (Renderer || failed || !props.visible) return;
    let active = true;
    void loadNativeTerminal().then(value => { if (active) setRenderer(() => value); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [Renderer, failed, props.visible]);
  if (Renderer) return <Renderer {...props} />;
  return <div className="kb-history-note" hidden={!props.visible}>
    {failed ? <><span role="alert">原生 CLI 界面暂未载入，未启动新会话。</span>
      <button type="button" onClick={() => setFailed(false)}>重新加载原生 CLI 界面</button></>
      : <span role="status">正在准备原生 CLI 界面…</span>}
  </div>;
}
