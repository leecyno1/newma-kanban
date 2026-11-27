export const MAX_TERMINAL_INPUT_BYTES = 32768;

/** Match the pinned xterm paste encoder: CRLF/LF become CR, then optional markers. */
export function terminalPasteBytes(text: string, bracketed: boolean): number {
  return new TextEncoder().encode(text.replace(/\r?\n/g, "\r")).length + (bracketed ? 12 : 0);
}

export function terminalPasteNeedsPreview(text: string, bracketed: boolean): boolean {
  return /[\r\n\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
    || terminalPasteBytes(text, bracketed) > MAX_TERMINAL_INPUT_BYTES;
}
