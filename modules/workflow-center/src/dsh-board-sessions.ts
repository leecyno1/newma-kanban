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
export type DshBoardSnapshot = { cards: DshBoardCard[]; hasMore: boolean };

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
  const send = (message: object) => parent.postMessage({ protocol: PROTOCOL, channelId, ...message }, identity.parentOrigin);
  const requestSnapshot = () => { if (bound && !closed) send({ type: "subscribe" }); };
  const receive = (event: MessageEvent) => {
    if (event.source !== parent || event.origin !== identity.parentOrigin) return;
    const message = event.data;
    if (message?.protocol !== PROTOCOL || message.channelId !== channelId) return;
    if (message.type === "snapshot") {
      if (Array.isArray(message.rows)) onSnapshot(decodeSnapshot(message.rows, message.hasMore === true));
      else if (message.rows === null) {
        onSnapshot(undefined);
        pending?.finish("DSH 会话列表正在更新，打开结果待核验。");
      }
    } else if (message.type === "open-result" && pending && pending.id === message.requestId) {
      pending.finish(message.status === "accepted" ? undefined : message.status === "busy"
        ? "DSH 正在打开另一条会话" : "DSH 无法打开所选会话，请检查宿主中的会话列表。");
    }
  };
  window.addEventListener("message", receive);
  return {
    bind() { bound = true; requestSnapshot(); },
    requestSnapshot,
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
        try { send({ type: "open-request", requestId: id, nativeId }); }
        catch { pending?.finish("无法连接 DSH 会话入口"); }
      });
    },
    close() {
      closed = true;
      window.removeEventListener("message", receive);
      pending?.finish("DSH 会话入口已关闭");
    },
  };
}
