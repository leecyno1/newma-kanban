import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import projection from "../../../../integrations/newma-webui/static/session_board.js";
import { SessionBoardColumns } from "../SessionBoardColumns";
import { selectSessions } from "../session-board-model";
import "../session-board.css";
import "./style.css";

// Classic-script bindings supplied by the paired Hermes WebUI shell.
function profileIdentity() {
  if (typeof S === "undefined" || !S.activeProfile || typeof _profileSwitchGeneration !== "number"
    || typeof _profileSwitchListEmbargo !== "boolean" || _profileSwitchListEmbargo
    || typeof _profileSwitchInFlight !== "number" || _profileSwitchInFlight) return null;
  return { name: S.activeProfile, generation: _profileSwitchGeneration };
}

async function readBoard(profile) {
  const options = { retries: 0, redirect401: false, timeoutMs: 8000, timeoutToast: false };
  const [index, projects] = await Promise.all([
    api("/api/sessions?sidebar_source=webui&exclude_hidden=1", options),
    api("/api/projects", options),
  ]);
  if (![index, projects].every(value => value?.all_profiles === false
    && typeof value.active_profile === "string" && value.active_profile
    && _profileMatchesActiveProfile(value.active_profile, profile.name))
    || !Array.isArray(projects.projects)) throw Error("profile");
  return projection.projectSessionBoard(index, projects, document.baseURI);
}

function Board({ profile, current, close }) {
  const [snapshot, setSnapshot] = useState(null);
  const [query, setQuery] = useState("");
  const [project, setProject] = useState("");
  const [pinned, setPinned] = useState(false);
  const [busy, setBusy] = useState(true);
  const [opening, setOpening] = useState("");
  const [error, setError] = useState("");
  const sequence = useRef(0);

  async function readOrOpen(id) {
    const request = ++sequence.current;
    const ownsRequest = () => current() && sequence.current === request;
    setBusy(true);
    setOpening(id);
    setError("");
    try {
      const next = await readBoard(profile);
      if (!ownsRequest()) return;
      setSnapshot(next);
      if (!id) return;
      if (!next.sessions.some(row => row.id === id)) {
        setError("该会话已离开当前目录，请重新选择。");
        return;
      }
      await loadSession(id, { skipProfileResolve: true, skipLineageResolve: true, skipContinuationResolve: true });
      if (!ownsRequest()) return;
      if (S.session?.session_id !== id || !_profileMatchesActiveProfile(S.session.profile, profile.name)) throw Error("open");
      close();
    } catch {
      if (ownsRequest()) {
        setSnapshot(null);
        setError("无法确认当前身份或会话，请刷新后重试。");
      }
    } finally {
      if (ownsRequest()) { setBusy(false); setOpening(""); }
    }
  }

  useEffect(() => { void readOrOpen(""); return () => { sequence.current++; }; }, []);
  const rows = snapshot?.sessions || [];
  const projects = new Map(rows.map(row => [row.projectId, row.projectName]));
  return <div className="session-board-app">
    <header className="hermes-board-head"><h2 id="newma-hermes-title">会话看板</h2>
      <span>{profile.name}</span><button onClick={close}>关闭</button></header>
    <div className="session-board-toolbar">
      <input aria-label="搜索会话" placeholder="搜索会话、项目或模型" value={query} onChange={e => setQuery(e.target.value)} />
      <select aria-label="筛选项目" value={project} onChange={e => setProject(e.target.value)}>
        <option value="">全部项目</option>{Array.from(projects, ([id,name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <label><input type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)} />只看置顶</label>
      <button disabled={busy} onClick={() => void readOrOpen("")}>{busy ? "读取中…" : "刷新"}</button>
    </div>
    {error && <p className="session-board-notice" role="alert">{error}</p>}
    {snapshot?.truncated && <p>显示最近更新的 500 个可见会话。</p>}
    <SessionBoardColumns rows={selectSessions(rows, query, project, pinned)} loaded={Boolean(snapshot)}
      canOpen busy={busy} opening={opening} openLabel="打开原会话" openConversation={readOrOpen} />
  </div>;
}

function install() {
  const actions = document.querySelector("#panelChat .panel-head-actions");
  if (!actions || document.getElementById("newma-hermes-open")) return;
  const button = document.createElement("button");
  button.id = "newma-hermes-open";
  button.type = "button";
  button.className = "panel-head-btn";
  button.textContent = "会话看板";
  actions.prepend(button);
  button.onclick = () => {
    if (document.getElementById("newma-hermes-board")) return;
    const profile = profileIdentity();
    if (!profile || typeof api !== "function" || typeof loadSession !== "function"
      || typeof _profileMatchesActiveProfile !== "function") {
      window.showToast?.("当前宿主身份尚未就绪，请稍后再打开。");
      return;
    }
    const dialog = document.createElement("dialog");
    dialog.id = "newma-hermes-board";
    dialog.setAttribute("aria-labelledby", "newma-hermes-title");
    document.body.append(dialog);
    const root = createRoot(dialog);
    const current = () => {
      const identity = profileIdentity();
      return dialog.open && !document.hidden && identity?.name === profile.name && identity.generation === profile.generation;
    };
    const check = () => { if (!current()) close(); };
    const observer = new MutationObserver(check);
    const events = new AbortController();
    function close() {
      if (!dialog.isConnected) return;
      observer.disconnect();
      events.abort();
      dialog.close();
      root.unmount();
      dialog.remove();
    }
    for (const id of ["profileChip", "titlebarProfileBtn", "sessionList"]) {
      const element = document.getElementById(id);
      if (element) observer.observe(element, { childList: true, attributes: true, subtree: true });
    }
    window.addEventListener("pagehide", close, { signal: events.signal });
    window.addEventListener("blur", close, { signal: events.signal });
    document.addEventListener("visibilitychange", check, { signal: events.signal });
    dialog.addEventListener("cancel", e => { e.preventDefault(); close(); });
    dialog.showModal();
    root.render(<Board profile={profile} current={current} close={close} />);
  };
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install, { once: true });
else install();
