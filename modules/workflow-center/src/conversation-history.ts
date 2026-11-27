import type { LocalMessage, LocalMessages } from "./local-session-client";
import { sameSnapshotValue } from "./snapshot-equality";

function compare(a: LocalMessage, b: LocalMessage) {
  return a.order![0] - b.order![0] || a.order![1] - b.order![1];
}

function sameMessage(a: LocalMessage, b: LocalMessage) {
  return a.id === b.id && a.text === b.text && a.role === b.role && a.timestamp === b.timestamp
    && a.truncated === b.truncated && a.textDetailAvailable === b.textDetailAvailable
    && a.order![0] === b.order![0] && a.order![1] === b.order![1]
    && a.codexItem?.turnId === b.codexItem?.turnId && a.codexItem?.itemId === b.codexItem?.itemId
    && a.toolsTruncated === b.toolsTruncated && sameSnapshotValue(a.tools, b.tools);
}

/** Latest windows replace their covered tail; earlier pages never overwrite a newer streaming value. */
export function mergeConversationHistory(previous: LocalMessages | undefined, page: LocalMessages, older = false): LocalMessages {
  if (previous?.session.id === page.session.id && (previous.session.stateObservedAt || 0) > (page.session.stateObservedAt || 0))
    page = { ...page, session: previous.session };
  if (older && previous?.session.id === page.session.id && (!page.sourceId || !previous.sourceId
    || ![...previous.messages, ...page.messages].every(m => m.id && m.order)))
    throw new Error("历史记录缺少稳定标识，已保留当前对话，请重新载入最近对话");
  if (!previous || previous.session.id !== page.session.id || !page.sourceId || !previous.sourceId) return page;
  if (previous.sourceId !== page.sourceId) return older ? previous : { ...page, resetNote: "原记录已变更，已重新载入最近对话。" };
  if (![...previous.messages, ...page.messages].every(m => m.id && m.order)) return page;
  const latestIds = !older && page.nextCursor && previous.messages.length ? new Set(page.messages.map(message => message.id)) : undefined;
  if (!older && page.nextCursor && previous.messages.length &&
    (!page.messages.length || previous.historyGap || !previous.messages.some(message => latestIds!.has(message.id)))) {
    const gap = previous.historyGap || { cursor: page.nextCursor, headCursor: page.nextCursor, olderCursor: previous.nextCursor,
      anchorIds: previous.messages.map(message => message.id!) };
    const byId = new Map(previous.messages.map(message => [message.id!, message]));
    let changed = false;
    page.messages.forEach(message => {
      const old = byId.get(message.id!);
      if (!old || !sameMessage(message, old)) { byId.set(message.id!, message); changed = true; }
    });
    const anchors = new Set(gap.anchorIds);
    const overlaps = page.messages.some(message => anchors.has(message.id!));
    const content = { ...previous, session: page.session, historyNote: page.historyNote, toolHistory: page.toolHistory,
      messages: changed ? [...byId.values()].sort(compare) : previous.messages,
      historyGap: overlaps ? undefined : page.nextCursor === gap.headCursor ? gap
        : { ...gap, headCursor: page.nextCursor, cursor: page.nextCursor },
      resetNote: overlaps ? undefined : "最近记录有未读取的区间，已保留对话；历史可能不完整。" };
    // A pending gap is metadata, not a reason to rebuild unchanged message bodies
    // and search caches on every source heartbeat.
    if (!changed && content.historyGap === previous.historyGap && content.historyNote === previous.historyNote
      && content.toolHistory === previous.toolHistory
      && content.resetNote === previous.resetNote)
      return sameSnapshotValue(content.session, previous.session) ? previous : content;
    return content;
  }
  let content: LocalMessages;
  if (older) {
    const byId = new Map(page.messages.map(m => [m.id!, m]));
    previous.messages.forEach(m => byId.set(m.id!, m));
    content = { ...previous, nextCursor: page.nextCursor, messages: [...byId.values()].sort(compare) };
  } else if (!page.nextCursor) {
    content = page; // The complete source fits in this window, including deletions.
  } else {
    const ids = new Set(page.messages.map(m => m.id));
    const first = page.messages[0]!;
    const prefix = previous.messages.filter(m => !ids.has(m.id) && compare(m, first) < 0);
    const byId = new Map(previous.messages.map(message => [message.id, message]));
    const tail = page.messages.map(message => {
      const old = byId.get(message.id);
      return old && sameMessage(message, old) ? old : message;
    });
    const unchanged = prefix.length + tail.length === previous.messages.length
      && prefix.every((message, index) => message === previous.messages[index])
      && tail.every((message, index) => message === previous.messages[prefix.length + index]);
    const messages = unchanged ? previous.messages : [...prefix, ...tail];
    content = { ...page, nextCursor: previous.nextCursor, resetNote: previous.resetNote, messages };
    if (unchanged && content.historyNote === previous.historyNote && content.toolHistory === previous.toolHistory)
      return sameSnapshotValue(content.session, previous.session) ? previous : content;
    return content;
  }
  // Preserve message objects without discarding newer session/connection state.
  const sameMessages = content.messages.length === previous.messages.length
    && content.messages.every((m, i) => sameMessage(m, previous.messages[i]!));
  if (sameMessages) {
    const same = content.sourceId === previous.sourceId && content.nextCursor === previous.nextCursor
      && content.historyNote === previous.historyNote && content.resetNote === previous.resetNote
      && content.toolHistory === previous.toolHistory;
    return same && sameSnapshotValue(content.session, previous.session) ? previous : { ...content, messages: previous.messages };
  }
  const byId = new Map(previous.messages.map(message => [message.id, message]));
  return { ...content, messages: content.messages.map(message => {
    const old = byId.get(message.id);
    return old && sameMessage(message, old) ? old : message;
  }) };
}

/** A bounded page read across a gap never implies the unseen records are empty. */
export function mergeConversationGap(previous: LocalMessages, page: LocalMessages): LocalMessages {
  const gap = previous.historyGap;
  if (!gap || previous.sourceId !== page.sourceId || page.session.id !== previous.session.id
    || !page.messages.every(message => message.id && message.order)) throw new Error("原记录已变更，请重新载入最近对话");
  const byId = new Map(page.messages.map(message => [message.id!, message]));
  previous.messages.forEach(message => byId.set(message.id!, message));
  const anchors = new Set(gap.anchorIds);
  const overlaps = page.messages.some(message => anchors.has(message.id!));
  return { ...previous, messages: [...byId.values()].sort(compare),
    historyGap: !overlaps && page.nextCursor ? { ...gap, cursor: page.nextCursor } : undefined,
    nextCursor: gap.olderCursor,
    resetNote: overlaps ? undefined : page.nextCursor ? "最近记录有未读取的区间，已保留对话；历史可能不完整。"
      : "无法确认历史连续性；请重新载入最近对话核验。" };
}
