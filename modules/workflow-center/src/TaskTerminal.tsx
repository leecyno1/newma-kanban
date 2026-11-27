import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { TerminalSurface } from "./TerminalSurface";
import type { TerminalInfo, createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import type { TerminalQuote } from "./terminal-quote";
import type { PreparedTerminalCommand } from "./TerminalCommand";
import { scrollConversationTarget } from "./conversation-scroll";

export function TaskTerminal({ taskId, targetId, client, available: connected = true, visible: shown = true, multiple = false, onFocusComposer, quote, preparedCommand, commandConsumed }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>;
  available?: boolean; visible?: boolean; multiple?: boolean; onFocusComposer?: () => void;
  quote?: (selection: TerminalQuote) => string | undefined;
  preparedCommand?: PreparedTerminalCommand; commandConsumed?: (id: string) => void;
}) {
  const available = connected && shown;
  const ime = useImeKeyboardGuard(taskId);
  const [open, setOpen] = useState(false), [activated, setActivated] = useState(false), [loaded, setLoaded] = useState(false);
  const panelId = useId();
  const details = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    if (!shown || !preparedCommand) return;
    if (!available) { commandConsumed?.(preparedCommand.id); return; }
    if (details.current) details.current.open = true;
    setOpen(true); setActivated(true); setConfirm(false); setClosing(undefined); setAdding(false);
    scrollConversationTarget(details.current);
  }, [preparedCommand?.id, available, shown]);
  const [terminals, setTerminals] = useState<TerminalInfo[]>([]), [selected, setSelected] = useState<string>();
  const terminal = terminals.find(item => item.id === selected);
  const [layout, setLayout] = useState<1 | 2 | 4>(1), [panes, setPanes] = useState<string[]>([]);
  const [visited, setVisited] = useState<string[]>([]);
  const visibleIds = layout === 1 ? terminal ? [terminal.id] : [] : panes.filter(id => terminals.some(item => item.id === id)).slice(0, layout);
  if (layout > 1) {
    if (terminal && !visibleIds.includes(terminal.id)) {
      if (visibleIds.length === layout) visibleIds[0] = terminal.id;
      else visibleIds.push(terminal.id);
    }
    for (const item of terminals) if (visibleIds.length < layout && !visibleIds.includes(item.id)) visibleIds.push(item.id);
  }
  const [confirm, setConfirm] = useState(false), [closing, setClosing] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [readFailed, setReadFailed] = useState(false), [readAttempt, setReadAttempt] = useState(0);
  const cancelRead = useRef<(() => void) | undefined>(undefined);
  const mounted = useRef(true), pending = useRef<string>(undefined), inFlight = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => { if (!available) { setConfirm(false); setClosing(undefined); setAdding(false); } }, [available]);
  useEffect(() => {
    if (!shown || !open) return;
    const controller = new AbortController(); setLoaded(false); setError(""); setReadFailed(false);
    const stop = (message: string) => {
      if (controller.signal.aborted) return;
      controller.abort(); clearTimeout(timer);
      if (cancelRead.current === cancel) cancelRead.current = undefined;
      setReadFailed(true); setError(message);
    };
    const cancel = () => stop("已取消终端状态读取；未停止或新建终端。");
    cancelRead.current = cancel;
    const timer = setTimeout(() => stop("终端状态读取超时，请手动重试；不会重建终端。"), 15_000);
    void client.terminals(taskId, targetId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setTerminals(result.terminals);
      setSelected(current => result.terminals.some(item => item.id === current) ? current :
        (result.terminals.find(item => item.status === "running") || result.terminals.at(-1))?.id);
      setLoaded(true); setError("");
    }).catch(e => { if (!controller.signal.aborted) stop(e instanceof Error ? e.message : "终端状态读取失败"); })
      .finally(() => { clearTimeout(timer); if (cancelRead.current === cancel) cancelRead.current = undefined; });
    return () => { clearTimeout(timer); controller.abort(); if (cancelRead.current === cancel) cancelRead.current = undefined; };
  }, [open, client, taskId, targetId, shown, readAttempt]);

  function update(value: TerminalInfo) {
    setTerminals(items => items.some(item => item.id === value.id)
      ? items.map(item => item.id === value.id ? value : item) : [...items, value]);
  }
  function select(id: string) {
    setVisited(items => [...new Set([...items, ...visibleIds])]);
    setPanes(visibleIds.includes(id) ? visibleIds : visibleIds.length ? visibleIds.map(item => item === selected ? id : item) : [id]);
    setSelected(id); setClosing(undefined); setConfirm(false); setAdding(false);
  }
  function changeLayout(value: 1 | 2 | 4) {
    setVisited(items => [...new Set([...items, ...visibleIds])]);
    setPanes([...new Set([...(selected ? [selected] : []), ...visibleIds, ...terminals.map(item => item.id)])].slice(0, value));
    setLayout(value);
  }

  async function start() {
    if (!available || !confirm || !loaded || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    pending.current ||= crypto.randomUUID();
    try {
      const value = await client.startTerminal(taskId, targetId, pending.current, multiple);
      if (mounted.current) { update(value); select(value.id); pending.current = undefined; }
    } catch (e) {
      if (mounted.current) setError((e instanceof Error ? e.message : "启动结果未确认") + "；可重新展开核验，不会自动重建。");
    } finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  }
  async function close() {
    if (!shown || !terminal || closing !== terminal.id || inFlight.current) return;
    inFlight.current = true; setBusy(true); setError("");
    try {
      const value = await client.closeTerminal(taskId, targetId, terminal.id);
      if (mounted.current) { update(value); setClosing(undefined); }
    } catch (e) { if (mounted.current) setError((e instanceof Error ? e.message : "关闭结果未确认") + "；请核验终端状态。"); }
    finally { inFlight.current = false; if (mounted.current) setBusy(false); }
  }
  return <details {...ime.bind} ref={details} className="kb-task-terminal" data-kb-terminal onKeyDownCapture={event => {
    ime.bind.onKeyDownCapture?.(event);
    if (!onFocusComposer || event.defaultPrevented || ime.isComposingKey(event) || event.altKey || event.key.toLowerCase() !== "j") return;
    // Capture before xterm; plain Ctrl+J must remain shell input.
    if (event.metaKey && !event.ctrlKey && !event.shiftKey || event.ctrlKey && !event.metaKey && event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) onFocusComposer();
    }
  }} onToggle={event => { setOpen(event.currentTarget.open); if (event.currentTarget.open) setActivated(true);
    else if (preparedCommand) commandConsumed?.(preparedCommand.id);
    setConfirm(false); setClosing(undefined); setAdding(false); }}>
    <summary>终端{terminals.some(item => item.status === "running") ? " · 运行中" : ""}<small>⌘/Ctrl+`</small></summary>
    {activated && <div className="kb-terminal-body" hidden={!open}>
      {terminals.length > 1 && <div className="kb-terminal-tabs" role="tablist" aria-label="任务终端" onKeyDown={event => {
        if (event.defaultPrevented || ime.isComposingKey(event) || !isPlainKey(event)) return;
        const index = terminals.findIndex(item => item.id === selected);
        const next = event.key === "ArrowRight" ? (index + 1) % terminals.length : event.key === "ArrowLeft" ?
          (index + terminals.length - 1) % terminals.length : event.key === "Home" ? 0 : event.key === "End" ? terminals.length - 1 : -1;
        const nextTerminal = terminals[next];
        if (!nextTerminal) return;
        event.preventDefault(); event.stopPropagation(); select(nextTerminal.id);
        event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus();
      }}>{terminals.map((item, index) => <button key={item.id} role="tab" id={`${panelId}-${item.id}`} aria-controls={`${panelId}-${item.id}-panel`}
        aria-selected={item.id === selected} tabIndex={item.id === selected ? 0 : -1} onClick={() => select(item.id)}>
        终端 {index + 1}<small>{item.status === "running" ? "运行中" : "已结束"}</small></button>)}</div>}
      <div className="kb-terminal-toolbar"><small title={terminal?.cwd}>{terminal ? `${terminal.cwd.split("/").pop()} · ${terminal.status === "running" ? "本机 shell" : `已结束 (${terminal.exitCode ?? "—"})`}` : "本机交互终端"}</small>
        {onFocusComposer && <button type="button" title="返回输入框 · ⌘J / Ctrl+Shift+J" onClick={onFocusComposer}>返回输入框</button>}
        {multiple && terminal && <div className="kb-terminal-layout" role="group" aria-label="终端布局">
          {([1, 2, 4] as const).map(value => <button key={value} aria-pressed={layout === value} onClick={() => changeLayout(value)}>{value === 1 ? "单窗" : value === 2 ? "双窗" : "四宫格"}</button>)}
        </div>}
        {multiple && loaded && terminal?.status === "running" && <button disabled={!available || busy} onClick={() => { setAdding(value => !value); setConfirm(false); setClosing(undefined); }}>新增终端</button>}
        {terminal?.status === "running" && <button disabled={busy} onClick={() => setClosing(value => value ? undefined : terminal.id)}>关闭终端</button>}
      </div>
      {closing && <div className="kb-terminal-confirm" role="group" aria-label="关闭终端确认"><span>关闭此终端及前台命令；已脱离会话的后台服务可能继续运行。</span>
        <button disabled={busy} onClick={() => void close()}>确认关闭</button><button disabled={busy} onClick={() => setClosing(undefined)}>取消</button></div>}
      {terminal && <div className="kb-terminal-grid" data-layout={layout}>
        {terminals.filter(item => visibleIds.includes(item.id) || visited.includes(item.id)).map(item => {
          const index = terminals.indexOf(item), visible = visibleIds.includes(item.id);
          return <div key={item.id} id={`${panelId}-${item.id}-panel`} className="kb-terminal-pane" hidden={!visible}
            style={{ order: visibleIds.indexOf(item.id) }} data-active={item.id === selected}
            role={layout > 1 ? "region" : terminals.length > 1 ? "tabpanel" : undefined}
            aria-label={layout > 1 ? `终端 ${index + 1}` : undefined}
            aria-labelledby={layout === 1 && terminals.length > 1 ? `${panelId}-${item.id}` : undefined}
            onFocusCapture={() => { if (selected !== item.id) select(item.id); }}
            onPointerDownCapture={() => { if (selected !== item.id) select(item.id); }}>
            {layout > 1 && <button className="kb-terminal-pane-title" aria-label={`选择终端 ${index + 1}`} aria-pressed={item.id === selected} onClick={() => select(item.id)}>终端 {index + 1}<small>{item.status === "running" ? "运行中" : "已结束"}</small></button>}
            <TerminalSurface taskId={taskId} targetId={targetId} terminal={item} client={client} available={available}
              preparedInput={shown && open && visible && item.id === selected && item.status === "running" ? preparedCommand : undefined}
              inputConsumed={commandConsumed}
              quote={quote ? text => quote({ text, cwd: item.cwd, label: `终端 ${index + 1}` }) : undefined}
              visible={shown && open && visible} autoFocus={shown && open && item.id === selected} ended={update} />
          </div>;
        })}
      </div>}
      {preparedCommand && terminal?.status !== "running" && <div className="kb-terminal-confirm" role="group" aria-label="待传入的终端代码">
        <small>代码仅保留在预览中，未传入。请先明确启动终端，再检查并确认粘贴。</small><pre>{preparedCommand.text}</pre>
        <button type="button" onClick={() => commandConsumed?.(preparedCommand.id)}>取消代码预览</button>
      </div>}
      {loaded && (terminal?.status !== "running" || adding) && <div className="kb-terminal-confirm">
        <label><input type="checkbox" checked={confirm} disabled={!available || busy} onChange={event => setConfirm(event.target.checked)} />确认启动真实本机终端；命令拥有当前用户权限，可修改文件和联网，不受 Agent 只读模式限制。</label>
        <button className="kb-primary" disabled={!available || !confirm || busy} onClick={() => void start()}>{busy ? "启动中…" : terminal ? "新建终端" : "启动终端"}</button>
      </div>}
      {!loaded && !error && <small role="status">读取终端状态… <button type="button" aria-label="取消读取终端状态" onClick={() => cancelRead.current?.()}>取消读取</button></small>}
      {error && <small role="alert" className="kb-inline-error">{error}
        {readFailed && <button type="button" onClick={() => setReadAttempt(value => value + 1)}>重试终端状态</button>}</small>}
      <small className="kb-terminal-note">折叠和切换标签保留输出、搜索与连接，隐藏时暂停输入；分屏不新建命令。关闭卡片仅断开显示，停止命令请用 Ctrl+C 或“关闭终端”。输出仅保留在本次服务内存中。</small>
    </div>}
  </details>;
}
