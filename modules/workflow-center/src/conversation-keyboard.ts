import { useLayoutEffect, useRef, type HTMLAttributes, type KeyboardEvent } from "react";

/** Navigation keys with modifiers belong to text editing or the platform. */
export function isPlainKey(event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) {
  return !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

/** IME owns confirmation/navigation keys until composition actually ends. */
export function useImeKeyboardGuard(scope?: string) {
  const target = useRef<EventTarget | null>(null);
  useLayoutEffect(() => { target.current = null; }, [scope]);
  const isComposingKey = (event: KeyboardEvent) => target.current === event.target || event.nativeEvent.isComposing || event.keyCode === 229;
  const bind: Pick<HTMLAttributes<HTMLElement>, "onCompositionStartCapture" | "onCompositionEndCapture" | "onBlurCapture" | "onKeyDownCapture"> = {
    onCompositionStartCapture: event => { target.current = event.target; },
    onCompositionEndCapture: event => { if (target.current === event.target) target.current = null; },
    onBlurCapture: event => { if (target.current === event.target) target.current = null; },
    onKeyDownCapture: event => {
      // Some browsers send compositionend before the confirming keydown and
      // only expose the legacy 229 marker. Keep native IME defaults intact.
      // Embedded editors/terminals own their IME handling. Let their handlers
      // run; the surface's bubble handler still ignores their composing keys.
      const nativeEditor = event.target instanceof Element && event.target.closest(".kb-code-editor, .kb-terminal-screen");
      if (isComposingKey(event) && !nativeEditor) event.stopPropagation();
    },
  };
  return { bind, isComposingKey, isComposing: () => target.current !== null };
}
