import { useEffect, useLayoutEffect, useRef, useState } from "react";
import * as sdk from "@hermes/plugin-sdk";
import { SESSION_LANES } from "../session-board-model";
import { SessionBoardColumns } from "../SessionBoardColumns";
import boardCss from "../session-board.css?inline";

const id = "newma-session-board";
// The persisted directory supplies no activity status. Keep its readable cards in view.
const directoryLanes = [...SESSION_LANES].sort((a, b) => Number(b.id === "unknown") - Number(a.id === "unknown"));
const paneId = "plugin-workspace:" + id;
// Older published SDKs omit the epoch exports. A namespace import lets them load
// the plugin and show the compatibility notice without querying their gateway.
const { host, gatewayActivationEpoch, useGatewayActivationEpoch, useValue } = sdk;
const supportsScopedDirectory = typeof gatewayActivationEpoch === "function"
  && typeof useGatewayActivationEpoch === "function" && typeof host?.state?.connectionId?.get === "function";
const css = `@scope (.newma-desktop-board) {${boardCss}}
.newma-desktop-board { box-sizing: border-box; padding: clamp(12px, 2vw, 24px); overflow: auto; height: 100%; color: var(--ui-text-primary); background: var(--ui-bg-primary);
  --vibe-bg: var(--ui-bg-primary); --vibe-surface: var(--ui-bg-card); --vibe-text: var(--ui-text-primary);
  --vibe-text-soft: var(--ui-text-secondary); --vibe-text-muted: var(--ui-text-tertiary);
  --vibe-border: color-mix(in srgb, currentColor 18%, transparent); --vibe-accent: var(--ui-accent);
  --vibe-warning: #aa7221; --vibe-success-text: #31835d; --vibe-radius-md: 8px;
  --vibe-radius-sm: 5px; --vibe-font-mono: ui-monospace, monospace; }
`;

function Board({ close }) {
  const epoch = useGatewayActivationEpoch();
  const profile = useValue(host.state.profile);
  const connectionId = useValue(host.state.connectionId);
  const socket = host.getGateway();
  const status = useValue(host.state.gateway);
  const visible = useValue(host.paneVisibility(paneId));
  if (!visible) return null;
  if (status !== "open" || !profile || !socket) return <p role="status">等待读取 Hermes 会话目录…</p>;
  return <Directory key={JSON.stringify([epoch, profile, connectionId])} epoch={epoch} profile={profile} socket={socket} connectionId={connectionId} close={close} />;
}

async function readSshHistory(route, limit) {
  const profile = route.targetProfile;
  const page = await host.listPersistedSessions(route, { profile, limit });
  if (page?.limit !== limit || page.offset !== 0 || !Array.isArray(page.sessions)
    || !Number.isSafeInteger(page.total) || page.total < 0 || page.errors?.length || page.storage?.[profile]) throw Error();
  if (page.sessions.some(row => row?.connection_id !== route.connectionId || row.profile !== profile)) throw Error();
  // The host may append pinned rows beyond the requested window.
  return { sessions: page.sessions.slice(0, limit).filter(row => !row.hidden && !row.archived),
    more: page.sessions.length > limit || page.total > limit };
}

async function readStoredPages(current) {
  const sessions = [];
  let cursor;
  for (const limit of [200, 200, 100]) {
    const result = await host.request("session.list", { scope: "stored", limit, ...(cursor ? { cursor } : {}) });
    if (!current()) return;
    if (result?.scope !== "stored" || !Array.isArray(result.sessions) || result.sessions.length > limit) throw Error();
    sessions.push(...result.sessions);
    if (result.next_cursor != null && (typeof result.next_cursor !== "string" || !result.next_cursor || result.next_cursor === cursor)) throw Error();
    cursor = result.next_cursor;
    if (!cursor) break;
  }
  return { sessions, more: Boolean(cursor) };
}

function Directory({ epoch, profile, socket, connectionId, close }) {
  const [rows, setRows] = useState(null);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const sequence = useRef(0);
  const sshRoute = useRef(null);
  const [sourceLabel, setSourceLabel] = useState("");
  useLayoutEffect(() => () => { sequence.current++; }, []);
  async function read(openId) {
    const request = ++sequence.current;
    const sameConnection = () => gatewayActivationEpoch() === epoch && host.state.connectionId.get() === connectionId
      && host.getGateway() === socket && host.state.gateway.get() === "open"
      && host.state.profile.get() === profile;
    const current = () => request === sequence.current && sameConnection() && host.paneVisibility(paneId).get();
    if (!current()) return;
    setBusy(true); setError("");
    try {
      let route = null;
      if (connectionId && connectionId !== "local") {
        const sources = await host.connections();
        if (!current()) return;
        const source = sources.find(source => source.id === connectionId);
        if (!source) throw Error();
        if (source.kind === "ssh") {
          const routes = await host.profileRoutes();
          if (!current()) return;
          const matches = routes.filter(r => r.mode === "remote" && r.connectionId === connectionId && r.profile === profile);
          if (matches.length !== 1 || !matches[0].targetProfile || matches[0].targetProfile === "all") throw Error();
          route = matches[0];
          setSourceLabel(source.label || connectionId);
        }
      }
      const page = route ? await readSshHistory(route, 500) : await readStoredPages(current);
      if (!current()) return;
      sshRoute.current = route;
      const { sessions, more } = page;
      const seen = new Set();
      const next = [];
      for (const row of sessions) {
        if (typeof row?.id !== "string" || !row.id || seen.has(row.id)) continue;
        seen.add(row.id);
        next.push({ id: row.id, title: row.title || row.id, projectName: row.source || "Hermes",
          projectId: "", status: "unknown", updatedAt: null, model: row.model || "", pinned: false, attention: "", readOnly: false });
      }
      setRows(next); setMore(more);
      if (openId) {
        if (!seen.has(openId)) { setError("这条会话已离开当前目录。"); return; }
        close();
        if (sameConnection()) {
          try {
            if (route) {
              // Another SSH source may already have this exact session URL open.
              const row = sessions.find(session => session.id === openId);
              await host.openSession(openId, { route, intent: "main", awaitHydration: true,
                forceResume: true, expectHistory: row.message_count > 0 });
            } else {
              await host.openSession(openId);
            }
          } catch { if (sameConnection()) host.notifyError("无法打开 Hermes 原会话。"); }
        }
      }
    } catch {
      if (current()) { setRows(null); setMore(false); setError("无法核对当前 Hermes 会话，请刷新后重试。"); }
    } finally {
      if (current()) setBusy(false);
    }
  }
  useEffect(() => { void read(); }, []);
  useEffect(() => {
    const route = sshRoute.current;
    if (!route || rows === null) return;
    // The ambient gateway may stay open on a different SSH source after the
    // selected tunnel dies. Only check the displayed source while its board is mounted.
    let disposed = false;
    let timer;
    async function checkSource() {
      if (!disposed && !document.hidden) {
        try {
          await readSshHistory(route, 1);
        } catch {
          if (disposed) return;
          sequence.current++;
          setRows(null); setMore(false); setBusy(false);
          setError("无法核对当前 SSH 来源，请重新连接后刷新。");
          return;
        }
      }
      if (!disposed) timer = window.setTimeout(checkSource, 15000);
    }
    timer = window.setTimeout(checkSource, 15000);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [rows]);
  const query = search.trim().toLocaleLowerCase();
  return <section className="newma-desktop-board" aria-label="Hermes 会话看板">
    <style>{css}</style>
    <header className="hermes-board-head"><h2>会话看板</h2><span>{sourceLabel ? sourceLabel + " / " : ""}{profile}</span></header>
    <div className="session-board-toolbar">
      <input aria-label="搜索会话" placeholder="搜索标题或会话 ID" value={search} onChange={event => setSearch(event.target.value)} />
      <button disabled={busy} onClick={() => void read()}>{busy ? "读取中…" : "刷新"}</button>
    </div>
    {error && <p className="session-board-notice" role="alert">{error}</p>}
    {more && <p>显示当前目录前 500 条会话。</p>}
    <SessionBoardColumns lanes={directoryLanes} rows={(rows || []).filter(row => (row.title + " " + row.id).toLocaleLowerCase().includes(query))}
      loaded={rows !== null} canOpen busy={busy} openLabel="打开原会话" openConversation={read} />
  </section>;
}

export default {
  id, name: "Newma 会话看板", defaultEnabled: false,
  register(ctx) {
    let close;
    ctx.onDispose(() => close?.());
    ctx.register({ id: "open", area: "statusBar.right", render: () =>
      <button type="button" onClick={() => {
        if (close) close();
        close = host.openWorkspace(id, {
          title: "会话看板",
          render: () => supportsScopedDirectory
            ? <Board close={() => close?.()} />
            : <p role="status">当前版本无法确认 Hermes 会话归属。请升级 Hermes Desktop 后再打开看板。</p>,
          onClose: () => { close = undefined; },
        });
      }}>会话看板</button> });
  },
};
