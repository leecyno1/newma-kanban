import { useLayoutEffect, useRef, useState, type ChangeEvent, type CompositionEvent, type KeyboardEvent } from "react";

/** Show the IME draft without searching or moving the committed result. */
export function useSearchComposition(value: string, change: (value: string) => void, active: boolean) {
  const [draft, setDraft] = useState<string>();
  const composing = useRef(false);
  const reset = () => { composing.current = false; setDraft(undefined); };
  useLayoutEffect(() => { if (!active) reset(); }, [active]);
  return {
    value: draft ?? value,
    isComposingKey: (event: KeyboardEvent) => composing.current || event.nativeEvent.isComposing || event.keyCode === 229,
    bind: {
      onCompositionStart: (event: CompositionEvent<HTMLInputElement>) => { composing.current = true; setDraft(event.currentTarget.value); },
      onChange: (event: ChangeEvent<HTMLInputElement>) => {
        if (composing.current) setDraft(event.currentTarget.value);
        else change(event.currentTarget.value);
      },
      onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
        if (composing.current) { reset(); change(event.currentTarget.value); }
      },
      // A cancelled composition is not a new search. Normal blur follows compositionend.
      onBlur: reset,
    },
  };
}
