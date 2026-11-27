/** Only the current visible composer's existing picker can accept a routed drop. */
export function conversationAttachmentInput(root: HTMLElement | null) {
  return Array.from(root?.querySelectorAll<HTMLInputElement>("input[data-kb-attachment-input]:not(:disabled)") || [])
    .find(input => !input.parentElement?.closest('[hidden], [inert], details:not([open])'));
}

export function requestConversationAttachments(input: HTMLInputElement, files: File[]) {
  const event = new CustomEvent("kb:attachment-files", { detail: files, cancelable: true });
  input.closest("[data-kb-attachment-picker]")?.dispatchEvent(event);
  return event.defaultPrevented;
}
