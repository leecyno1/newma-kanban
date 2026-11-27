import { useEffect, useRef, useState, type RefObject } from "react";
import { revealConversationContent } from "./ConversationBody";
import { scrollWithin, scrollConversationRange } from "./conversation-scroll";
import { observeConversationSearchHighlight } from "./conversation-search-highlight";
import { requestDiffSearch } from "./diff-search";
import { requestChildReplySearch } from "./child-reply-search";
import { isPlainKey } from "./conversation-keyboard";
import type { EnsureHistoryRun } from "./task-run-history";
import type { HistoryLocation } from "./task-conversation-route";

/** Shares the existing saved-run reveal path; navigation never starts an Agent. */
export function useTaskHistoryLocation({ hit, needle, taskId, messagesRef, ensureRun, navigate }: {
  hit?: HistoryLocation; needle: string; taskId: string; messagesRef: RefObject<HTMLDivElement | null>;
  ensureRun?: EnsureHistoryRun; navigate: () => void;
}) {
  const [location, setLocation] = useState(""), [attempt, setAttempt] = useState(0);
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  useEffect(() => {
    setLocation("");
    if (!hit || !messagesRef.current) return;
    const box = messagesRef.current;
    const controller = new AbortController();
    let target: HTMLElement | undefined;
    let located = false;
    let matched = false;
    let range: Range | undefined;
    let frame: number | undefined;
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedulePosition);
    let stopHighlight: (() => void) | undefined;
    let diffChecked = false, diffWaiting = false, diffMatched = false;
    let childRequested = false;
    const childPattern = hit.anchor.startsWith("child:") ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    navigateRef.current(); setLocation("正在定位记录…");
    function position() {
      if (controller.signal.aborted || !target?.isConnected || target.closest('[hidden], [aria-hidden="true"], details:not([open])')) return;
      navigateRef.current();
      if (!range || !scrollConversationRange(box, range)) scrollWithin(box, target, "center");
    }
    function schedulePosition() {
      if (!controller.signal.aborted && frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; position(); });
    }
    function stopPositioning() {
      controller.abort(); observer.disconnect(); clearTimeout(timeout); resize?.disconnect();
      if (frame !== undefined) { cancelAnimationFrame(frame); frame = undefined; }
    }
    function find() {
      if (controller.signal.aborted) return false;
      if (located) return true;
      const run = [...box.querySelectorAll<HTMLDetailsElement>("[data-kb-run]")].find(node => node.dataset.kbRun === hit!.runId);
      if (!run) return false;
      run.open = true;
      target = [...run.querySelectorAll<HTMLElement>("[data-kb-history-anchor]")].find(node => node.dataset.kbHistoryAnchor === hit!.anchor);
      if (!target || childPattern && !childPattern.test(target.textContent || "")) {
        if (!childRequested) childRequested = requestChildReplySearch(run, hit!.anchor, controller.signal);
        if (!target || childRequested) return false;
      }
      for (let node: HTMLElement | null = target; node && node !== box; node = node.parentElement) {
        if (node instanceof HTMLDetailsElement) node.open = true;
      }
      if (!revealConversationContent(target)) return false;
      if (!diffChecked) {
        diffChecked = true; diffWaiting = true;
        diffMatched = requestDiffSearch(target, needle, () => {
          diffWaiting = false;
          if (!controller.signal.aborted && find()) { observer.disconnect(); clearTimeout(timeout); }
        }, controller.signal);
        if (diffMatched) return false;
        diffWaiting = false;
      }
      if (diffWaiting) return false;
      target.classList.add("kb-history-current");
      stopHighlight = observeConversationSearchHighlight(target, needle, ranges => {
        if (controller.signal.aborted) return;
        const mark = diffMatched ? target?.querySelector('.kb-code-diff mark[data-current="true"]') : undefined;
        range = mark ? document.createRange() : ranges[0];
        if (mark) range!.selectNodeContents(mark);
        if (located) schedulePosition();
        else if (range) matched = scrollConversationRange(box, range);
      });
      if (!matched) scrollWithin(box, target, "center");
      located = true;
      // Earlier Markdown and windowed messages can resize after this hit is
      // found. Keep the text, not just its article, visible until user intent.
      resize?.observe(box); resize?.observe(target);
      if (box.firstElementChild) resize?.observe(box.firstElementChild);
      setLocation(""); return true;
    }
    const observer = new MutationObserver(() => { if (find()) { observer.disconnect(); clearTimeout(timeout); } });
    if (!find()) {
      observer.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-kb-deferred"] });
      timeout = setTimeout(() => {
        controller.abort(); observer.disconnect(); setLocation("原记录读取超时，点击片段重试定位");
      }, 8000);
      void Promise.resolve().then(() => ensureRun?.(hit.runId, controller.signal)).then(() => {
        if (controller.signal.aborted) return;
        if (find()) { observer.disconnect(); clearTimeout(timeout); }
      }).catch(error => {
        if (!controller.signal.aborted) { observer.disconnect(); clearTimeout(timeout); setLocation((error instanceof Error ? error.message : "该轮记录暂不可读") + "，点击片段重试"); }
      });
    }
    function pause(event: Event) {
      if (controller.signal.aborted) return;
      if (event instanceof WheelEvent && event.ctrlKey) return;
      if (event instanceof KeyboardEvent) {
        const control = event.target instanceof Element && event.target.closest('input,textarea,button,select,summary,a[href],[role="button"],[contenteditable]:not([contenteditable="false"]),[role="textbox"],.kb-code-editor,.kb-terminal-screen');
        const tab = event.key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey;
        const editing = control && !["Control", "Meta", "Alt", "Shift"].includes(event.key);
        const scrolling = !control && isPlainKey(event) && !event.isComposing && event.keyCode !== 229
          && ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key);
        if (!tab && !editing && !scrolling) return;
      }
      if (!target?.classList.contains("kb-history-current")) setLocation("已暂停定位，点击片段继续");
      stopPositioning();
    }
    function selectionChanged() {
      if (controller.signal.aborted) return;
      const selection = box.ownerDocument.getSelection();
      if (selection && !selection.isCollapsed && box.contains(selection.anchorNode) && box.contains(selection.focusNode))
        pause(new Event("selectionchange"));
    }
    function outsideInput(event: Event) {
      const node = event.target;
      // Initial dialog/composer autofocus is not user intent. Actual typing,
      // pointer navigation or Tab is; do not let a late read pull it away.
      if (!(node instanceof Element) || box.contains(node) || node.closest('.kb-history-search, .kb-board-history-tools')) return;
      if (event instanceof KeyboardEvent && event.key !== "Tab" && !node.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),[role="textbox"]')) return;
      if (!located) setLocation("已暂停定位，点击片段继续");
      stopPositioning();
    }
    // Editors may stop bubbling native input. Observe intent first without
    // preventing their key, selection or IME behavior.
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown", "beforeinput", "compositionstart"]) box.addEventListener(type, pause, { passive: true, capture: true });
    box.ownerDocument.addEventListener("selectionchange", selectionChanged);
    for (const type of ["pointerdown", "keydown", "beforeinput", "compositionstart"]) box.ownerDocument.addEventListener(type, outsideInput, { passive: true });
    return () => {
      stopPositioning(); stopHighlight?.(); target?.classList.remove("kb-history-current");
      for (const type of ["wheel", "touchmove", "pointerdown", "keydown", "beforeinput", "compositionstart"]) box.removeEventListener(type, pause, true);
      box.ownerDocument.removeEventListener("selectionchange", selectionChanged);
      for (const type of ["pointerdown", "keydown", "beforeinput", "compositionstart"]) box.ownerDocument.removeEventListener(type, outsideInput);
    };
  }, [hit?.runId, hit?.anchor, needle, taskId, attempt, messagesRef, ensureRun]);
  return { location, retry: () => setAttempt(value => value + 1) };
}
