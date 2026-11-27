import { useState, type KeyboardEvent, type RefObject } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { isPlainKey } from "./conversation-keyboard";

/** Resize the existing input, never move or replace its editing DOM. */
export function useComposerExpansion(input: RefObject<HTMLTextAreaElement | null>, scope?: string, active = true) {
  const [state, setState] = useState({ scope, expanded: false });
  const expanded = state.scope === scope && state.expanded;
  function collapse() { setState({ scope, expanded: false }); }
  function toggle() {
    const element = input.current;
    if (!active || !element || element.disabled) return;
    setState({ scope, expanded: !expanded });
    element.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    if (!active || !expanded || event.defaultPrevented || event.key !== "Escape" || !isPlainKey(event)
      || event.nativeEvent.isComposing || event.keyCode === 229) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat) collapse();
  }
  return { expanded, toggle, collapse, keyDown };
}

export function ComposerExpandButton({ expanded, toggle, disabled }: { expanded: boolean; toggle: () => void; disabled?: boolean }) {
  return <button type="button" className="kb-compose-expand" aria-label={expanded ? "收起输入" : "展开输入"}
    aria-pressed={expanded} disabled={disabled} title={expanded ? "收起输入 · Esc；保留草稿和选区" : "展开输入，在当前窗口编辑长需求；不发送"}
    onMouseDown={event => event.preventDefault()} onClick={toggle}>
    {expanded ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
  </button>;
}
