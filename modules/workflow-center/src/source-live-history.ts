import type { SourceLiveTool } from "./local-session-client";
export type LiveHistoryMessage = { id: string; role: "user" | "assistant"; text: string; truncated?: boolean; textDetailAvailable?: boolean; tools?: SourceLiveTool[]; toolsTruncated?: boolean };
type LiveBridge = { older: LiveHistoryMessage[]; newer: LiveHistoryMessage[]; cursor: string | null; seen: string[] };
export type LiveHistory = { messages: LiveHistoryMessage[]; cursor: string | null; gap: boolean; seen: string[]; cursorUnavailable: boolean; bridge?: LiveBridge };

function sameTools(previous?: SourceLiveTool[], next?: SourceLiveTool[]) {
  if (previous === next) return true;
  return !!previous && !!next && previous.length === next.length && previous.every((tool, index) => {
    const current = next[index]!;
    return tool.id === current.id && tool.name === current.name && tool.status === current.status && tool.path === current.path
      && tool.label === current.label && tool.historyDetail === current.historyDetail && tool.detailAvailable === current.detailAvailable;
  });
}

function sameMessage(old: LiveHistoryMessage, current: LiveHistoryMessage) {
  return old.id === current.id && old.role === current.role && old.text === current.text && old.truncated === current.truncated
    && old.textDetailAvailable === current.textDetailAvailable && old.toolsTruncated === current.toolsTruncated && sameTools(old.tools, current.tools);
}

function reuseMessages(previous: LiveHistoryMessage[], next: LiveHistoryMessage[]): LiveHistoryMessage[] {
  if (previous.length === next.length && previous.every((old, index) => sameMessage(old, next[index]!))) return previous;
  const existing = new Map(previous.map(message => [message.id, message]));
  return next.map(message => {
    const old = existing.get(message.id);
    return old && sameMessage(old, message) ? old : message;
  });
}

export function initialLiveHistory(messages: LiveHistoryMessage[], cursor: string | null, cursorUnavailable = false): LiveHistory {
  return { messages, cursor, gap: false, seen: [], cursorUnavailable };
}

export function mergeLiveWindow(previous: LiveHistory, messages: LiveHistoryMessage[], cursor: string | null): LiveHistory {
  if (previous.gap && previous.bridge) {
    const bridge = previous.bridge;
    const incoming = new Set(messages.map(message => message.id));
    const incomingById = new Map(messages.map(message => [message.id, message]));
    const older = bridge.older.map(message => {
      const current = incomingById.get(message.id);
      return current && !sameMessage(message, current) ? current : message;
    });
    const overlap = bridge.newer.findIndex(message => incoming.has(message.id));
    const oldIds = new Set(bridge.older.map(message => message.id));
    const newerIds = new Set(bridge.newer.map(message => message.id));
    const newer = overlap < 0
      ? [...bridge.newer, ...messages.filter(message => !oldIds.has(message.id) && !newerIds.has(message.id))]
      : [...bridge.newer.slice(0, overlap).filter(message => !incoming.has(message.id)), ...messages.filter(message => !oldIds.has(message.id))];
    const next = { ...bridge, older, newer, cursor: overlap < 0 ? null : bridge.cursor };
    return { ...previous, messages: reuseMessages(previous.messages, [...older, ...newer]), bridge: next };
  }
  if (!previous.messages.length && !previous.gap) {
    if (!messages.length && previous.seen.length) return previous;
    if (!previous.seen.length) return initialLiveHistory(reuseMessages(previous.messages, messages), cursor, previous.cursorUnavailable && !cursor);
  }
  const incoming = new Set(messages.map(message => message.id));
  const overlap = previous.messages.findIndex(message => incoming.has(message.id));
  if (overlap < 0) {
    const bridge = { older: previous.messages, newer: messages, cursor: previous.messages.length ? cursor : null, seen: [] };
    return { ...previous, messages: [...previous.messages, ...messages], gap: true, bridge };
  }
  // The first overlap proves the prefix is absent from the incoming window.
  // Compare/reuse only the changing tail instead of walking every old message.
  const tail = reuseMessages(previous.messages.slice(overlap), messages);
  const unchanged = previous.messages.length === overlap + tail.length
    && tail.every((message, index) => message === previous.messages[overlap + index]);
  const merged = unchanged ? previous.messages : [...previous.messages.slice(0, overlap), ...tail];
  return { ...previous, messages: merged,
    cursor: previous.cursorUnavailable && cursor ? cursor : previous.cursor,
    cursorUnavailable: previous.cursorUnavailable && !cursor };
}

export function prependLiveHistory(previous: LiveHistory, cursor: string, messages: LiveHistoryMessage[], nextCursor: string | null): LiveHistory {
  if (previous.gap) {
    const bridge = previous.bridge;
    if (!bridge || bridge.cursor !== cursor) return previous;
    assertLiveHistoryCursor(previous, cursor, nextCursor);
    const olderIds = new Set(bridge.older.map(message => message.id));
    const newerIds = new Set(bridge.newer.map(message => message.id));
    const anchor = bridge.older.at(-1)?.id;
    const oldMatches = messages.filter(message => olderIds.has(message.id));
    const oldTail = bridge.older.slice(bridge.older.length - oldMatches.length);
    const crossesAnchor = !!anchor && oldMatches.at(-1)?.id === anchor
      && oldMatches.every((message, index) => message.id === oldTail[index]?.id);
    if (crossesAnchor) {
      const olderById = new Map(bridge.older.map(message => [message.id, message]));
      const page = messages.filter(message => !newerIds.has(message.id)).map(message => olderById.get(message.id) || message);
      const pageIds = new Set(page.map(message => message.id));
      return { ...previous, gap: false, bridge: undefined,
        messages: reuseMessages(previous.messages, [...bridge.older.filter(message => !pageIds.has(message.id)), ...page, ...bridge.newer]) };
    }
    const newer = [...messages.filter(message => !olderIds.has(message.id) && !newerIds.has(message.id)), ...bridge.newer];
    const conflicting = messages.some(message => olderIds.has(message.id));
    const updated = { ...bridge, newer, cursor: conflicting ? null : nextCursor, seen: [...bridge.seen, cursor] };
    return { ...previous, messages: reuseMessages(previous.messages, [...bridge.older, ...newer]), bridge: updated };
  }
  if (previous.cursor !== cursor) return previous;
  assertLiveHistoryCursor(previous, cursor, nextCursor);
  const existing = new Set(previous.messages.map(message => message.id));
  return { ...previous, messages: reuseMessages(previous.messages, [...messages.filter(message => !existing.has(message.id)), ...previous.messages]), cursor: nextCursor, seen: [...previous.seen, cursor] };
}

export function assertLiveHistoryCursor(previous: LiveHistory, cursor: string, nextCursor: string | null) {
  const seen = previous.gap ? previous.bridge?.seen || [] : previous.seen;
  if (nextCursor && (nextCursor === cursor || seen.includes(nextCursor)))
    throw new Error("历史位置重复，请重新载入原端");
}
