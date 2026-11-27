import type { Terminal } from "@xterm/xterm";
import { isFileReference } from "./file-reference";
import { terminalLineLinks } from "./terminal-line-links";

const locationSuffix = /^(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)/;

/** OSC8 supplies a URI, not the displayed label or a literal shell path. */
export function terminalFileUrl(text: string): string | undefined {
  if (text.length > 4096 || !/^file:\//i.test(text) || /[\u0000-\u001f\u007f]/u.test(text)) return;
  try {
    const url = new URL(text);
    if (url.protocol !== "file:" || url.hostname && url.hostname !== "localhost" || url.search
        || !url.pathname || url.pathname.endsWith("/") || url.hash && !/^#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/.test(url.hash)) return;
    const path = decodeURIComponent(url.pathname);
    if (path.startsWith("//") || /[\u0000-\u001f\u007f]/u.test(path)) return;
    // Actual file type, path and original-project ownership stay server-side.
    return url.href.length <= 4096 ? url.href : undefined;
  } catch { /* Invalid or nonlocal URIs remain ordinary terminal text. */ }
}

export function terminalFileReferences(text: string) {
  const links: { text: string; reference: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/`[^`\r\n]+`|"[^"\r\n]+"|'[^'\r\n]+'|[^\s`"'<>\[\]{}(),;|]+/gu)) {
    const raw = match[0], quoted = /^[`"']/.test(raw);
    const suffix = quoted ? locationSuffix.exec(text.slice(match.index + raw.length))?.[0] || "" : "";
    const path = quoted ? raw.slice(1, -1) + suffix : raw.replace(/[.:]+$/, "");
    // Literal terminal names must not decode a percent sign or become web URLs.
    const reference = path.startsWith("file:") ? path : encodeURIComponent(path);
    if (path.length > 4096 || !isFileReference(reference)) continue;
    links.push({ text: path, reference, start: match.index, end: match.index + (quoted ? raw.length + suffix.length : path.length) });
  }
  return links;
}

export function terminalFileLinks(terminal: Pick<Terminal, "buffer" | "cols">, lineNumber: number) {
  return terminalLineLinks(terminal, lineNumber, terminalFileReferences);
}
