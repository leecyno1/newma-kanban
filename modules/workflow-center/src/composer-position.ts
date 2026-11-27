import { useLayoutEffect, type RefObject } from "react";
import { connectionRecords, rememberConversation } from "./conversation-cache";

type Position = { text: string; start: number; end: number; direction: "forward" | "backward" | "none"; top: number };
export type ComposerPositionScope = { owner: object; key: string };
const positions = connectionRecords<Position>();

/** Explicitly carry only the native draft's display state to its followed card. */
export function copyComposerPosition(owner: object, from: string, to: string) {
  const records = positions(owner), position = records.get(from);
  if (position) rememberConversation(records, to, { ...position });
}

/** Editing position is display state, separate from the persisted unsent draft. */
export function useComposerPosition(ref: RefObject<HTMLTextAreaElement | null>, scope?: ComposerPositionScope) {
  const records = scope && positions(scope.owner), key = scope?.key;
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input || !records || key === undefined) return;
    const saved = records.get(key);
    let pendingFocus = true;
    const restore = () => {
      if (saved?.text === input.value) {
        input.setSelectionRange(saved.start, saved.end, saved.direction);
        input.scrollTop = saved.top;
      } else {
        input.setSelectionRange(input.value.length, input.value.length);
        input.scrollTop = input.scrollHeight;
      }
    };
    restore();
    const focus = () => {
      // A composer may mount inside a still-hidden dialog. Reapply after its
      // first focus exposes the layout, but never override later user clicks.
      if (pendingFocus) { pendingFocus = false; restore(); }
    };
    const remember = () => {
      pendingFocus = false;
      rememberConversation(records, key, { text: input.value, start: input.selectionStart,
        end: input.selectionEnd, direction: input.selectionDirection, top: input.scrollTop });
    };
    const events = ["input", "select", "keyup", "pointerup", "scroll", "blur"];
    for (const event of events) input.addEventListener(event, remember);
    input.addEventListener("focus", focus);
    return () => {
      // The DOM may already contain the next task's text at cleanup time.
      // Only user/selection events save state; never attribute that new text here.
      for (const event of events) input.removeEventListener(event, remember);
      input.removeEventListener("focus", focus);
    };
  }, [ref, records, key]);
}
