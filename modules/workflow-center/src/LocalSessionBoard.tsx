import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Check, Copy, RefreshCw, Search, Send, Star, Terminal, X } from "lucide-react";
import { createLocalSessionClient, filterLocalSessions, type LocalMessages, type LocalSnapshot, type ReplyReceipt } from "./local-session-client";
import { SESSION_LANES } from "./session-board-model";
import { originalReplyLabel } from "./task-board-model";
import { LOCAL_LANES, localLane, MARKS_KEY, readSessionMarks, type SessionMarks, PINS_KEY, readSessionPins, isPinned, projectOptions, selectBoardRows, type BoardSort } from "./local-session-layout";
import { KanbanBoard } from "./vendor/ccam/KanbanBoard";
import ccamLicense from "./vendor/ccam/LICENSE.txt?raw";
import "./session-board.css";
import "./local-session-board.css";

const statusName = Object.fromEntries(SESSION_LANES.map(l => [l.id, l.title]));

export function LocalSessionBoard() {
  const client = useMemo(createLocalSessionClient, []);
  const [snapshot, setSnapshot] = useState<LocalSnapshot>();
  const [connected, setConnected] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [tool, setTool] = useState("");
  const [mode, setMode] = useState("all");
  const [project, setProject] = useState("");
  const [sort, setSort] = useState<BoardSort>("recent");
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [pins, setPins] = useState(readSessionPins);
  const [marks, setMarks] = useState(readSessionMarks);
  const [markError, setMarkError] = useState("");
  const [selected, setSelected] = useState("");
  const [detail, setDetail] = useState<LocalMessages>();
  const [detailError, setDetailError] = useState("");
  const [sendErrors, setSendErrors] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState("");
  const [receipts, setReceipts] = useState<Record<string, ReplyReceipt>>({});
  const [confirmed, setConfirmed] = useState(false);
  const [copied, setCopied] = useState(false);
  const refreshing = useRef(false);
  const mounted = useRef(true);
  const messagesElement = useRef<HTMLElement>(null);
  const dialogElement = useRef<HTMLDialogElement>(null);
  const followLatest = useRef(true);
  const sessions = useMemo(() => selectBoardRows(snapshot?.sessions || [], { project: "", pinnedOnly: false, pins, sort }), [snapshot?.sessions, pins, sort]);
  const projects = useMemo(() => projectOptions(sessions), [sessions]);
  const rows = selectBoardRows(filterLocalSessions(sessions, query, tool, mode === "attention" ? "all" : mode), { project, pinnedOnly, pins, sort })
    .filter(row => mode !== "attention" || localLane(row, marks) === "review");
  const card = sessions.find(row => row.id === selected);
  const steering = card?.replyMode === "steer";
  const receipt = receipts[selected] || card?.lastReply;
  const draft = drafts[selected] || "";
  const stale = snapshot ? Date.now() - Date.parse(snapshot.fetchedAt) > 30000 : false;
  const lanes = LOCAL_LANES.map(lane => ({ ...lane, rows: rows.filter(row => localLane(row, marks) === lane.id) }));
  const filterKey = JSON.stringify([query, tool, mode, project, pinnedOnly, sort]);

  function togglePin(id: string) {
    const row = sessions.find(session => session.id === id);
    if (!row) return;
    const next = { ...pins, [id]: !isPinned(row, pins) };
    setPins(next);
    try { localStorage.setItem(PINS_KEY, JSON.stringify(next)); setMarkError(""); }
    catch { setMarkError("关注暂存在当前页面；浏览器无法保存，刷新后会丢失。"); }
  }

  function markSession(lane: SessionMarks[string]["lane"] | "auto") {
    if (!card) return;
    const next = { ...marks };
    if (lane === "auto") delete next[card.id];
    else next[card.id] = { lane, updatedAt: card.updatedAt };
    setMarks(next);
    try { localStorage.setItem(MARKS_KEY, JSON.stringify(next)); setMarkError(""); }
    catch { setMarkError("分类暂存在当前页面；浏览器无法保存，刷新后会丢失。"); }
  }

  const refresh = useCallback(async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy(true);
    try {
      const next = await client.snapshot();
      if (!mounted.current) return;
      setSnapshot(next); setError("");
    } catch (reason) {
      if (!mounted.current) return;
      setSnapshot(undefined); setDetail(undefined); setConnected(false);
      setError(reason instanceof Error ? reason.message : "本地连接已断开，请重新连接");
    } finally {
      refreshing.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [client]);

  async function connect() {
    setBusy(true);
    try { await client.connect(); setConnected(true); await refresh(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "连接失败"); setBusy(false); }
  }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!connected) return;
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => window.clearInterval(timer);
  }, [connected, refresh]);
  useEffect(() => {
    const dialog = dialogElement.current;
    if (card && dialog && !dialog.open) dialog.showModal();
    else if (!card && dialog?.open) dialog.close();
  }, [card?.id]);
  useEffect(() => { setConfirmed(false); }, [selected, card?.replyMode, card?.liveTurnId]);
  useEffect(() => { setCopied(false); setDetail(undefined); setDetailError(""); followLatest.current = true; }, [selected]);
  useLayoutEffect(() => {
    const element = messagesElement.current;
    if (element && followLatest.current) element.scrollTop = element.scrollHeight;
  }, [detail]);
  useEffect(() => {
    if (!selected || !connected || !card) return;
    const controller = new AbortController();
    void Promise.all([client.messages(selected, controller.signal), card.lastReply ? client.receipt(card.lastReply.id, controller.signal) : undefined]).then(([next, result]) => {
      if (!controller.signal.aborted) {
        setDetail(next); setDetailError("");
        if (result) setReceipts(old => ({ ...old, [selected]: result }));
      }
    }).catch(reason => { if (!controller.signal.aborted) { setDetail(undefined); setDetailError(reason instanceof Error ? reason.message : "读取失败"); } });
    return () => controller.abort();
  }, [selected, connected, snapshot?.fetchedAt, client]);

  async function send() {
    if (!card || !confirmed || !draft.trim() || sending || !card.replySupported) return;
    const id = card.id;
    setSending(id); setSendErrors(old => ({ ...old, [id]: "" }));
    try {
      const next = await client.reply(id, draft, crypto.randomUUID(), { mode: card.replyMode || "resume", expectedTurnId: card.liveTurnId });
      if (!mounted.current) return;
      setReceipts(old => ({ ...old, [id]: next }));
      setDrafts(old => ({ ...old, [id]: "" })); setConfirmed(false);
      await refresh();
    } catch (reason) {
      if (mounted.current) setSendErrors(old => ({ ...old, [id]: `${reason instanceof Error ? reason.message : "发送结果未确认"}。不会自动重发。` }));
    } finally { if (mounted.current) setSending(""); }
  }

  return <main className="session-board-app local-board">
    <header className="session-board-heading"><div><span className="session-board-eyebrow">LOCAL AGENT / SESSION BOARD</span><h1>本机会话看板</h1><p>所有对话按状态平铺 · 点击卡片查看和回复 · 手动确认任务完成</p></div><div className="session-board-source"><span className={connected && !stale ? "is-connected" : ""} />{connected ? stale ? "快照已过期" : "本机已连接" : "尚未连接"}<small>{snapshot ? new Date(snapshot.fetchedAt).toLocaleTimeString("zh-CN") + " · 每15秒更新" : "本地读取 · 不自动上传云端"}</small></div></header>
    <nav className="local-providers" aria-label="工具筛选"><button aria-pressed={!tool} onClick={() => setTool("")}><Terminal size={16} /><b>全部工具</b><span>{snapshot?.sessions.length ?? "—"}</span></button>{(snapshot?.providers || []).map(provider => <button key={provider.id} aria-pressed={tool === provider.id} onClick={() => setTool(provider.id)}><b>{provider.name}</b><span>{provider.count}</span><small>{provider.error || (provider.processCount ? `${provider.processCount} 个工具进程` : provider.installed ? "已安装" : provider.count ? "仅本地记录" : "未发现会话")}</small></button>)}</nav>
    <div className="session-board-toolbar"><label className="session-board-search"><Search size={16} /><input aria-label="搜索本地会话" placeholder="搜索标题、项目路径、工具" value={query} onChange={e => setQuery(e.target.value)} /></label><select aria-label="筛选会话状态" value={mode} onChange={e => setMode(e.target.value)}><option value="all">全部最近会话</option><option value="active">有进程关联</option><option value="attention">需要处理</option></select><button disabled={busy} onClick={() => void (connected ? refresh() : connect())}><RefreshCw size={15} className={busy ? "is-spinning" : ""} />{busy ? "读取中…" : connected ? "刷新" : "连接本机"}</button></div>
    <div className="local-board-controls">
      <select aria-label="筛选项目" value={project} onChange={e => setProject(e.target.value)}><option value="">全部项目 · {projects.length}</option>{projects.map(item => <option key={item.id} value={item.id} title={item.path}>{item.name} · {item.count}{projects.some(other => other.id !== item.id && other.name === item.name) ? ` · ${item.path}` : ""}</option>)}{project && !projects.some(item => item.id === project) && <option value={project}>所选项目暂不可见</option>}</select>
      <button aria-pressed={pinnedOnly} onClick={() => setPinnedOnly(value => !value)}><Star size={12} />只看关注</button>
      <select aria-label="会话排序" value={sort} onChange={e => setSort(e.target.value as BoardSort)}><option value="recent">最近更新</option><option value="oldest">最久未更新</option><option value="title">标题顺序</option></select>
      {(query || tool || mode !== "all" || project || pinnedOnly) && <button onClick={() => { setQuery(""); setTool(""); setMode("all"); setProject(""); setPinnedOnly(false); }}>清除筛选</button>}
      <span>{rows.length} / {sessions.length} 个会话 · 关注优先</span>
    </div>
    {error && <div className="session-board-notice" role="alert">{error}</div>}
    {!snapshot && !error && <div className="session-board-notice">点击“连接本机”读取已知 CLI 会话目录。只有选中某张卡片，才读取该会话最近的消息。</div>}
    {snapshot?.processError && <div className="session-board-notice">本机进程状态未能读取。历史列表仍可查看，但回复已禁用。</div>}
    {markError && <div className="session-board-notice" role="alert">{markError}</div>}
    <KanbanBoard key={filterKey} lanes={lanes} emptyLabel={snapshot ? "暂无匹配会话" : "连接后显示"} renderCard={row => <div className="local-card-wrapper">
        <button className={`local-session-card ${selected === row.id ? "is-selected" : ""}`} onClick={() => setSelected(row.id)} aria-haspopup="dialog" title={row.title}>
          <div className="local-card-top"><span className={`local-tool tool-${row.tool}`}>{row.toolName}</span><span className={`local-status status-${row.status}`}>{statusName[row.status]}</span></div><h3>{row.title}</h3><div className="local-card-bottom"><span title={row.cwd}>{row.projectName || "未命名项目"}</span><time>{row.updatedAt ? new Date(row.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "时间未知"}</time></div>
        </button><button className="local-card-pin" aria-label={`${isPinned(row, pins) ? "取消关注" : "关注"}：${row.title}`} aria-pressed={!!isPinned(row, pins)} title={isPinned(row, pins) ? "取消本看板关注" : "关注并置顶（仅本看板）"} onClick={() => togglePin(row.id)}><Star size={12} fill={isPinned(row, pins) ? "currentColor" : "none"} /></button>
      </div>} />
      <dialog ref={dialogElement} className="local-conversation local-detail-dialog" aria-label="会话详情" onCancel={() => setSelected("")} onClick={e => { if (e.target === e.currentTarget) { const box = e.currentTarget.getBoundingClientRect(); if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) setSelected(""); } }}>{card ? <>
        <header><div><span className="session-board-eyebrow">{card.toolName} / ORIGINAL SESSION</span><h2>{card.title}</h2></div><button aria-label="关闭详情" onClick={() => setSelected("")}><X size={18} /></button></header>
        <div className="local-session-identity"><code>{card.cwd || "原项目路径未提供"}</code><small>{card.nativeId}</small><p>{card.statusReason}</p></div>
        <div className="local-classify"><label htmlFor="local-lane-select">看板分类</label><select id="local-lane-select" value={marks[card.id]?.updatedAt === card.updatedAt ? marks[card.id]?.lane : "auto"} onChange={e => markSession(e.target.value as SessionMarks[string]["lane"] | "auto")} disabled={card.status === "running" || card.lastReply?.status === "running"}><option value="auto">跟随原工具状态</option><option value="todo">未完成</option><option value="review">待审核</option><option value="done">已完成（我已确认）</option></select><small>仅整理看板，不修改原任务；新消息到达后重新判断。</small></div>
        <div className="local-native-actions">{card.url && <a href={card.url}>打开原应用<ArrowUpRight size={14} /></a>}{card.resumeCommand && <button onClick={() => { void navigator.clipboard.writeText(card.resumeCommand).then(() => setCopied(true)).catch(() => setDetailError("剪贴板不可用，请手动复制下方命令")); }}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? "已复制" : "复制原生续聊命令"}</button>}</div>
        {card.resumeCommand && <details className="local-resume"><summary>原生续聊命令（不会自动执行）</summary><code>{card.resumeCommand}</code><p>在上方原项目目录执行；若原窗口仍占用，请回原窗口处理。</p></details>}
        <section ref={messagesElement} className="local-messages" aria-label="最近对话" onScroll={e => { const element = e.currentTarget; followLatest.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80; }}>{detail?.session.id === selected ? <>{detail.messages.length ? detail.messages.map((message, index) => <article key={`${index}-${message.timestamp}`} className={`local-message role-${message.role}`}><b>{message.role === "user" ? "你" : card.toolName}</b><p>{message.text}</p></article>) : <p className="local-empty-text">未找到可展示的对话文本。请从原工具查看。</p>}<small>{detail.historyNote}</small></> : <p className="local-empty-text">{detailError || "正在读取所选会话…"}</p>}</section>
        {receipt && <div className="local-receipt" role="status"><b>{originalReplyLabel(receipt.status)}</b><p>{receipt.status === "reviewed" ? receipt.reviewNote || "系统未确认是否送达。" : receipt.error || receipt.answer || receipt.note || "已提交一次，不会重复发送。可切换会话，返回后查看。"}</p></div>}
        {detailError && <div role="alert" className="session-board-notice">{detailError}</div>}
        {sendErrors[selected] && <div role="alert" className="session-board-notice">{sendErrors[selected]}</div>}
        <div className="local-composer"><label htmlFor="local-reply">{steering ? "补充当前执行轮次" : "回复此会话"}</label><textarea id="local-reply" placeholder={card.replySupported ? steering ? "这条消息会进入当前任务，可能改变后续执行方向" : "向原会话补充信息（当前为文本续聊，不代替审批）" : card.replyReason} value={draft} onChange={e => setDrafts(old => ({ ...old, [selected]: e.target.value }))} disabled={!card.replySupported || !!sending} /><label className="local-confirm"><input type="checkbox" checked={confirmed} disabled={!card.replySupported} onChange={e => setConfirmed(e.target.checked)} />{steering ? "确认补充到正在执行的原轮次，沿用原工具的权限与模型" : `确认发送至上方 ${card.toolName} 原会话，使用其现有模型与账户`}</label><div><small>{card.replySupported ? steering ? "原任务可以继续使用其已有工具权限；看板不代答审批，不启动替代会话。" : "保守续聊模式；不自动批准工具权限。可能产生模型费用。" : card.replyReason}</small><button disabled={!confirmed || !card.replySupported || !draft.trim() || !!sending || receipt?.status === "running"} onClick={() => void send()}><Send size={15} />{sending === selected ? "提交中…" : steering ? "补充当前轮次" : "发送回复"}</button></div></div>
      </> : null}</dialog>
    <footer className="session-board-footer">Codex、Claude、Qoder、Hermes 符合条件的会话不设数量上限；{snapshot?.limitPerProvider === null ? "OpenCode 符合条件的会话不设数量上限" : typeof snapshot?.limitPerProvider === "number" ? `OpenCode 读取最近 ${snapshot.limitPerProvider} 个` : "OpenCode 会话数量上限尚未确认"} · 工具进程存在不等于任务运行 · 暂不跨终端处理审批</footer>
    <details className="local-open-source"><summary>开源组件与许可</summary><p>看板分栏与记录合并改编自 <a href="https://github.com/hoangsonww/Claude-Code-Agent-Monitor/tree/3cb22ae4a4e2ca31145351e1d73e05d0ff41f2dc" target="_blank" rel="noreferrer">Claude Code Agent Monitor</a>（MIT）。Desk 保留原会话接入；不是上游完整应用。关注和分类仅保存在本浏览器。</p><pre>{ccamLicense}</pre></details>
  </main>;
}
