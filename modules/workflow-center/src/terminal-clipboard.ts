/** OSC 52 writes only. Never answer requests to read the user's clipboard. */
export function decodeTerminalClipboard(data: string): string | undefined {
  const split = data.indexOf(";");
  if (split < 0 || !["", "c"].includes(data.slice(0, split))) return;
  const encoded = data.slice(split + 1);
  if (!encoded || encoded.length > 43692 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return;
  try {
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    if (!bytes.length || bytes.length > 32768) return;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch { return; }
}
