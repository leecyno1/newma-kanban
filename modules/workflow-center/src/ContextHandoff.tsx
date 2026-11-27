import { useRef, useState } from "react";
import type { BoardRun } from "./local-session-client";
import { handoffText } from "./context-handoff";

export function ContextHandoff({ run, sourceAgent, sourceProject, destination, continuing, disabled, append }: {
  run: BoardRun; sourceAgent: string; sourceProject: string; destination: string;
  continuing: boolean; disabled: boolean; append: (text: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  function close() { setOpen(false); trigger.current?.focus({ preventScroll: true }); }
  return <div className="kb-context-control kb-context-handoff">
    <div className="kb-composer-bottom">
      <small>{continuing ? `恢复 ${destination} 在所选目录的已有会话` : `新建 ${destination} 会话`}；不会自动继承其他 Agent 或目录的上下文。</small>
      <button ref={trigger} type="button" data-kb-handoff-trigger disabled={disabled} aria-expanded={open} onClick={() => {
        if (open) close(); else { setText(handoffText(run, sourceAgent, sourceProject)); setOpen(true); }
      }}>准备交接</button>
    </div>
    {open && <div role="group" aria-label="上下文交接" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
      <small>{sourceAgent} · {sourceProject} → {destination} · 可编辑摘录；只加入草稿，由你检查后发送。</small>
      <textarea aria-label="交接内容" value={text} maxLength={15000} rows={6} disabled={disabled} onChange={event => setText(event.target.value)} />
      <button type="button" disabled={disabled || !text.trim()} onClick={() => { if (append(text)) setOpen(false); }}>加入草稿</button>
      <button type="button" data-kb-operation-close onClick={close}>取消交接</button>
    </div>}
  </div>;
}
