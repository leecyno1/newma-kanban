export const childReplySearchEvent = "kb:reveal-child-reply";
export interface ChildReplySearchRequest { messageId: string; signal: AbortSignal }

export function childReplyAnchor(itemId: string, messageId: string) {
  return "child:" + JSON.stringify([itemId, messageId]);
}

/** Reveal only the selected tool's recorded reply; never send or resume a task. */
export function requestChildReplySearch(run: HTMLElement, anchor: string, signal: AbortSignal) {
  if (signal.aborted || !anchor.startsWith("child:")) return false;
  let identity: unknown;
  try { identity = JSON.parse(anchor.slice(6)); } catch { return false; }
  if (!Array.isArray(identity) || identity.length !== 2 || identity.some(value => typeof value !== "string" || !value)) return false;
  const [itemId, messageId] = identity as [string, string];
  const tool = [...run.querySelectorAll<HTMLDetailsElement>("details[data-kb-history-anchor]")]
    .find(node => node.dataset.kbHistoryAnchor === "tool:" + itemId);
  if (!tool) return false;
  tool.open = true;
  const history = tool.querySelector<HTMLElement>("[data-kb-child-history]");
  if (!history) return false;
  return !history.dispatchEvent(new CustomEvent<ChildReplySearchRequest>(childReplySearchEvent,
    { cancelable: true, detail: { messageId, signal } }));
}

