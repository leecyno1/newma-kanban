import { useEffect, useRef, useState } from "react";
import type { BoardTask } from "./local-session-client";
import { kanbanHost } from "./kanban-host";

/** Host import is separate from original-Agent replies and requires a second host-side confirmation. */
export function KanbanHandoff({ task }: { task: BoardTask }) {
  const [identity] = useState(() => kanbanHost(window.location.href));
  const [stores, setStores] = useState<Record<string, string[]> | undefined>();
  const [supported, setSupported] = useState(false);
  const [pending, setPending] = useState("");
  const request = useRef("");
  const [note, setNote] = useState("");
  const source = task.session?.tool, nativeId = task.session?.nativeId;
  const profileScoped = task.session?.profileScoped || (source === "codex" && task.session?.id?.startsWith("codex:profile-"));
  const scope = task.session?.handoffScope;
  const matchingStore = !!source && !!scope && /^[a-f0-9]{64}$/.test(scope) && Array.isArray(stores?.[source]) && stores[source].includes(scope);
  useEffect(() => {
    if (!identity || identity.host === "desk" || window.parent === window) return;
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== identity.parentOrigin
        || event.data?.protocol !== "kanban:handoff:v1") return;
      if (event.data.type === "capabilities") {
        setSupported(event.data.import === true);
        setStores(event.data.scopedStores);
      }
      if (request.current && event.data.type === "result" && event.data.requestId === request.current) {
        request.current = "";
        setPending("");
        setNote(event.data.status === "opened" ? "已在宿主打开接棒会话；原 Agent 会话保持不变"
          : event.data.status === "imported" ? "已导入，未能打开；请从宿主的接棒记录继续，不要重复导入"
          : event.data.status === "cancelled" ? "已取消接棒；仍可在原 Agent 续聊"
          : event.data.status === "busy" ? "宿主正在处理另一项接棒，请先处理宿主确认条"
          : event.data.status === "source-failed" ? "读取来源失败，尚未开始导入；修复来源后可重新确认接棒"
          : event.data.status === "unconfirmed" ? "接棒结果待核验，请查看宿主接棒记录后再操作"
          : "宿主未完成接棒，请在宿主检查后再操作");
      }
    };
    window.addEventListener("message", receive);
    window.parent.postMessage({ protocol: "kanban:handoff:v1", type: "probe" }, identity.parentOrigin);
    return () => {
      window.removeEventListener("message", receive);
      if (request.current) window.parent.postMessage({ protocol: "kanban:handoff:v1", type: "withdraw", requestId: request.current }, identity.parentOrigin);
    };
  }, [identity]);
  useEffect(() => {
    if (!pending) return;
    const timer = window.setTimeout(() => setNote("仍未收到宿主回执，请检查宿主确认条或接棒记录；未自动重试"), 60000);
    return () => window.clearTimeout(timer);
  }, [pending]);
  if (!identity || identity.host === "desk" || !source || !nativeId) return null;
  return <div className="kb-handoff-route" role="group" aria-label="执行位置">
    <span>原 Agent 续聊：{task.session?.toolName || source}</span>
    <button type="button" disabled={(profileScoped && !matchingStore) || !supported || !!pending || task.running} title={!supported ? "宿主接棒通道尚未就绪，不影响下方原 Agent 对话" : "将历史导入宿主；需在宿主确认，不自动发送模型消息"}
      onClick={() => {
        if (request.current) return;
        const requestId = crypto.randomUUID(); request.current = requestId; setPending(requestId); setNote("请在宿主确认接棒；下方仍是原 Agent 对话");
        window.parent.postMessage({ protocol: "kanban:handoff:v1", type: profileScoped ? "scoped-import-request" : "import-request", requestId, ...(profileScoped ? { scope } : {}),
          source, nativeId, title: task.title.slice(0, 160) }, identity.parentOrigin);
      }}>{pending ? "等待宿主确认" : `导入 ${identity.label} 接棒`}</button>
    {profileScoped && !matchingStore && <small>{stores ? "DSH 尚未匹配此会话的数据目录，请检查宿主的来源目录配置。" : "宿主接棒仅支持默认数据目录。请在原工具继续此会话。"}</small>}
    {note && <small role="status">{note}</small>}
  </div>;
}
