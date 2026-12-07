import { useId, useRef, useState, type ReactNode } from "react";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

/** Keep pending adoption/branch state mounted while low-frequency controls are folded. */
export function ConversationComposerFooter({ hint, actions, children, expandedChildren, active }: {
  expandedChildren?: ReactNode; hint: ReactNode; actions: ReactNode; children: ReactNode; active: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  function collapse() {
    if (!expanded) return false;
    setExpanded(false); trigger.current?.focus(); return true;
  }
  useConversationLayerDismiss(root, active && expanded, collapse);
  return <div ref={root} className="kb-composer-footer kb-compose-submitbar" onKeyDown={event => {
    if (active && !event.defaultPrevented && event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
      && !event.nativeEvent.isComposing && event.keyCode !== 229 && collapse()) {
      event.preventDefault(); event.stopPropagation();
    }
  }}>
    <div className="kb-composer-bottom kb-composer-toolbar">
      <span className="kb-composer-hint">{hint}</span>
      <button ref={trigger} type="button" aria-expanded={expanded} aria-controls={id} data-kb-source-settings-toggle={expanded ? "open" : undefined} title="发送快捷键、原会话入口、接入与分支" onClick={() => expanded ? collapse() : setExpanded(true)}>会话设置</button>
      {actions}
    </div>
    <div id={id} className="kb-composer-settings" hidden={!expanded}>{children}{active && expanded && expandedChildren}</div>
  </div>;
}
