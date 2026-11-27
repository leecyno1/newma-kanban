/** Snapshot a short selected phrase in this transcript only; never read the full message tree. */
export function conversationSearchSelection(root: HTMLElement | null) {
  if (!root) return;
  const document = root.ownerDocument, selection = document.getSelection();
  const controls = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';
  if (document.activeElement?.matches(controls) || !selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return;
  const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement;
  const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
  const excluded = controls + ',button,header,summary,[hidden],[inert],[aria-hidden="true"],.kb-code-block > div,.kb-diff-toolbar,.kb-diff-search';
  if (!start || !end || start.closest(excluded) || end.closest(excluded)) return;
  const message = start.closest('.kb-message, [data-kb-history-anchor]');
  if (!message || !message.contains(range.endContainer)) return;
  const block = 'p,pre,li,td,th,h1,h2,h3,h4,h5,h6,blockquote';
  if (start.closest(block) !== end.closest(block)) return;
  const text = selection.toString().trim();
  // All three history search inputs accept 200 characters. Do not silently
  // truncate long selections or turn multi-line passages into a different query.
  if (!text || text.length > 200 || /[\r\n]/.test(text)) return;
  return { text, adopted: !!start.closest('[data-kb-adopted-history]') };
}
