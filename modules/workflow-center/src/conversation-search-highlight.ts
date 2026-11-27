import { useEffect, type RefObject } from "react";

const highlightName = "newma-conversation-search";
const owners = new WeakMap<Highlight, number>();
const blocks = "p,pre,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,div,br,hr,details,summary";
const excluded = "button,input,textarea,select,script,style,header,[hidden],[aria-hidden=true],.kb-code-block > div,.kb-diff-toolbar,.kb-diff-search,.kb-diff-number,.kb-diff-sign";

function detailsSummary(node: Element) {
  return [...node.children].find(child => child.tagName === "SUMMARY");
}

function hiddenRoot(root: HTMLElement) {
  if (root.closest("[hidden],[aria-hidden=true]")) return true;
  for (let parent = root.parentElement; parent; parent = parent.parentElement) {
    if (parent.tagName === "DETAILS" && !parent.hasAttribute("open") && !detailsSummary(parent)?.contains(root)) return true;
  }
  return false;
}

/** Find rendered text, including inline Markdown/token spans, without altering the DOM. */
export function conversationTextRanges(root: HTMLElement, query: string, limit = Infinity): Range[] {
  const needle = query.trim();
  if (!needle || hiddenRoot(root)) return [];
  const pattern = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  const ranges: Range[] = [];
  let nodes: { node: Text; start: number; end: number }[] = [], text = "";
  const flush = () => {
    pattern.lastIndex = 0;
    let from = 0, to = 0;
    for (const match of text.matchAll(pattern)) {
      if (ranges.length >= limit) break;
      const start = match.index!, end = start + match[0].length;
      while (nodes[from] && nodes[from]!.end <= start) from++;
      to = Math.max(to, from);
      while (nodes[to] && nodes[to]!.end < end) to++;
      const first = nodes[from], last = nodes[to];
      if (!first || !last) continue;
      const range = root.ownerDocument.createRange();
      range.setStart(first.node, start - first.start); range.setEnd(last.node, end - last.start);
      ranges.push(range);
    }
    nodes = []; text = "";
  };
  const visit = (node: Node) => {
    if (ranges.length >= limit) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent || "";
      if (value) { nodes.push({ node: node as Text, start: text.length, end: text.length + value.length }); text += value; }
      return;
    }
    if (!(node instanceof Element)) return;
    // Controls and block boundaries must not join unrelated words into a false match.
    if (node.matches(excluded)) { flush(); return; }
    if (node.tagName === "DETAILS" && !node.hasAttribute("open")) {
      flush();
      const summary = detailsSummary(node);
      if (summary) visit(summary);
      flush(); return;
    }
    const block = node.matches(blocks);
    if (block) flush();
    for (const child of node.childNodes) visit(child);
    if (block) flush();
  };
  visit(root); flush();
  return ranges;
}

type SearchWatch = { update: () => void; active: boolean };
const conversationObservers = new WeakMap<HTMLElement, ConversationSearchObserver>();

/** One observer per conversation, even when hundreds of messages match. */
class ConversationSearchObserver {
  private roots = new Map<Node, Set<SearchWatch>>();
  private pending = new Set<SearchWatch>();
  private frame = 0;
  private observer = new MutationObserver(records => {
    for (const record of records) {
      // Visibility can change above a watched message without changing its text.
      if (record.type === "attributes") {
        for (const [root, watches] of this.roots) {
          if (record.target.contains(root)) for (const watch of watches) this.schedule(watch);
        }
      }
      for (let node: Node | null = record.target; node; node = node.parentNode) {
        for (const watch of this.roots.get(node) || []) this.schedule(watch);
        if (node === this.surface) break;
      }
    }
  });
  private reparent = () => {
    for (const watches of this.roots.values()) for (const watch of watches) this.schedule(watch);
  };
  constructor(private surface: HTMLElement) {
    this.observer.observe(surface, { subtree: true, childList: true, characterData: true,
      attributes: true, attributeFilter: ["open", "hidden", "aria-hidden"] });
    surface.addEventListener("kb:conversation-reparented", this.reparent);
  }
  private schedule(watch: SearchWatch) {
    this.pending.add(watch);
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      const ready = [...this.pending]; this.pending.clear();
      for (const item of ready) if (item.active) item.update();
    });
  }
  add(root: HTMLElement, update: () => void) {
    const watch = { update, active: true };
    let watches = this.roots.get(root);
    if (!watches) this.roots.set(root, watches = new Set());
    watches.add(watch);
    return () => {
      watch.active = false; this.pending.delete(watch); watches.delete(watch);
      if (!watches.size) this.roots.delete(root);
      if (this.roots.size) return;
      this.observer.disconnect(); this.surface.removeEventListener("kb:conversation-reparented", this.reparent);
      cancelAnimationFrame(this.frame); this.frame = 0;
      conversationObservers.delete(this.surface);
    };
  }
}

/** Observe just the selected body; optional navigation also works without CSS highlights. */
export function observeConversationSearchHighlight(root: HTMLElement, query: string, matches?: (ranges: Range[]) => void, limit = Infinity) {
  if (!query.trim()) return () => {};
  const registry = typeof Highlight !== "undefined" && typeof CSS !== "undefined" ? CSS.highlights : undefined;
  const highlight = registry ? registry.get(highlightName) || new Highlight() : undefined;
  if (!highlight && !matches) return () => {};
  if (highlight) {
    owners.set(highlight, (owners.get(highlight) || 0) + 1);
    registry!.set(highlightName, highlight);
  }
  let ranges: Range[] = [];
  const clear = () => { for (const range of ranges) highlight?.delete(range); ranges = []; };
  const update = () => {
    clear();
    ranges = conversationTextRanges(root, query, limit);
    for (const range of ranges) highlight?.add(range);
    matches?.(ranges);
  };
  update();
  const surface = root.closest<HTMLElement>("[data-kb-conversation-surface]") || root;
  let observer = conversationObservers.get(surface);
  if (!observer) { observer = new ConversationSearchObserver(surface); conversationObservers.set(surface, observer); }
  const stop = observer.add(root, update);
  return () => {
    stop(); clear();
    if (!highlight) return;
    const remaining = (owners.get(highlight) || 1) - 1;
    owners.set(highlight, remaining);
    if (!remaining && registry!.get(highlightName) === highlight) registry!.delete(highlightName);
  };
}

export function useConversationSearchHighlight(body: RefObject<HTMLElement | null>, query: string) {
  useEffect(() => {
    if (body.current) return observeConversationSearchHighlight(body.current, query);
  }, [body, query]);
}
