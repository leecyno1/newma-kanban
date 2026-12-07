import type { BoardTask } from "./local-session-client";
import type { kanbanHost } from "./kanban-host";

export type DshBoardCard = Pick<BoardTask, "id" | "title" | "project" | "lane" | "disposition" | "running" | "updatedAt"> & {
  source: "dsh";
  tool: "dsh";
  nativeId: string;
  cwd: string;
  waitingFor?: "approval" | "input";
};
export type BoardCard = BoardTask | DshBoardCard;
export type DshHistoryFilter = { query: string; project: string; view: "active" | "attention" | "stale" | "archive" };
type DshBoardHistory = { filter: DshHistoryFilter; attentionCount?: number; cards: DshBoardCard[]; hasMore: boolean; status: "loading" | "ready" | "error" };
export type DshBoardSnapshot = { cards: DshBoardCard[]; hasMore: boolean; supportsHistory?: boolean; filterScope?: string; supportsAttentionSummary?: boolean; attentionAvailable?: boolean; pluginVersion?: string; history?: DshBoardHistory };

const PROTOCOL = "kanban:dsh-sessions:v1";
const LIMIT = 500;

function decodeSnapshot(rows: unknown[], hasMore: boolean): DshBoardSnapshot {
  const cards: DshBoardCard[] = [];
  const seen = new Set<string>();
  for (const value of rows.slice(0, LIMIT)) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    if (typeof row.id !== "string" || !row.id || row.id.length > 256 || seen.has(row.id)) continue;
    seen.add(row.id);
    const cwd = typeof row.cwd === "string" ? row.cwd.slice(0, 4096) : "";
    const running = row.running === true;
    const archived = row.archived === true;
    const waitingFor = !archived && (row.waitingFor === "approval" || row.waitingFor === "input") ? row.waitingFor : undefined;
    cards.push({
      id: "dsh:" + row.id, source: "dsh", tool: "dsh", nativeId: row.id, cwd,
      title: (typeof row.title === "string" && row.title.trim().slice(0, 240)) || row.id,
      project: cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "",
      disposition: archived ? "archive" : "active",
      lane: waitingFor ? "review" : running ? "running" : "incomplete", running, waitingFor,
      updatedAt: typeof row.updatedAt === "number" && row.updatedAt > 0 && row.updatedAt <= 8.64e15
        ? new Date(row.updatedAt).toISOString() : "",
    });
  }
  return { cards, hasMore };
}

/** This bridge only reads catalog metadata and asks the owning DSH UI to navigate. */
export function connectDshBoardSessions(identity: NonNullable<ReturnType<typeof kanbanHost>>,
  onSnapshot: (snapshot?: DshBoardSnapshot) => void) {
  const parent = window.parent;
  if (identity.host !== "dsh" || parent === window) return;
  const channelId = crypto.randomUUID();
  let bound = false, closed = false;
  let pending: { id: string; finish: (message?: string) => void } | undefined;
  let snapshot: DshBoardSnapshot | undefined;
  let scope: string | undefined;
  let filter: DshHistoryFilter | undefined;
  let history: (DshBoardHistory & { queryId: string; cursor?: string }) | undefined;
  let pageRequest: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const send = (message: object) => parent.postMessage({ protocol: PROTOCOL, channelId, ...message }, identity.parentOrigin);
  const publish = () => onSnapshot(snapshot && { ...snapshot, history });
  const clearPageRequest = () => {
    if (pageRequest) clearTimeout(pageRequest.timer);
    pageRequest = undefined;
  };
  const clearHistory = () => { clearPageRequest(); history = undefined; };
  const pageFailed = () => {
    clearPageRequest();
    if (history) history = { ...history, status: "error" };
    publish();
  };
  const requestHistory = (more = false) => {
    if (closed || !scope || !snapshot?.hasMore || !filter || pageRequest || (more && !history?.cursor)) return;
    const id = crypto.randomUUID();
    const previous = more ? history : undefined;
    const queryId = previous?.queryId ?? id;
    history = { queryId, filter, attentionCount: previous?.attentionCount, cards: previous?.cards ?? [], hasMore: previous?.hasMore ?? false, cursor: previous?.cursor, status: "loading" };
    pageRequest = { id, timer: setTimeout(pageFailed, 8000) };
    try {
      send({ type: "history-request", scope, queryId, requestId: id,
        ...(previous ? { cursor: previous.cursor } : { filter }) });
      publish();
    } catch { pageFailed(); }
  };
  const requestSnapshot = () => {
    if (bound && !closed) send({ type: "subscribe", history: true });
  };
  const receive = (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== identity.parentOrigin) return;
    const message = event.data;
    if (message?.protocol !== PROTOCOL || message.channelId !== channelId) return;
    if (message.type === "snapshot") {
      if (Array.isArray(message.rows)) {
        const nextScope = typeof message.historyScope === "string" && message.historyScope.length <= 100 ? message.historyScope : undefined;
        const nextHasMore = message.hasMore === true;
        if (scope && scope !== nextScope) pending?.finish("DSH 会话列表正在更新，打开结果待核验。");
        if (scope !== nextScope || !nextHasMore) clearHistory();
        scope = nextScope;
        snapshot = { ...decodeSnapshot(message.rows, nextHasMore), supportsHistory: !!scope,
          filterScope: scope && typeof message.filterScope === "string" && /^[\w-]{1,100}$/.test(message.filterScope) ? message.filterScope : undefined,
          supportsAttentionSummary: !!scope && message.attentionSummary === true,
          attentionAvailable: typeof message.attentionAvailable === "boolean" ? message.attentionAvailable : undefined,
          pluginVersion: typeof message.pluginVersion === "string" ? message.pluginVersion.slice(0, 64) : undefined };
        if (scope && nextHasMore && filter && !history) requestHistory();
        else publish();
      } else if (message.rows === null) {
        scope = undefined;
        snapshot = undefined;
        clearHistory();
        publish();
        pending?.finish("DSH 会话列表正在更新，打开结果待核验。");
      }
    } else if (message.type === "history-page" && scope && message.scope === scope && history
      && pageRequest?.id === message.requestId && Array.isArray(message.rows)) {
      clearPageRequest();
      const cursor = typeof message.nextCursor === "string" && message.nextCursor.length <= 100 ? message.nextCursor : undefined;
      const cards = new Map(history.cards.map(card => [card.id, card]));
      for (const card of decodeSnapshot(message.rows, false).cards) cards.set(card.id, card);
      const attentionCount = Number.isSafeInteger(message.attentionCount) && message.attentionCount >= 0 ? message.attentionCount : undefined;
      history = { ...history, attentionCount, cards: [...cards.values()], cursor, hasMore: !!cursor, status: "ready" };
      publish();
    } else if (message.type === "history-attention" && scope && message.scope === scope && history && history.queryId === message.queryId
      && Number.isSafeInteger(message.attentionCount) && message.attentionCount >= 0) {
      history = { ...history, attentionCount: message.attentionCount };
      publish();
    } else if (message.type === "history-invalidated" && scope && message.scope === scope && history?.queryId === message.queryId) {
      clearHistory();
      requestHistory();
    } else if (message.type === "open-result" && pending && pending.id === message.requestId) {
      pending.finish(message.status === "accepted" ? undefined : message.status === "busy"
        ? "DSH 正在打开另一条会话" : "DSH 无法打开所选会话，请检查宿主中的会话列表。");
    }
  };
  window.addEventListener("message", receive);
  return {
    bind() { bound = true; requestSnapshot(); },
    requestSnapshot,
    setHistoryFilter(next?: DshHistoryFilter) {
      if (next?.query === filter?.query && next?.project === filter?.project && next?.view === filter?.view) return;
      if (!next && scope && history) send({ type: "history-cancel", scope, requestId: history.queryId });
      filter = next;
      clearHistory();
      if (scope && snapshot?.hasMore && filter) requestHistory();
      else if (snapshot) publish();
    },
    loadHistory() { requestHistory(!!history?.cursor); },
    async open(nativeId: string) {
      if (!bound || closed) throw Error("DSH 会话入口暂不可用");
      if (pending) throw Error("DSH 正在打开会话");
      const id = crypto.randomUUID();
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => pending?.finish("打开结果待核验，请查看 DSH。"), 8000);
        pending = { id, finish(message) {
          clearTimeout(timeout);
          pending = undefined;
          if (message) reject(Error(message)); else resolve();
        } };
        try { send({ type: "open-request", requestId: id, nativeId,
          ...(scope ? { scope, queryId: history?.queryId } : {}) }); }
        catch { pending?.finish("无法连接 DSH 会话入口"); }
      });
    },
    close() {
      closed = true;
      clearHistory();
      window.removeEventListener("message", receive);
      pending?.finish("DSH 会话入口已关闭");
    },
  };
}
