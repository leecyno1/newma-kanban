import type { DiffLine } from "./diff-model";

export interface DiffMatch { line: DiffLine; start: number; end: number; index: number }
export function findDiffMatches(lines: DiffLine[], query: string) {
  const matches: DiffMatch[] = [], needle = query.trim();
  if (!needle) return { matches, hasMore: false };
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  for (const line of lines) {
    pattern.lastIndex = 0;
    for (const match of line.text.matchAll(pattern)) {
      if (matches.length === 1000) return { matches, hasMore: true };
      matches.push({ line, start: match.index!, end: match.index! + match[0].length, index: matches.length });
    }
  }
  return { matches, hasMore: false };
}

export const diffSearchEvent = "kb:search-diff";
export interface DiffSearchRequest { query: string; complete: () => void; signal?: AbortSignal }

/** Ask only the first matching patch to expand; its virtual view reports when the hit is mounted. */
export function requestDiffSearch(target: HTMLElement, query: string, complete: () => void, signal?: AbortSignal) {
  if (signal?.aborted || !query.trim()) return false;
  const blocks = [...target.querySelectorAll<HTMLElement>(".kb-diff")];
  if (target.matches(".kb-diff")) blocks.unshift(target);
  for (const block of blocks) {
    const event = new CustomEvent<DiffSearchRequest>(diffSearchEvent, { cancelable: true, detail: { query, complete, signal } });
    if (!block.dispatchEvent(event)) return true;
  }
  return false;
}
