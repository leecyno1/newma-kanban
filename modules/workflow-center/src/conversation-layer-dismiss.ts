import { useLayoutEffect, useRef, type RefObject } from "react";

const dismissRequest = "kb:conversation-dismiss-layer";

/** A browser close request has no key target. Ask the focused UI, deepest first. */
export function dismissFocusedConversationLayer(surface: HTMLElement | null | undefined) {
  const focused = document.activeElement;
  if (!(focused instanceof HTMLElement) || !surface?.contains(focused)) return false;
  const event = new Event(dismissRequest, { bubbles: true, cancelable: true });
  focused.dispatchEvent(event);
  return event.defaultPrevented;
}

/** Register only UI dismissal, never a synthetic keyboard or CLI input event. */
export function useConversationLayerDismiss<T extends HTMLElement>(root: RefObject<T | null>, active: boolean, dismiss: () => boolean) {
  const current = useRef(dismiss);
  useLayoutEffect(() => { current.current = dismiss; });
  useLayoutEffect(() => {
    const node = root.current;
    if (!node || !active) return;
    const handle = (event: Event) => {
      if (!event.defaultPrevented && current.current()) {
        event.preventDefault(); event.stopPropagation();
      }
    };
    node.addEventListener(dismissRequest, handle);
    return () => node.removeEventListener(dismissRequest, handle);
  }, [root, active]);
}
