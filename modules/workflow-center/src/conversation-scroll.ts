type Alignment = "nearest" | "start" | "center";

/** Scroll one owned viewport only; never move the dialog, board or embedding page. */
export function scrollWithin(container: HTMLElement | null | undefined, target: HTMLElement | null | undefined, align: Alignment = "nearest") {
  if (!container || !target || !container.contains(target) || container.clientHeight <= 0) return;
  const top = container.getBoundingClientRect().top + container.clientTop;
  const bottom = top + container.clientHeight;
  const rect = target.getBoundingClientRect();
  const height = rect.bottom - rect.top;
  let delta = 0;
  if (align === "start" || align === "center" && height >= container.clientHeight) delta = rect.top - top;
  else if (align === "center") delta = (rect.top + rect.bottom - top - bottom) / 2;
  else if (rect.top < top && rect.bottom > bottom) return;
  else if (rect.top < top) delta = height <= container.clientHeight ? rect.top - top : rect.bottom - bottom;
  else if (rect.bottom > bottom) delta = height <= container.clientHeight ? rect.bottom - bottom : rect.top - top;
  if (delta) container.scrollTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, container.scrollTop + delta));
}

/** Original requests sit outside messages and own a separate, bounded viewport. */
export function scrollConversationTarget(target: HTMLElement | null | undefined, align: Alignment = "nearest") {
  scrollWithin(target?.closest<HTMLElement>(".kb-messages, .kb-source-live-requests, .kb-agent-terminal"), target, align);
}

/** Reveal text inside nested tool/code scrollers, stopping at the owned conversation. */
export function scrollConversationRange(container: HTMLElement, range: Range): boolean {
  if (!container.contains(range.commonAncestorContainer) || typeof range.getBoundingClientRect !== "function"
    || !range.getBoundingClientRect().height) return false;
  const node = range.commonAncestorContainer;
  let element = node instanceof HTMLElement ? node : node.parentElement;
  for (; element && container.contains(element); element = element.parentElement) {
    const style = getComputedStyle(element), rect = range.getBoundingClientRect(), bounds = element.getBoundingClientRect();
    if (element.clientHeight > 0 && (element === container || /auto|scroll|overlay/.test(style.overflowY || style.overflow))) {
      const offset = (rect.top + rect.bottom) / 2 - bounds.top - element.clientTop - element.clientHeight / 2;
      element.scrollTop = Math.max(0, Math.min(element.scrollHeight - element.clientHeight, element.scrollTop + offset));
    }
    if (element.clientWidth > 0 && /auto|scroll|overlay/.test(style.overflowX || style.overflow)) {
      const left = bounds.left + element.clientLeft, right = left + element.clientWidth;
      const offset = rect.left < left ? rect.left - left : rect.right > right ? rect.right - right : 0;
      if (offset) element.scrollLeft = Math.max(0, Math.min(element.scrollWidth - element.clientWidth, element.scrollLeft + offset));
    }
    if (element === container) break;
  }
  return true;
}
