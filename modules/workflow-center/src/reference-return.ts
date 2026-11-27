import { useCallback, useLayoutEffect, useRef } from "react";
import { revealConversationContent } from "./ConversationBody";
import { scrollWithin } from "./conversation-scroll";

export type ReferenceOrigin = { element: HTMLElement; anchor: HTMLElement; viewport: HTMLElement; index: number; title: string; text: string | null };

export function captureReferenceOrigin(element: Element | null): ReferenceOrigin | undefined {
  if (!(element instanceof HTMLElement)) return;
  const viewport = element.closest<HTMLElement>(".kb-messages, .kb-source-live-requests, .kb-agent-terminal");
  if (!viewport) return;
  // Folded runs unmount their articles; windowed source history retains them.
  const anchor = element.closest<HTMLElement>("[data-kb-run]") || element.closest<HTMLElement>("article.kb-message")
    || element.closest<HTMLElement>("[data-kb-history-anchor], .kb-conversation-body") || element;
  return { element, anchor, viewport, index: [...anchor.querySelectorAll(".kb-file-reference")].indexOf(element), title: element.title, text: element.textContent };
}

/** Return only inside the owning conversation; restoring rich text may change its height. */
export function useReferenceReturn(scope: object, active: boolean, navigate?: () => void) {
  const current = useRef({ scope, active, navigate }); current.current = { scope, active, navigate };
  const frame = useRef<number | undefined>(undefined);
  const pending = useRef<{ observer: MutationObserver; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const cancel = () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current); frame.current = undefined;
    pending.current?.observer.disconnect(); clearTimeout(pending.current?.timer); pending.current = undefined;
  };
  useLayoutEffect(() => cancel, [scope, active]);
  return useCallback((origin: ReferenceOrigin) => {
    const { element, anchor, viewport } = origin;
    const owned = () => current.current.scope === scope && current.current.active && anchor.isConnected
      && viewport.contains(anchor) && !viewport.closest("[hidden]");
    if (!owned()) return false;
    cancel();
    for (let node: HTMLElement | null = anchor; node && node !== viewport; node = node.parentElement)
      if (node instanceof HTMLDetailsElement) node.open = true;
    const focus = (target: HTMLElement) => {
      if (target === anchor && !target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus({ preventScroll: true }); return target.ownerDocument.activeElement;
    };
    current.current.navigate?.();
    const focused = focus(element.isConnected && viewport.contains(element) ? element : anchor);
    revealConversationContent(anchor);
    const restore = () => {
      frame.current = undefined;
      if (!owned() || anchor.ownerDocument.activeElement !== focused) { cancel(); return; }
      // Opening a folded native run first remounts its stream, then its rich body.
      // Wait for that body rather than treating two animation frames as readiness.
      revealConversationContent(anchor);
      const links = [...anchor.querySelectorAll<HTMLElement>(".kb-file-reference")];
      const matches = (node?: HTMLElement) => node?.title === origin.title && node?.textContent === origin.text;
      const candidate = matches(links[origin.index]) ? links[origin.index] : links.find(node => matches(node));
      const target = element.isConnected && viewport.contains(element) ? element : candidate;
      if (!target) return;
      cancel();
      const restoredFocus = focus(target);
      frame.current = requestAnimationFrame(() => {
        frame.current = undefined;
        if (!owned() || !target.isConnected || anchor.ownerDocument.activeElement !== restoredFocus) return;
        current.current.navigate?.(); scrollWithin(viewport, target, "center");
      });
    };
    const observer = new MutationObserver(() => {
      if (frame.current === undefined) frame.current = requestAnimationFrame(restore);
    });
    observer.observe(anchor, { childList: true, subtree: true });
    pending.current = { observer, timer: setTimeout(cancel, 2000) };
    frame.current = requestAnimationFrame(restore);
    return true;
  }, [scope]);
}
