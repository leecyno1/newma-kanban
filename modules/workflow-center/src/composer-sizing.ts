import { useLayoutEffect, type RefObject } from "react";

function fitComposer(input: HTMLTextAreaElement) {
  const scroll = input.scrollTop;
  input.style.height = "auto";
  input.style.height = Math.min(160, Math.max(56, input.scrollHeight)) + "px";
  input.scrollTop = scroll;
}

/** Follow text wrapping when the host panel or expanded dialog changes width. */
export function useComposerSizing(ref: RefObject<HTMLTextAreaElement | null>, value: string, scope?: string, active = true) {
  const nativeSizing = typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content");
  useLayoutEffect(() => {
    if (active && ref.current && !nativeSizing) fitComposer(ref.current);
  }, [ref, value, scope, nativeSizing, active]);

  useLayoutEffect(() => {
    const input = ref.current;
    if (!input || !active) return;
    if (nativeSizing) {
      // Let layout size the field once, without write → measure → write on
      // every keystroke. Existing CSS still bounds its height and width.
      const height = input.style.height;
      input.style.setProperty("field-sizing", "content");
      input.style.height = "auto";
      return () => { input.style.removeProperty("field-sizing"); input.style.height = height; };
    }
    let width = input.clientWidth;
    const resize = () => {
      const next = input.clientWidth;
      // Our own height update also notifies ResizeObserver; ignore it.
      if (!next || next === width) return;
      width = next;
      fitComposer(input);
    };
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", resize);
      return () => window.removeEventListener("resize", resize);
    }
    const observer = new ResizeObserver(resize);
    observer.observe(input);
    return () => observer.disconnect();
  }, [ref, scope, nativeSizing, active]);
}
