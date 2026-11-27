import { sessionBoardSnapshotSchema, sessionBoardOpenSchema, sessionBoardOpenedSchema, type SessionBoardOpen, type SessionBoardSnapshot } from "@newma-desk/contracts";
import { newmaHostIdentityFromLocation, type NewmaHostIdentity } from "./hostBridge";

export function readNewmaSessions(options: {
  identity?: NewmaHostIdentity | null; target?: Window; isCurrent?: () => boolean;
} = {}): Promise<SessionBoardSnapshot> {
  const identity = options.identity === undefined ? newmaHostIdentityFromLocation() : options.identity;
  const target = options.target ?? window.parent;
  if (!identity || target === window || identity.parentOrigin === "file://") {
    return Promise.reject(new Error("未连接支持会话看板的 newma Web 宿主；独立 Desk 暂不读取 Hermes 登录凭据。"));
  }
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const cleanup = () => { window.clearTimeout(timer); window.removeEventListener("message", receive); };
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== target || event.origin !== identity.parentMessageOrigin || !data
        || data.type !== "newma:sessions-result" || data.protocol !== "newma:mod-host:v1"
        || data.requestId !== requestId || data.projectId !== identity.projectId
        || data.workspaceId !== identity.workspaceId || data.modId !== "workflow-sessions") return;
      cleanup();
      if (options.isCurrent && !options.isCurrent()) { reject(new Error("看板已切换，请重新读取会话。")); return; }
      if (data.ok !== true) { reject(new Error("newma 无法读取当前会话，请检查登录或 Profile 后重试。")); return; }
      const parsed = sessionBoardSnapshotSchema.safeParse(data.snapshot);
      if (!parsed.success || parsed.data.sessions.some((row) => {
        const link = new URL(row.url);
        return link.origin !== identity.parentOrigin || Boolean(link.username || link.password);
      })) { reject(new Error("宿主返回的会话数据或跳转地址不符合约定。")); return; }
      resolve(parsed.data);
    };
    const timer = window.setTimeout(() => {
      cleanup(); reject(new Error("宿主未响应会话读取，请确认 newma 和 Desk 均已加载看板接入版本。"));
    }, 10000);
    window.addEventListener("message", receive);
    target.postMessage({ type: "newma:sessions-request", protocol: "newma:mod-host:v1", requestId,
      projectId: identity.projectId, workspaceId: identity.workspaceId, modId: "workflow-sessions" }, identity.parentTargetOrigin);
  });
}

/** Navigation only. The host retains the transcript, composer and execution authority. */
export function openNewmaSession(input: SessionBoardOpen, options: {
  identity?: NewmaHostIdentity | null; target?: Window; isCurrent?: () => boolean;
} = {}) {
  const parsed = sessionBoardOpenSchema.safeParse(input);
  const identity = options.identity === undefined ? newmaHostIdentityFromLocation() : options.identity;
  const target = options.target ?? window.parent;
  if (!parsed.success) return Promise.reject(new Error("会话标识不符合约定。"));
  if (!identity || target === window || identity.parentOrigin === "file://") {
    return Promise.reject(new Error("未连接 newma 右侧对话区。"));
  }
  return new Promise<SessionBoardOpen & { opened: true }>((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const cleanup = () => { window.clearTimeout(timer); window.removeEventListener("message", receive); };
    const receive = (event: MessageEvent) => {
      const data = event.data;
      if (event.source !== target || event.origin !== identity.parentMessageOrigin || !data
        || data.type !== "newma:session-open-result" || data.protocol !== "newma:mod-host:v1"
        || data.requestId !== requestId || data.projectId !== identity.projectId
        || data.workspaceId !== identity.workspaceId || data.modId !== "workflow-sessions") return;
      cleanup();
      if (options.isCurrent && !options.isCurrent()) { reject(new Error("看板已切换，本次打开结果已忽略。")); return; }
      if (data.ok !== true) {
        const errors: Record<string, string> = { busy: "当前有看板请求等待结果，请结束后再切换对话。", unavailable: "宿主尚未支持右侧打开会话。", stale: "页面或会话范围已变化，请刷新看板后重试。" };
        reject(new Error(errors[data.error] || "无法打开该会话，请刷新看板并确认当前 Profile。")); return;
      }
      const result = sessionBoardOpenedSchema.safeParse(data.result);
      if (!result.success || result.data.sessionId !== input.sessionId || result.data.scope !== input.scope) {
        reject(new Error("打开结果与所选会话不一致。")); return;
      }
      resolve(result.data);
    };
    const timer = window.setTimeout(() => {
      cleanup(); reject(new Error("未确认会话已打开，请查看右侧对话区；不会自动重试。"));
    }, 12000);
    window.addEventListener("message", receive);
    target.postMessage({ type: "newma:session-open-request", protocol: "newma:mod-host:v1", requestId,
      projectId: identity.projectId, workspaceId: identity.workspaceId, modId: "workflow-sessions", input: parsed.data }, identity.parentTargetOrigin);
  });
}
