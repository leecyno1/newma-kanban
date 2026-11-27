/** Capture before React detaches the old dialog/panel, then restore after its move. */
export function captureSurfaceFocus(root: HTMLElement): (() => boolean) | undefined {
  const active = document.activeElement instanceof HTMLElement && root.contains(document.activeElement) ? document.activeElement : null;
  const field = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement && active.selectionStart !== null ? active : null;
  const input = field ? { value: field.value, start: field.selectionStart!, end: field.selectionEnd!, direction: field.selectionDirection!, top: field.scrollTop, left: field.scrollLeft } : undefined;
  const selection = document.getSelection();
  const range = !field && selection && !selection.isCollapsed && selection.anchorNode && selection.focusNode
    && root.contains(selection.anchorNode) && root.contains(selection.focusNode)
    ? { anchor: selection.anchorNode, start: selection.anchorOffset, focus: selection.focusNode, end: selection.focusOffset } : undefined;
  if (!active && !range) return undefined;
  return () => {
    if (!root.isConnected) return false;
    // A sibling pane may have gained focus during the same layout update.
    const current = document.activeElement;
    if (current && current !== document.body && !root.contains(current)) return false;
    let restored = false;
    if (active && root.contains(active)) {
      active.focus({ preventScroll: true });
      restored = document.activeElement === active;
      if (field && input && field.value === input.value) {
        field.setSelectionRange(input.start, input.end, input.direction);
        field.scrollTop = input.top; field.scrollLeft = input.left;
      }
    }
    if (range && root.contains(range.anchor) && root.contains(range.focus)) {
      try { document.getSelection()?.setBaseAndExtent(range.anchor, range.start, range.focus, range.end); restored = true; }
      catch { /* A streamed text change may have invalidated this old selection. */ }
    }
    return restored;
  };
}
