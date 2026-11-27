export interface ProjectMention { start: number; end: number; query: string }

// Only a standalone @ token; email addresses and selected text are ordinary input.
export function projectMention(text: string, start: number, end = start): ProjectMention | undefined {
  if (start !== end || start < 0 || start > text.length) return;
  const match = /(?:^|[\s([{])@([^\s@<>"'`,;()\[\]{}]*)$/u.exec(text.slice(0, start));
  if (!match || match[1]!.length > 200) return;
  const tail = /^[^\s@<>"'`,;()\[\]{}]*/u.exec(text.slice(start))![0];
  return { start: start - match[1]!.length - 1, end: start + tail.length, query: match[1]! };
}

export function insertProjectMention(text: string, mention: ProjectMention, path: string) {
  const reference = /\s/.test(path) ? `@"${path}"` : "@" + path;
  const suffix = text.slice(mention.end);
  const inserted = reference + (!suffix || !/^\s/u.test(suffix) ? " " : "");
  return { text: text.slice(0, mention.start) + inserted + suffix, cursor: mention.start + inserted.length };
}
