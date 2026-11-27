import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { scrollWithin } from "./conversation-scroll";
import { isPlainKey } from "./conversation-keyboard";

const MODEL_PAGE_SIZE = 40;

/** Local selection only: typing or choosing a model never starts a turn. */
export function ModelPicker({ label, value, models, change, disabled = false, maxLength = 128, loading = false, unavailable = "", allowCustom = true, selectionNote, keepOpenOnSelect = false, children }: {
  label: string; value: string; models: { id: string; label: string }[];
  change: (value: string) => void; disabled?: boolean; maxLength?: number;
  loading?: boolean; unavailable?: string; allowCustom?: boolean; selectionNote?: string;
  keepOpenOnSelect?: boolean; children?: ReactNode;
}) {
  const id = useId(), root = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const composing = useRef(false), input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false), [query, setQuery] = useState(""), [draft, setDraft] = useState(value);
  const [active, setActive] = useState<string>();
  const ready = !loading && !unavailable;
  const items = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matches = models.filter(model => `${model.id} ${model.label}`.toLocaleLowerCase().includes(needle));
    const custom = allowCustom && query.trim() && !models.some(model => model.id === query.trim())
      ? [{ id: query.trim(), label: "使用自定义模型", custom: true }] : [];
    return [...(!needle ? [{ id: "", label: "沿用 CLI 配置", custom: false }] : []),
      ...matches.map(model => ({ ...model, custom: false })), ...custom];
  }, [models, query, allowCustom]);
  const highlighted = items.find(item => item.id === active) || (query.trim()
    ? items.find(item => !item.custom && item.id === query.trim()) : items.find(item => item.id === value)) || items[0];
  const index = items.indexOf(highlighted!);
  const pageStart = Math.floor(Math.max(0, index) / MODEL_PAGE_SIZE) * MODEL_PAGE_SIZE;
  const visible = items.slice(pageStart, pageStart + MODEL_PAGE_SIZE);
  useEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  useEffect(() => {
    if (open) scrollWithin(list.current, list.current?.querySelector<HTMLElement>('[data-active="true"]'));
  }, [open, index]);
  function show() { if (!disabled) { setDraft(value); setQuery(""); setActive(value); setOpen(true); } }
  function close() {
    setOpen(false);
    const composer = root.current?.closest(".kb-run-form, .kb-composer")?.querySelector<HTMLTextAreaElement>("textarea[data-kb-composer], textarea[aria-label='补充需求']");
    if (composer && !composer.disabled) composer.focus({ preventScroll: true });
    // Keep input focus if this picker is used without a composer.
  }
  function choose(next: string) {
    if (disabled || !ready) return;
    if (next !== value) change(next);
    if (!keepOpenOnSelect) { close(); return; }
    setDraft(next); setQuery(""); setActive(next);
    input.current?.focus({ preventScroll: true });
  }
  function page(delta: number) {
    const position = Math.max(0, Math.min(items.length - 1, pageStart + delta * MODEL_PAGE_SIZE));
    if (items[position]) setActive(items[position]!.id);
    input.current?.focus({ preventScroll: true });
  }
  function keyDown(event: KeyboardEvent) {
    if (event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || composing.current || event.keyCode === 229) { event.stopPropagation(); return; }
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain && open) { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.target !== input.current) return;
    if (event.metaKey !== event.ctrlKey && !event.altKey && event.shiftKey && event.key.toLowerCase() === "m") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) show(); return;
    }
    if (event.key === "Enter") {
      event.preventDefault(); event.stopPropagation();
      if (open && ready && plain && !event.repeat && highlighted) choose(highlighted.id);
      return;
    }
    const navigation = ["ArrowDown", "ArrowUp", "PageDown", "PageUp"].includes(event.key)
      || !query && ["Home", "End"].includes(event.key);
    if (navigation && plain) {
      event.preventDefault(); event.stopPropagation();
      if (!open) { show(); return; }
      if (ready && items.length) {
        const position = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
          : event.key === "PageDown" ? Math.min(items.length - 1, index + MODEL_PAGE_SIZE)
          : event.key === "PageUp" ? Math.max(0, index - MODEL_PAGE_SIZE)
          : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        setActive(items[position]!.id);
      }
    }
  }
  return <div ref={root} className="kb-model-select" onKeyDown={keyDown}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <input ref={input} role="combobox" aria-label={label} aria-autocomplete="list" aria-expanded={open && !disabled}
      aria-controls={open && !disabled ? id : undefined} aria-activedescendant={open && ready && !disabled && highlighted ? `${id}-${index}` : undefined}
      aria-busy={loading || undefined} readOnly={!ready}
      autoComplete="off" spellCheck={false} value={open ? draft : value} disabled={disabled} maxLength={maxLength} placeholder="沿用CLI配置"
      onFocus={() => { if (!open) show(); }} onClick={() => { if (!open) show(); }}
      onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
      onChange={event => { if (ready) { setDraft(event.target.value); setQuery(event.target.value); setActive(undefined); setOpen(true); } }} />
    <button type="button" className="kb-model-toggle" aria-label={`选择${label}`} title="选择模型"
      aria-haspopup="listbox" aria-expanded={open && !disabled} aria-controls={open && !disabled ? id : undefined} disabled={disabled}
      onPointerDown={event => event.preventDefault()} onClick={() => {
        if (open) close();
        else { show(); input.current?.focus({ preventScroll: true }); }
      }}><ChevronDown size={14} aria-hidden="true" /></button>
    {open && !disabled && <div className="kb-model-options">
      <header><small>{ready ? selectionNote || (allowCustom ? "选择后用于下次发送 · 自定义名称需确认" : "选择后仅用于下次发送") : "本次模型"}</small><button type="button" data-kb-model-picker-close aria-label="关闭模型选择" onClick={close}>×</button></header>
      {!ready ? <p id={id} className="kb-model-note" role="status">{loading ? "正在读取模型选项…" : unavailable}</p> : <div ref={list} id={id} role="listbox" aria-label="可选模型">
        {visible.map((item, localIndex) => <button key={item.id} id={`${id}-${pageStart + localIndex}`} type="button" role="option" tabIndex={-1}
          aria-posinset={pageStart + localIndex + 1} aria-setsize={items.length}
          aria-selected={item.id === value.trim()} data-active={item.id === highlighted?.id}
          onPointerDown={event => event.preventDefault()} onClick={() => choose(item.id)}>
          <span>{item.label}</span>{item.id && <small>{item.id}</small>}
        </button>)}
      </div>}
      {ready && items.length > MODEL_PAGE_SIZE && <footer className="kb-model-pages">
        <small role="status">{pageStart + 1}–{pageStart + visible.length} / {items.length}</small>
        <button type="button" aria-label="上一页模型" disabled={pageStart === 0}
          onPointerDown={event => event.preventDefault()} onClick={() => page(-1)}>上一页</button>
        <button type="button" aria-label="下一页模型" disabled={pageStart + MODEL_PAGE_SIZE >= items.length}
          onPointerDown={event => event.preventDefault()} onClick={() => page(1)}>下一页</button>
        <small>↑↓ 选择 · PgUp/PgDn 翻页</small>
      </footer>}
      {ready && children && <div className="kb-model-parameters" role="group" aria-label="当前模型参数">{children}</div>}
      {keepOpenOnSelect && <footer className="kb-model-finish"><small>仅下次发送生效 · Esc 返回输入</small>
        <button type="button" onClick={close}>完成模型设置</button>
      </footer>}
    </div>}
  </div>;
}
