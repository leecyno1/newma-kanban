import { useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

type Size = { width: number; height: number };
type Drag = { id: number; x: number; y: number; start: Size; next: Size; node: HTMLDialogElement; handle: HTMLButtonElement; cleanup: () => void };

/** Resize the live surface, never its conversation or terminal components. */
export function useConversationWindow(dialog: RefObject<HTMLDialogElement | null>, enabled: boolean, scope?: string) {
  const [size, setSize] = useState<Size>();
  const saved = useRef(size); saved.current = size;
  const drag = useRef<Drag | undefined>(undefined), frame = useRef<number | undefined>(undefined);
  const style = (value?: Size) => value ? { "--kb-dialog-width": `${value.width}px`, "--kb-dialog-height": `${value.height}px` } as CSSProperties : undefined;
  function bounded(value: Size): Size {
    return { width: Math.min(Math.max(560, value.width), window.innerWidth - 40),
      height: Math.min(Math.max(420, value.height), window.innerHeight - 48) };
  }
  function paint(node: HTMLDialogElement, value?: Size) {
    for (const [name, amount] of [["width", value?.width], ["height", value?.height]] as const) {
      if (amount === undefined) node.style.removeProperty(`--kb-dialog-${name}`);
      else node.style.setProperty(`--kb-dialog-${name}`, `${amount}px`);
    }
  }
  function finish(commit: boolean) {
    const current = drag.current;
    if (!current) return;
    drag.current = undefined;
    current.cleanup();
    if (frame.current !== undefined) { cancelAnimationFrame(frame.current); frame.current = undefined; }
    delete current.node.dataset.kbResizing;
    paint(current.node, commit ? current.next : saved.current);
    if (current.handle.hasPointerCapture?.(current.id)) current.handle.releasePointerCapture(current.id);
    if (commit) setSize(current.next);
  }
  useLayoutEffect(() => () => finish(false), [enabled, scope]);
  function reset() { finish(false); if (dialog.current) paint(dialog.current); setSize(undefined); }
  function cancelResize() {
    if (!drag.current) return false;
    finish(false); return true;
  }
  const handles = {
    onPointerDown(event: PointerEvent<HTMLButtonElement>) {
      const node = dialog.current;
      if (!enabled || !node?.open || !event.isPrimary || event.button !== 0 || window.innerWidth <= 640) return;
      event.preventDefault(); event.stopPropagation();
      finish(false);
      const rect = node.getBoundingClientRect(), start = { width: rect.width, height: rect.height };
      event.currentTarget.setPointerCapture(event.pointerId);
      const cancel = () => finish(false), hidden = () => { if (document.hidden) cancel(); };
      window.addEventListener("blur", cancel); window.addEventListener("resize", cancel);
      document.addEventListener("visibilitychange", hidden);
      drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, start, next: start, node, handle: event.currentTarget,
        cleanup: () => {
          window.removeEventListener("blur", cancel); window.removeEventListener("resize", cancel);
          document.removeEventListener("visibilitychange", hidden);
        } };
      node.dataset.kbResizing = "true";
    },
    onPointerMove(event: PointerEvent<HTMLButtonElement>) {
      const current = drag.current;
      if (!current || event.pointerId !== current.id) return;
      // The modal remains centered: each dragged edge moves by half the size change.
      current.next = bounded({ width: current.start.width + 2 * (event.clientX - current.x), height: current.start.height + 2 * (event.clientY - current.y) });
      if (frame.current !== undefined) return;
      frame.current = requestAnimationFrame(() => { frame.current = undefined; if (drag.current === current) paint(current.node, current.next); });
    },
    onPointerUp(event: PointerEvent<HTMLButtonElement>) { if (event.pointerId === drag.current?.id) finish(true); },
    onPointerCancel(event: PointerEvent<HTMLButtonElement>) { if (event.pointerId === drag.current?.id) finish(false); },
    onLostPointerCapture(event: PointerEvent<HTMLButtonElement>) { if (event.pointerId === drag.current?.id) finish(false); },
    onDoubleClick: reset,
    onClick(event: { detail: number }) { if (event.detail === 0) reset(); },
    onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
      if (!enabled || event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "Escape" && drag.current) { event.preventDefault(); event.stopPropagation(); finish(false); return; }
      if (event.key === "Home") { event.preventDefault(); event.stopPropagation(); reset(); return; }
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) || !dialog.current) return;
      event.preventDefault(); event.stopPropagation();
      const rect = dialog.current.getBoundingClientRect(), amount = event.shiftKey ? 10 : 40;
      const next = bounded({ width: rect.width + (event.key === "ArrowRight" ? amount : event.key === "ArrowLeft" ? -amount : 0),
        height: rect.height + (event.key === "ArrowDown" ? amount : event.key === "ArrowUp" ? -amount : 0) });
      paint(dialog.current, next); setSize(next);
    },
  };
  return { style: style(size), handles, cancelResize };
}
