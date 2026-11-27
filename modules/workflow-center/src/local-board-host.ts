import { conversationTaskId, parseHistoryLocation, type HistoryLocation } from "./task-conversation-route";

const PROTOCOL = "newma:mod-host:v1";
const loopback = (hostname: string) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);

/** Direct, reviewed local-connector view. Never transports a token, prompt or CLI session ID. */
export function localBoardHostIdentity(href = window.location.href) {
  const url = new URL(href), query = url.searchParams;
  if (query.get("host") !== "newma" || !loopback(url.hostname)) return;
  try {
    const parent = new URL(query.get("parentOrigin") || "");
    const projectId = query.get("project") || "", workspaceId = query.get("workspace") || "";
    if (!["http:", "https:"].includes(parent.protocol) || !loopback(parent.hostname)
      || parent.origin !== query.get("parentOrigin") || parent.origin === url.origin
      || !/^[a-z][a-z0-9-]{1,47}$/.test(projectId) || !workspaceId || workspaceId.length > 256) return;
    return { parentOrigin: parent.origin, projectId, workspaceId, modId: "workflow-sessions" };
  } catch { return; }
}

export function connectLocalBoardHost(availability: (available: boolean) => void) {
  const identity = localBoardHostIdentity();
  if (!identity || window.parent === window) return;
  let closed = false;
  let historyOpen = false;
  const waiting = new Map<string, { type: string; finish: (value: any) => void; timer: number }>();
  const receive = (event: MessageEvent) => {
    const data = event.data;
    if (event.source !== window.parent || event.origin !== identity.parentOrigin || !data
      || data.protocol !== PROTOCOL || data.modId !== identity.modId || data.projectId !== identity.projectId
      || data.workspaceId !== identity.workspaceId) return;
    const pending = waiting.get(data.requestId);
    if (!pending || data.type !== pending.type) return;
    window.clearTimeout(pending.timer); waiting.delete(data.requestId); pending.finish(data);
  };
  window.addEventListener("message", receive);
  const request = (type: string, input?: { taskId: string; history?: HistoryLocation }) => {
    return new Promise<any>((resolve, reject) => {
      if (closed) { reject(new Error("看板连接已关闭")); return; }
      const requestId = crypto.randomUUID();
      const timer = window.setTimeout(() => { waiting.delete(requestId); reject(new Error("右侧打开未确认；请查看对话区后重试，不会自动发送消息")); }, 9000);
      waiting.set(requestId, { type: type.replace(/-request$/, "-result"), timer, finish: resolve });
      window.parent.postMessage({ type, protocol: PROTOCOL, requestId, projectId: identity.projectId,
        workspaceId: identity.workspaceId, modId: identity.modId, ...(input ? { input } : {}) }, identity.parentOrigin);
    });
  };
  void request("newma:local-board-capabilities-request").then(result => {
    historyOpen = result.ok === true && result.capabilities?.includes("local.history.open") === true;
    if (!closed) availability(result.ok === true && result.capabilities?.includes("local.tasks.open") === true);
  }).catch(() => { if (!closed) availability(false); });
  return {
    async open(taskId: string, history?: HistoryLocation) {
      if (conversationTaskId(new URLSearchParams({ task: taskId }).toString()) !== taskId) throw new Error("无效任务标识");
      if (history && !parseHistoryLocation(history)) throw new Error("无效历史位置");
      const result = await request("newma:local-task-open-request", { taskId, ...(history && historyOpen ? { history } : {}) });
      if (!result.ok || result.result?.opened !== true || result.result.taskId !== taskId) {
        throw new Error(result.error === "busy" ? "当前有看板请求等待结果，请稍后切换" : "右侧对话未打开；可从卡片菜单打开详情");
      }
      return !history || historyOpen;
    },
    close() {
      closed = true; window.removeEventListener("message", receive);
      for (const pending of waiting.values()) { window.clearTimeout(pending.timer); pending.finish({ ok: false }); }
      waiting.clear();
    },
  };
}

function conversationPanelIdentity() {
  if (window.parent === window) return;
  const query = new URLSearchParams(window.location.search), hash = new URLSearchParams(window.location.hash.slice(1));
  const taskId = conversationTaskId(window.location.hash), requestId = hash.get("request") || "";
  try {
    const parent = new URL(query.get("panelParentOrigin") || "");
    if (!loopback(window.location.hostname) || !loopback(parent.hostname) || parent.origin !== query.get("panelParentOrigin")
      || !["http:", "https:"].includes(parent.protocol) || parent.origin === window.location.origin
      || !taskId || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(requestId)) return;
    return { parentOrigin: parent.origin, taskId, requestId };
  } catch { /* Independent views have no parent contract. */ }
}

/** A presentation acknowledgement, not a connection grant or an Agent execution. */
export function notifyConversationPanel(type: "ready" | "closed") {
  const identity = conversationPanelIdentity();
  if (identity) window.parent.postMessage({ type: `newma:local-conversation-${type}`, protocol: "newma:local-conversation:v1", taskId: identity.taskId, requestId: identity.requestId }, identity.parentOrigin);
}

export function conversationPanelVisibility(event: MessageEvent): boolean | undefined {
  const data = event.data, identity = conversationPanelIdentity();
  if (!identity || event.source !== window.parent || event.origin !== identity.parentOrigin
    || !data || data.protocol !== "newma:local-conversation:v1" || data.type !== "newma:local-conversation-visibility"
    || data.taskId !== identity.taskId || data.requestId !== identity.requestId || typeof data.visible !== "boolean") return;
  return data.visible;
}
