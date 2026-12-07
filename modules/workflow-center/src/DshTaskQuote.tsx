import { useLayoutEffect, useState } from "react";
import { kanbanHost } from "./kanban-host";
import type { BoardTask } from "./local-session-client";

export function DshTaskQuote({ task }: { task: BoardTask }) {
  const [identity] = useState(() => kanbanHost(window.location.href));
  const [allowed, setAllowed] = useState(false);
  useLayoutEffect(() => {
    if (!identity || identity.host !== "dsh" || window.parent === window) return;
    const receive = (message: MessageEvent) => {
      const d = message.data;
      if (message.origin !== identity.parentOrigin || message.source !== window.parent || d?.protocol !== "newma.page-quote.v1"
          || d.type !== "request" || typeof d.requestId !== "string" || d.requestId.length > 80) return;
      const text = allowed ? [task.title.slice(0, 240), "任务 ID：" + task.id.slice(0, 240), "进度：" + task.lane, "修订：" + task.revision].join("\n") : "";
      window.parent.postMessage({ protocol: d.protocol, type: "result", requestId: d.requestId, text }, identity.parentOrigin);
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [identity, allowed, task]);
  if (identity?.host !== "dsh" || window.parent === window) return null;
  return <label><input type="checkbox" checked={allowed} onChange={e => setAllowed(e.target.checked)} />允许宿主 Agent 引用此卡的标题、进度、编号和修订</label>;
}
