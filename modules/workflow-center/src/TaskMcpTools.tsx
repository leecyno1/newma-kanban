import { useEffect, useMemo, useRef, useState } from "react";
import type { McpOptions, createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useSearchComposition } from "./search-composition";

export function TaskMcpTools({ taskId, targetId, adapter, client, selected, select, disabled }: {
  taskId: string; targetId: string; adapter: string; client: ReturnType<typeof createLocalSessionClient>;
  selected: string[]; select: (ids: string[]) => void; disabled: boolean;
}) {
  const [open, setOpen] = useState(false), [refresh, setRefresh] = useState(0);
  const [options, setOptions] = useState<McpOptions>(), [error, setError] = useState("");
  const [query, setQuery] = useState(""), [reading, setReading] = useState(false);
  const search = useSearchComposition(query, setQuery, open && !disabled);
  const root = useRef<HTMLDetailsElement>(null), trigger = useRef<HTMLElement>(null);
  const pending = useRef<{ controller: AbortController; timer?: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const ime = useImeKeyboardGuard(JSON.stringify([taskId, targetId, adapter]));
  function discard() {
    if (!pending.current) return;
    clearTimeout(pending.current.timer); pending.current.controller.abort(); pending.current = undefined;
  }
  useEffect(() => {
    if (!open || disabled) { setReading(false); return; }
    const job = { controller: new AbortController(), timer: undefined as ReturnType<typeof setTimeout> | undefined };
    pending.current = job; setError(""); setOptions(undefined); setReading(true);
    job.timer = setTimeout(() => {
      if (pending.current !== job) return;
      discard(); setReading(false); setError("工具配置读取超时，请手动重试；已有选择保留。");
    }, 15000);
    void client.mcpOptions(taskId, targetId, adapter, job.controller.signal).then(value => {
      if (!job.controller.signal.aborted) setOptions(value);
    }).catch(error => {
      if (!job.controller.signal.aborted) setError(error instanceof Error ? error.message : "MCP 配置暂不可读");
    }).finally(() => {
      if (pending.current === job) { discard(); setReading(false); }
    });
    return discard;
  }, [open, refresh, disabled, taskId, targetId, adapter, client]);
  const matches = useMemo(() => {
    const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return (options?.servers || []).filter(server => {
      const text = `${server.label} ${server.source} ${server.transport}`.toLocaleLowerCase();
      return words.every(word => text.includes(word));
    });
  }, [options, query]);
  const missing = options ? selected.filter(id => !options.servers.some(server => server.id === id)) : [];
  function close() {
    if (root.current) root.current.open = false;
    discard(); setReading(false); setOpen(false); trigger.current?.focus({ preventScroll: true });
  }
  return <details ref={root} {...ime.bind} className="kb-mcp-tools" onToggle={event => setOpen(event.currentTarget.open)} onKeyDown={event => {
    if (!open || event.defaultPrevented || event.key !== "Escape" || !isPlainKey(event) || ime.isComposingKey(event)) return;
    event.preventDefault(); event.stopPropagation(); if (!event.repeat) close();
  }}>
    <summary ref={trigger}>外接工具 MCP{selected.length ? ` · 本轮选择 ${selected.length} 项` : " · 未选择"}</summary>
    {open && <div className="kb-mcp-options">
      <div className="kb-mcp-toolbar"><input type="search" aria-label="搜索外接工具" placeholder="搜索名称、来源或连接方式…" value={search.value}
        {...search.bind} /><button type="button" data-kb-mcp-close onClick={close}>收起工具</button></div>
      {reading && <div className="kb-mcp-toolbar"><small role="status">读取本机配置，不连接工具…</small><button type="button" onClick={() => {
        discard(); setReading(false); setError("已取消工具配置读取；已有选择保留。");
      }}>取消读取工具</button></div>}
      {error && <div className="kb-mcp-toolbar"><small role="alert">{error} 未启动工具。</small>
        <button type="button" disabled={disabled} onClick={() => setRefresh(value => value + 1)}>重试读取工具</button></div>}
      {matches.map(server => <label key={server.id}><input type="checkbox" checked={selected.includes(server.id)} disabled={disabled || !options?.supported}
        onChange={event => select(event.target.checked ? [...selected, server.id].sort() : selected.filter(id => id !== server.id))} />
        <span>{server.label}</span><small>{server.source} · {server.transport}</small></label>)}
      {options && !options.servers.length && <small>没有可接入的 MCP；请先在原 CLI 配置 stdio / HTTP 连接。</small>}
      {options && options.servers.length > 0 && !matches.length && <small>没有匹配的工具</small>}
      {!!missing.length && <div className="kb-mcp-toolbar"><small role="status">{missing.length} 项已选工具不在当前配置，请核对后移除。</small>
        <button type="button" disabled={disabled} onClick={() => select(selected.filter(id => !missing.includes(id)))}>移除失效选择</button></div>}
      {options?.note && <small>{options.note}</small>}
      <div className="kb-mcp-toolbar"><button type="button" disabled={disabled || reading} onClick={() => setRefresh(value => value + 1)}>刷新工具配置</button>
        {!!selected.length && <button type="button" disabled={disabled} onClick={() => select([])}>清空工具选择</button>}
        {disabled && <small>当前不可修改工具选择；原选择保留。</small>}</div>
    </div>}
  </details>;
}
