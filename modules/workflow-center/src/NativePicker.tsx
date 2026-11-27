import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { scrollWithin } from "./conversation-scroll";
import { isPlainKey } from "./conversation-keyboard";
import { useSearchComposition } from "./search-composition";

export interface NativeChoice { id: string; name: string; label: string; description: string; enabled: boolean; source: string; reason?: string; argumentHint?: string }
export interface NativeCatalog { supported: boolean; items: NativeChoice[]; note: string; unavailable?: number }
const labelsFor = connectionRecords<Map<string, { name: string; label: string; argumentHint?: string }>>();
const PAGE_SIZE = 40;

/** Shared compact picker. Selection never executes; cached labels never grant permission. */
export function NativePicker({ kind, owner, scope, load, selected, select, disabled, onDismiss, onQueryChange, onReturnFocus }: {
  kind: "技能" | "命令" | "分支" | "角色"; owner: object; scope: string; load: (signal: AbortSignal) => Promise<NativeCatalog>;
  selected: string[]; select: (ids: string[], argumentText?: string) => void; disabled: boolean; onDismiss?: (query: string) => void; onQueryChange?: (query: string) => void;
  onReturnFocus?: () => void;
}) {
  const multiple = kind === "技能", branch = kind === "分支", agent = kind === "角色", id = useId();
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [refresh, setRefresh] = useState(0);
  const [catalog, setCatalog] = useState<NativeCatalog>(), [error, setError] = useState("");
  const pending = useRef<{ controller: AbortController; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const [active, setActive] = useState("");
  const [slashSuffix, setSlashSuffix] = useState("");
  const [waitingChoice, setWaitingChoice] = useState(false);
  const composition = useSearchComposition(query, value => {
    setWaitingChoice(false);
    if (value !== query) { setQuery(value); onQueryChange?.(value + slashSuffix); setActive(""); }
  }, open && !disabled);
  const closing = useRef(false);
  const root = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), search = useRef<HTMLInputElement>(null), composing = useRef(false);
  const cachedLabels = labelsFor(owner).get(scope);
  const argumentHint = cachedLabels?.get(selected[0] || "")?.argumentHint;
  useLayoutEffect(() => {
    const element = root.current;
    const openSearch = (event: Event) => {
      const nextQuery = (event as CustomEvent<string>).detail;
      if (disabled || typeof nextQuery !== "string") return;
      if (!search.current) { setCatalog(undefined); setError(""); }
      // Only a slash handoff separates the name from arguments; ordinary catalog search stays free text.
      const parts = agent ? null : /^(\S+)([\s\S]*)$/.exec(nextQuery);
      closing.current = false;
      setWaitingChoice(false);
      setQuery(parts?.[1] ?? nextQuery); setSlashSuffix(parts?.[2] || ""); setActive(""); setOpen(true);
      search.current?.focus({ preventScroll: true });
    };
    const eventName = agent ? "kb:native-agent-search" : "kb:native-picker-search";
    if (!branch) element?.addEventListener(eventName, openSearch);
    return () => element?.removeEventListener(eventName, openSearch);
  }, [disabled, branch, agent]);
  useEffect(() => {
    if (!open || disabled) return;
    setWaitingChoice(false);
    search.current?.focus({ preventScroll: true });
    const controller = new AbortController(); setCatalog(undefined); setError("");
    const timer = setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort(); pending.current = undefined;
      setError("目录读取超时，请手动重试；已有选择保留。");
    }, 15000);
    pending.current = { controller, timer };
    void load(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      rememberConversation(labelsFor(owner), scope, new Map(value.items.map(item => [item.id, { name: item.name, label: item.label, argumentHint: item.argumentHint }])));
      setCatalog(value);
    }).catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "目录暂不可读"); }).finally(() => {
      clearTimeout(timer);
      if (pending.current?.controller === controller) pending.current = undefined;
    });
    return () => {
      clearTimeout(timer); controller.abort();
      if (pending.current?.controller === controller) pending.current = undefined;
    };
  }, [open, disabled, refresh, load, owner, scope]);
  useEffect(() => {
    if (!open || disabled) composing.current = false;
    if (disabled) setOpen(false);
  }, [open, disabled]);
  const matches = useMemo(() => {
    const needle = (branch || agent ? query.trim() : query.trim().replace(/^[/$]/, "")).toLocaleLowerCase();
    return (catalog?.items || []).filter(item => [item.name, item.label, item.description].join(" ").toLocaleLowerCase().includes(needle));
  }, [catalog, query, branch, agent]);
  const unavailable = (item: NativeChoice) => disabled || !catalog?.supported || !item.enabled || multiple && selected.length >= 8 && !selected.includes(item.id);
  const highlighted = matches.find(item => item.id === active) || matches.slice(0, PAGE_SIZE).find(item => !unavailable(item)) || matches[0];
  const position = matches.indexOf(highlighted!);
  const pageStart = Math.floor(Math.max(0, position) / PAGE_SIZE) * PAGE_SIZE;
  const visible = matches.slice(pageStart, pageStart + PAGE_SIZE);
  useEffect(() => {
    if (open && highlighted) scrollWithin(list.current, list.current?.querySelector<HTMLElement>('[data-active="true"]'));
  }, [open, highlighted?.id, query]);
  function returnFocus() {
    if (onReturnFocus) { onReturnFocus(); return; }
    const input = root.current?.closest(".kb-run-form")?.querySelector<HTMLTextAreaElement>("[data-kb-composer]");
    (input && !input.disabled ? input : root.current?.querySelector<HTMLButtonElement>("[data-kb-native-picker-trigger]"))?.focus({ preventScroll: true });
  }
  function close(cancelled = true) {
    setWaitingChoice(false);
    closing.current = true;
    if (cancelled) onDismiss?.(query + slashSuffix);
    setOpen(false);
    returnFocus();
  }
  function cancelRead() {
    if (!pending.current) return;
    setWaitingChoice(false);
    clearTimeout(pending.current.timer); pending.current.controller.abort(); pending.current = undefined;
    setError("已取消目录读取；已有选择保留，可手动重试。");
    search.current?.focus({ preventScroll: true });
  }
  function choose(item: NativeChoice, finish = false) {
    setWaitingChoice(false);
    if (unavailable(item)) return;
    setActive(item.id);
    const ids = multiple ? selected.includes(item.id) ? selected.filter(value => value !== item.id) : [...selected, item.id] : [item.id];
    const argumentText = slashSuffix.trimStart();
    if (argumentText) select(ids, argumentText); else select(ids);
    if (!multiple || finish) close(false); else search.current?.focus({ preventScroll: true });
  }
  useEffect(() => {
    if (!waitingChoice) return;
    if (!open || disabled || error) { setWaitingChoice(false); return; }
    if (!catalog) return;
    setWaitingChoice(false);
    if (document.activeElement === search.current && !composing.current && highlighted && !unavailable(highlighted))
      choose(highlighted);
  }, [waitingChoice, open, disabled, error, catalog]);
  function page(step: -1 | 1) {
    const next = matches[Math.max(0, Math.min(matches.length - 1, pageStart + step * PAGE_SIZE))];
    if (next) setActive(next.id);
    search.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    if (!open || event.defaultPrevented) return;
    if (composition.isComposingKey(event)) {
      event.stopPropagation(); return;
    }
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain) { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key === "Enter" && (!plain || event.repeat)) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.target !== search.current) return;
    if (["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) setWaitingChoice(false);
    if (plain && event.key === "Enter" && !catalog && !error && pending.current) {
      event.preventDefault(); event.stopPropagation(); setWaitingChoice(true); return;
    }
    if (plain && ["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault(); event.stopPropagation();
      const step = event.key === "ArrowDown" ? 1 : -1;
      for (let offset = 1; offset <= matches.length; offset++) {
        const next = matches[(position + step * offset + matches.length) % matches.length]!;
        if (!unavailable(next)) { setActive(next.id); break; }
      }
    } else if (plain && matches.length && (["PageDown", "PageUp"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault(); event.stopPropagation();
      const next = event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : Math.max(0, Math.min(matches.length - 1, position + (event.key === "PageDown" ? PAGE_SIZE : -PAGE_SIZE)));
      setActive(matches[next]!.id);
    } else if (plain && (event.key === "Enter" || event.key === "Tab" && highlighted && !unavailable(highlighted))) {
      event.preventDefault(); event.stopPropagation();
      if (highlighted) choose(highlighted, event.key === "Tab");
    }
  }
  return <div ref={root} className={`kb-native-picker kb-native-${branch ? "branch" : agent ? "agent" : multiple ? "skills" : "command"}`} onKeyDown={keyDown}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) {
      setWaitingChoice(false);
      if (open && !closing.current) { closing.current = true; onDismiss?.(query + slashSuffix); }
      setOpen(false);
    } }}>
    <div className="kb-native-toolbar">
      <button type="button" data-kb-native-picker-trigger data-kb-native-picker-kind={kind} data-kb-native-agent-trigger={agent || undefined} aria-expanded={open} aria-controls={open ? id : undefined} disabled={disabled}
        title={branch ? "读取本地和已缓存的远端分支，不联网、不切换分支" : agent ? "选择原生Agent角色，下次发送生效；不发送消息、不改变模型或权限" : "⌘/Ctrl+Shift+P 直接打开；空输入 / 可从快捷操作进入"} onClick={() => { closing.current = open; if (!open) { setCatalog(undefined); setError(""); } else onDismiss?.(query + slashSuffix); setOpen(value => !value); setQuery(""); setSlashSuffix(""); setActive(""); }}>{branch ? "选择已有分支" : "原生" + kind}{multiple && selected.length ? ` ${selected.length}/8` : ""}</button>
      {!branch && selected.map((value, index) => { const label = cachedLabels?.get(value); return <button type="button" className="kb-native-chip" key={value} disabled={disabled}
        aria-label={multiple ? `移除技能 ${label?.name || `已选技能 ${index + 1}`}` : agent ? "取消原生角色" : "取消原生命令"} title={label?.label}
        onClick={() => { select(selected.filter(item => item !== value)); returnFocus(); }}>{multiple || agent ? "" : "/"}{label?.label || (agent ? value : `已选${kind} ${index + 1}`)} ×</button>; })}
      {!branch && !multiple && argumentHint && <small className="kb-native-argument">参数：{argumentHint}</small>}
    </div>
    {open && <div className="kb-mention-menu kb-native-menu">
      <div className="kb-mention-hint"><span>{branch ? "仅回填基准，仍需确认审查" : agent ? "单选 · 下次发送生效" : multiple ? "多选，最多 8 项" : "单选 · 输入内容作为参数"}</span><button type="button" data-kb-native-picker-close onClick={() => close()}>完成</button></div>
      <input ref={search} role="combobox" aria-label={`搜索${branch ? "" : "原生"}${kind}`} aria-expanded="true" aria-controls={id} aria-autocomplete="list"
        aria-activedescendant={highlighted ? `${id}-${position}` : undefined}
        placeholder={`搜索${branch ? "分支名称或完整引用" : agent ? "角色名称或用途" : multiple ? "技能名称或用途" : "/命令或技能"}…`} value={composition.value} maxLength={15999}
        {...composition.bind}
        onBlur={() => { composition.bind.onBlur(); composing.current = false; setWaitingChoice(false); }}
        onCompositionStart={event => { composition.bind.onCompositionStart(event); composing.current = true; setWaitingChoice(false); }}
        onCompositionEnd={event => { composition.bind.onCompositionEnd(event); composing.current = false; }} />
      {slashSuffix.trim() && <small className="kb-native-argument" aria-label="待带入的命令参数" title={slashSuffix.trimStart()}>待带入参数：{slashSuffix.trimStart()}</small>}
      {!catalog && !error && <div className="kb-mention-hint"><small role="status">{waitingChoice ? "目录返回后选择首个匹配项 · 继续输入可取消…" : `读取${branch ? "" : "原生"}${kind}目录，不运行模型…`}</small>
        <button type="button" onClick={cancelRead}>取消目录读取</button></div>}
      {error && <div className="kb-mention-hint"><small role="alert">{error}</small><button type="button" onClick={() => {
        setRefresh(value => value + 1); search.current?.focus({ preventScroll: true });
      }}>重试读取目录</button></div>}
      <div ref={list} id={id} role="listbox" aria-label={`${branch ? "" : "原生"}${kind}目录`} aria-multiselectable={multiple || undefined}>
        {visible.map((item, index) => <button type="button" role="option" id={`${id}-${pageStart + index}`} key={item.id} tabIndex={-1}
          aria-posinset={pageStart + index + 1} aria-setsize={matches.length}
          aria-label={`选择${kind} ${branch ? item.source + " " : ""}${item.name}`} aria-selected={selected.includes(item.id)} disabled={unavailable(item)}
          title={item.reason || item.description} data-active={highlighted?.id === item.id} onMouseDown={event => event.preventDefault()} onClick={() => choose(item)}>
          <span className="kb-native-check" aria-hidden="true">{selected.includes(item.id) ? "✓" : branch || agent ? "" : multiple ? "+" : "/"}</span>
          <span className="kb-native-description"><strong>{item.label}</strong><small>{item.reason || item.description}</small></span><small>{item.source}</small>
        </button>)}
      </div>
      {catalog && <small>{matches.length ? `匹配 ${matches.length} 项` : "没有匹配项"}
        {catalog.unavailable ? ` · ${catalog.unavailable} 项加载失败` : ""}</small>}
      {matches.length > PAGE_SIZE && <div className="kb-list-pages">
        <small role="status">{pageStart + 1}–{pageStart + visible.length} / {matches.length}</small>
        <button type="button" aria-label={`上一页${kind}`} disabled={pageStart === 0} onClick={() => page(-1)}>上一页</button>
        <button type="button" aria-label={`下一页${kind}`} disabled={pageStart + PAGE_SIZE >= matches.length} onClick={() => page(1)}>下一页</button>
      </div>}
      {catalog?.note && <small className="kb-native-note" title={catalog.note}>{catalog.note}</small>}
      <div className="kb-mention-hint"><span title="未输入搜索时，Home/End 定位首尾；输入搜索时保留文字编辑">↑↓ 选择 · PgUp/PgDn 翻页 · Enter 确认 · Esc 返回</span><button type="button" disabled={disabled}
        onClick={() => { if (!branch) select([]); setRefresh(value => value + 1); }}>刷新{kind}{branch ? "" : "并清空选择"}</button></div>
    </div>}
  </div>;
}
