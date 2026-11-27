import { useLayoutEffect, useRef, type RefObject } from "react";

/** Pointer dismissal keeps the live surface for one short exit; keyboard dismissal is immediate. */
export function useDialogDismissal(dialog: RefObject<HTMLDialogElement | null>, scope: string | undefined, close: () => void) {
  const onClose = useRef(close); onClose.current = close;
  const pending = useRef<{ cancel: () => void } | undefined>(undefined);
  useLayoutEffect(() => () => pending.current?.cancel(), [scope]);

  return (pointer = false) => {
    const element = dialog.current;
    const motion = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!pointer || !element?.open || !element.animate || motion?.matches) {
      pending.current?.cancel(); onClose.current(); return;
    }
    if (pending.current) return;
    const style = getComputedStyle(element);
    let animation: Animation;
    try {
      animation = element.animate([
        { opacity: style.opacity || "1", transform: style.transform || "none" },
        { opacity: 0, transform: "translateY(4px)" },
      ], { duration: 100, easing: "cubic-bezier(.23,1,.32,1)", fill: "forwards" });
    } catch { onClose.current(); return; }
    const wasInert = element.inert;
    element.inert = true;
    element.dataset.kbClosing = "true";
    let timer: ReturnType<typeof setTimeout>;
    const ticket = { cancel: () => {
      if (pending.current !== ticket) return;
      pending.current = undefined;
      clearTimeout(timer); motion?.removeEventListener("change", reduced);
      window.removeEventListener("blur", finish); document.removeEventListener("visibilitychange", hidden);
      animation.cancel(); element.inert = wasInert; delete element.dataset.kbClosing;
    } };
    const finish = () => {
      if (pending.current !== ticket) return;
      ticket.cancel(); onClose.current();
    };
    const reduced = () => { if (motion?.matches) finish(); };
    const hidden = () => { if (document.hidden) finish(); };
    pending.current = ticket;
    // A missing finish event must never leave a modal trapping the user.
    timer = setTimeout(finish, 160);
    motion?.addEventListener("change", reduced);
    // Background pages may suspend both the animation and its fallback timer.
    window.addEventListener("blur", finish); document.addEventListener("visibilitychange", hidden);
    void animation.finished.then(finish, finish);
  };
}
