import { SessionBoardColumns } from "./SessionBoardColumns";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { RefreshCw, Search } from "lucide-react";
import { connectModHost, MOD_SDK_VERSION, type ModHostConnection } from "@newma-desk/mod-sdk";
import type { ModPageContext } from "@newma-desk/contracts";
import { desktopSessionBoardParent, selectSessions, type SessionSnapshot } from "./session-board-model";
import "./session-board.css";
import { lazy, Suspense } from "react";
import { DeskKanban, deskKanbanUrl } from "./DeskKanban";

const LocalSessionBoard = lazy(() => import("./LocalSessionBoard").then(module => ({ default: module.LocalSessionBoard })));
const TaskBoard = lazy(() => import("./TaskBoard").then(module => ({ default: module.TaskBoard })));
const LocalConversationPage = lazy(() => import("./LocalConversationPage").then(module => ({ default: module.LocalConversationPage })));
const StatuslineHistoryPage = lazy(() => import("./StatuslineHistoryPage").then(module => ({ default: module.StatuslineHistoryPage })));

type EmbeddedHost = Extract<ModHostConnection, { embedded: true }>;
// Compare only in memory; credentials must never enter page Context or storage.
function hostIdentity(config: EmbeddedHost["config"]) {
  return JSON.stringify([config.modId, config.instanceId, config.user.id, config.workspace.id,
    config.session?.id, config.session?.accessToken, config.session?.expiresAt,
    config.gateways.actions, config.gateways.data, config.gateways.storage, config.gateways.agent, config.gateways.model, config.runtime,
    [...config.grants.permissions].sort(), [...config.grants.actions].sort()]);
}
function canReadSessions(config: EmbeddedHost["config"]) {
  return config.grants.permissions.includes("sessions.read") && config.grants.actions.includes("sessions.snapshot");
}

export function SessionBoard() {
  if (new URLSearchParams(window.location.search).get("source") === "local") {
    if (new URLSearchParams(window.location.search).get("view") === "conversation") return <Suspense fallback={<p>正在打开对话…</p>}><LocalConversationPage /></Suspense>;
    if (new URLSearchParams(window.location.search).get("view") === "statusline") return <Suspense fallback={<p>正在打开原会话…</p>}><StatuslineHistoryPage /></Suspense>;
    return <Suspense fallback={<p>正在加载看板…</p>}>{new URLSearchParams(window.location.search).get("view") === "legacy" ? <LocalSessionBoard /> : <TaskBoard />}</Suspense>;
  }
  const localUrl = deskKanbanUrl(import.meta.env.VITE_LOCAL_SESSIONS_ORIGIN);
  return localUrl ? <DeskKanban url={localUrl} cloud={<CloudSessionBoard />} /> : <CloudSessionBoard />;
}

function CloudSessionBoard() {
  const host = useRef<Extract<ModHostConnection, { embedded: true }> | undefined>(undefined);
  const scope = useRef("");
  const hostScope = useRef("");
  const readGeneration = useRef(0);
  const pending = useRef(false);
  const live = useRef(false);
  const [snapshot, setSnapshot] = useState<SessionSnapshot>();
  const [stale, setStale] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [connected, setConnected] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [search, setSearch] = useState("");
  const [project, setProject] = useState("");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [opening, setOpening] = useState("");
  const [opened, setOpened] = useState("");
  const openGeneration = useRef(0);
  const context = useRef<ModPageContext>({ view: { id: "workflow-sessions", title: "会话看板" }, visibleBlocks: [], selection: {}, filters: {}, data: {}, actions: [], tasks: [] });

  async function refresh() {
    if (pending.current || !host.current || !canReadSessions(host.current.config)) return false;
    const source = host.current;
    const generation = ++readGeneration.current;
    const isCurrent = () => live.current && source === host.current && generation === readGeneration.current;
    pending.current = true;
    setBusy(true);
    try {
      const next = await source.invokeAction<SessionSnapshot>("sessions.snapshot", {});
      if (!isCurrent()) return false;
      // The host requests Context as soon as the refresh action acknowledges.
      // Commit the new snapshot and its freshness before returning that receipt.
      flushSync(() => {
        if (scope.current !== next.scope) { setProject(""); setSearch(""); setPinnedOnly(false); setOpened(""); setOpening(""); openGeneration.current++; }
        scope.current = next.scope;
        setSnapshot(next);
        setStale(Date.now() - Date.parse(next.fetchedAt) >= 30000);
        setBusy(false);
        setError("");
      });
      return true;
    } catch (reason) {
      if (!isCurrent()) return false;
      // Do not retain private rows after a failed host/auth/scope check.
      setSnapshot(undefined);
      setOpened(""); setOpening(""); openGeneration.current++;
      setAutomatic(false);
      setError(reason instanceof Error ? reason.message : "暂时无法读取会话，请手动重试。");
      return false;
    } finally {
      if (isCurrent()) {
        pending.current = false;
        setBusy(false);
      }
    }
  }

  async function openConversation(sessionId: string) {
    const source = host.current, selectedScope = snapshot?.scope;
    if (!source || !selectedScope) return;
    if (!snapshot?.capabilities?.includes("sessions.open")) {
      setError("当前宿主尚未支持右侧对话，请更新配套版本；也可使用卡片上的原会话链接。"); return;
    }
    const generation = ++openGeneration.current;
    setOpening(sessionId); setError("");
    try {
      const result = await source.invokeAction<{ opened: true; sessionId: string; scope: string }>("sessions.open", { sessionId, scope: selectedScope });
      if (!live.current || generation !== openGeneration.current || source !== host.current || selectedScope !== scope.current) return;
      if (result.opened !== true || result.sessionId !== sessionId || result.scope !== selectedScope) throw new Error("宿主打开的会话与所选卡片不一致，请刷新后重试。");
      setOpened(sessionId);
    } catch (reason) {
      if (live.current && generation === openGeneration.current) setError(reason instanceof Error ? reason.message : "会话打开未确认，请查看右侧对话区。");
    } finally {
      if (live.current && generation === openGeneration.current) setOpening("");
    }
  }

  useEffect(() => {
    live.current = true;
    let disposed = false;
    let connection: ModHostConnection | undefined;
    let unsubscribe: (() => void) | undefined;
    const parentOrigin = desktopSessionBoardParent(window.location.search)
      || import.meta.env.VITE_PARENT_ORIGIN || "http://127.0.0.1:5888";
    void connectModHost({ modId: "workflow-sessions", parentOrigin, sdkVersion: MOD_SDK_VERSION, requestTimeoutMs: 15000, capabilities: ["actions", "context", "theme"] }).then((next) => {
      if (disposed) { next.close(); return; }
      connection = next;
      if (!next.embedded) { setError("未连接 newma。请从 newma 的工作流 → 会话看板打开；独立页面不会读取登录凭据。"); return; }
      host.current = next;
      hostScope.current = hostIdentity(next.config);
      setConnected(canReadSessions(next.config));
      unsubscribe = next.subscribe(config => {
        const key = hostIdentity(config);
        if (key === hostScope.current) return;
        hostScope.current = key;
        readGeneration.current++; openGeneration.current++;
        pending.current = false; scope.current = "";
        setSnapshot(undefined); setStale(false); setBusy(false); setAutomatic(false);
        setProject(""); setSearch(""); setPinnedOnly(false); setOpened(""); setOpening("");
        setConnected(canReadSessions(config));
        setError("登录身份、连接或授权已变化，旧会话已清除；请手动重新读取。");
      });
      next.setContextProvider(() => context.current);
      next.setUiActionHandler(async (action) => {
        if (action !== "sessions.refresh") throw new Error("不支持该看板动作");
        if (!await refresh()) throw new Error("会话刷新未成功，请检查连接后重试。");
        return { refreshed: true };
      });
    }).catch(() => { if (!disposed) setError("无法连接 Desk，请确认宿主版本并重新打开看板。"); });
    return () => { disposed = true; live.current = false; readGeneration.current++; openGeneration.current++; host.current = undefined; pending.current = false; unsubscribe?.(); connection?.close(); };
  }, []);

  useEffect(() => {
    if (!snapshot) return;
    const timer = window.setTimeout(() => setStale(true), Math.max(0, 30000 - (Date.now() - Date.parse(snapshot.fetchedAt))));
    return () => window.clearTimeout(timer);
  }, [snapshot]);

  useEffect(() => {
    if (!automatic) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => window.clearInterval(timer);
  }, [automatic]);

  const rows = selectSessions(snapshot?.sessions || [], search, project, pinnedOnly);
  const projects = [...new Map((snapshot?.sessions || []).map((row) => [row.projectId, row.projectName])).entries()];
  const working = snapshot?.sessions.filter((row) => row.status === "running").length;
  const attention = snapshot?.sessions.filter((row) => row.status === "attention").length;
  const openedReadOnly = snapshot?.sessions.find((row) => row.id === opened)?.readOnly;
  context.current = {
    view: { id: "workflow-sessions", title: "会话看板" },
    visibleBlocks: [{ id: "session-board", type: "kanban", title: "会话状态分栏" }],
    selection: opened ? { sessionId: opened, scope: snapshot?.scope } : {}, filters: { search, project, pinnedOnly },
    data: { source: "newma-hermes", freshness: snapshot ? stale ? "stale" : "fresh" : "unknown", asOf: snapshot?.fetchedAt,
      summary: { connected: Boolean(snapshot), visible: snapshot ? rows.length : null, running: working ?? null, attention: attention ?? null } },
    actions: [{ id: "sessions.refresh", label: "刷新会话", available: connected && !busy }], tasks: [],
  };
  useLayoutEffect(() => { host.current?.publishContext(context.current); }, [snapshot, stale, search, project, pinnedOnly, busy, connected, opened]);

  return <main className="session-board-app">
    <header className="session-board-heading">
      <div><span className="session-board-eyebrow">newma / Hermes 云端</span><h1 data-mod-page-title>会话看板</h1></div>
      <div className="session-board-source"><span className={snapshot && !stale ? "is-connected" : ""} />{snapshot ? stale ? "历史快照 · 请刷新" : "已读取 newma 快照" : "未读取会话"}
        {snapshot && <small>Profile：{snapshot.scope} · {new Date(snapshot.fetchedAt).toLocaleTimeString("zh-CN")}</small>}
      </div>
    </header>
    <section className="session-board-metrics" aria-label="会话统计">
      {[["待你处理", attention], ["运行中", working], ["会话总数", snapshot?.sessions.length]].map(([label, value]) =>
        <div key={label}><span>{label}</span><strong>{value ?? "—"}</strong></div>)}
    </section>
    <div className="session-board-toolbar"><label className="session-board-search"><Search size={16} /><input aria-label="搜索会话" placeholder="搜索会话、项目或模型" value={search} onChange={(event) => setSearch(event.target.value)} /></label><select aria-label="筛选项目" value={project} onChange={(event) => setProject(event.target.value)}><option value="">全部项目</option>{projects.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select><label><input type="checkbox" checked={pinnedOnly} onChange={(event) => setPinnedOnly(event.target.checked)} />只看置顶</label><label><input type="checkbox" checked={automatic} disabled={!snapshot} onChange={(event) => setAutomatic(event.target.checked)} />15秒更新</label><button onClick={() => void refresh()} disabled={busy || !connected}><RefreshCw size={15} className={busy ? "is-spinning" : ""} />{busy ? "读取中…" : snapshot ? "刷新" : "连接并读取会话"}</button></div>
    {error && <div className="session-board-notice" role="alert">{error}</div>}
    {snapshot?.capabilities?.includes("sessions.open") && <p className="session-board-chat-hint" role="status">
      {opening ? "正在打开原会话…" : opened
        ? openedReadOnly ? "已在右侧打开只读历史" : "已在右侧打开原会话"
        : "点击卡片，在 newma 右侧打开原会话"}
    </p>}
    {!snapshot && !error && <div className="session-board-notice">点击“连接并读取会话”，读取当前 newma 的会话标题和状态，不读取聊天正文。</div>}
    {snapshot?.truncated && <div className="session-board-notice">本次展示最近更新的 500 个可见会话；更早会话请在原会话列表查找。</div>}
    <SessionBoardColumns rows={rows} loaded={Boolean(snapshot)} canOpen={Boolean(snapshot?.capabilities?.includes("sessions.open"))}
      opened={opened} opening={opening} openLabel="在右侧打开" openConversation={openConversation} />
    <footer className="session-board-footer">仅展示 newma / Hermes 原生云端会话 · 保留原 Profile 可见范围 · 不含 Codex / Qoder · 状态按快照更新</footer>
  </main>;
}
