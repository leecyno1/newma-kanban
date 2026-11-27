import type { Terminal } from "@xterm/xterm";
import { terminalLineLinks } from "./terminal-line-links";

export function terminalWebUrl(text: string): string | undefined {
  if (!/^https?:\/\//i.test(text) || /[\s\u0000-\u001f\u007f]/u.test(text)) return;
  try {
    const url = new URL(text);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* A partial address is plain terminal text. */ }
}

export function terminalWebReferences(text: string) {
  const links: { text: string; url: string; start: number; end: number }[] = [];
  for (const match of text.matchAll(/(?<![\w/:])https?:\/\/[^\s<>"'`\\\u0000-\u001f\u007f（）「」『』【】《》]+/giu)) {
    let value = match[0].replace(/[.,;!。，；！？、]+$/u, "");
    // Drop prose/Markdown closing brackets, but retain balanced URL brackets.
    while (/[)\]}]$/.test(value)) {
      const end = value.at(-1)!, start = ({ ")": "(", "]": "[", "}": "{" } as const)[end as ")" | "]" | "}"];
      if (value.split(end).length <= value.split(start).length) break;
      value = value.slice(0, -1).replace(/[.,;!。，；！？、]+$/u, "");
    }
    const url = terminalWebUrl(value);
    if (url) links.push({ text: value, url, start: match.index, end: match.index + value.length });
  }
  return links;
}

export function terminalWebLinks(terminal: Pick<Terminal, "buffer" | "cols">, lineNumber: number) {
  return terminalLineLinks(terminal, lineNumber, terminalWebReferences);
}
