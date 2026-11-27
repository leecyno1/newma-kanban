import type { ProjectTextMatch, ProjectTextResults } from "./local-session-client";

export type ProjectSearchDraft = { path: string; text: string };

/** Unsaved buffers replace, rather than append to, the same file's disk hits. */
export function mergeProjectContentSearch(disk: ProjectTextResults | undefined, drafts: readonly ProjectSearchDraft[], query: string, caseSensitive: boolean): ProjectTextResults {
  if (!query || query.length > 200 || /[\r\n\0]/.test(query)) return { matches: [], stopped: null };
  const paths = new Set(drafts.map(draft => draft.path));
  const matches: ProjectTextMatch[] = disk?.matches.filter(match => !paths.has(match.path)) || [];
  const expression = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "u" : "iu");
  let draftHits = 0;
  buffers: for (const draft of [...drafts].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    const lines = draft.text.split("\n");
    for (const [index, line] of lines.entries()) {
      const hit = expression.exec(line);
      if (!hit) continue;
      const start = Math.max(0, hit.index - 60);
      matches.push({ path: draft.path, line: index + 1, column: hit.index + 1, matchText: hit[0],
        preview: line.slice(start, hit.index + hit[0].length + 120), matchStart: hit.index - start,
        matchEnd: hit.index - start + hit[0].length, source: "draft" });
      // One extra hit records truncation; later files cannot enter the first 100.
      if (++draftHits > 100) break buffers;
    }
  }
  matches.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);
  return { matches: matches.slice(0, 100), stopped: disk?.stopped || (matches.length > 100 ? "limit" : null) };
}
