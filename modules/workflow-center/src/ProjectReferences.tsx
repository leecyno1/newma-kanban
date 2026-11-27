import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectLanguage, ReferenceResults } from "./project-language";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";

export function ProjectReferences({ results, language }: { results: ReferenceResults; language: ProjectLanguage }) {
  const [query, setQuery] = useState(""), [selected, setSelected] = useState(0);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), id = useId();
  const ime = useImeKeyboardGuard();
  const label = results.kind === "definition" ? "定义" : "引用";
  // Focus only an explicitly started lookup, never its delayed result.
  useLayoutEffect(() => { if (results.loading && results.focus !== false) input.current?.focus({ preventScroll: true }); }, [results]);
  useLayoutEffect(() => { setQuery(""); setSelected(0); }, [results.kind]);
  const matches = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return results.items.filter(item => terms.every(term => (item.path + " " + item.preview).toLocaleLowerCase().includes(term)));
  }, [results.items, query]);
  const active = Math.min(selected, Math.max(0, matches.length - 1));
  useLayoutEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>(`[data-reference-index="${active}"]`);
    if (!box || !row) return;
    const top = box.getBoundingClientRect().top + box.clientTop, bounds = row.getBoundingClientRect();
    if (bounds.top < top) box.scrollTop += bounds.top - top;
    else if (bounds.bottom > top + box.clientHeight) box.scrollTop += bounds.bottom - top - box.clientHeight;
  }, [active, matches]);
  return <section {...ime.bind} className="kb-code-references" aria-label={`语义${label}结果`} onKeyDown={event => {
    if (ime.isComposingKey(event)) return;
    event.stopPropagation();
    if (!isPlainKey(event)) return;
    if (event.key === "Escape") { event.preventDefault(); if (!event.repeat) language.closeReferences(true); }
    else if (event.target === input.current && matches.length && (["ArrowDown", "ArrowUp"].includes(event.key)
      || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault();
      setSelected(event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
    } else if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault(); if (!event.repeat && matches[active]) void language.openReference(matches[active]!);
    }
  }}>
    <header className="kb-changes-toolbar"><strong>{results.loading ? `查找${label}…` : `${results.items.length} 处${label}`}</strong>
      <input ref={input} role="combobox" aria-label={`筛选工程${label}`} aria-autocomplete="list" autoComplete="off" maxLength={200}
        aria-expanded="true" aria-controls={id} aria-activedescendant={matches[active] ? `${id}-${active}` : undefined}
        placeholder="文件名或代码…" value={query} onChange={event => { setQuery(event.target.value); setSelected(0); }} />
      {results.error && <button type="button" onClick={() => language.retryReferences()}>重试{label}</button>}
      <button type="button" onClick={() => language.closeReferences(true)}>{results.loading ? "取消查找" : `关闭${label}`}</button></header>
    {results.loading && <small role="status">正在读取语义{label}及文件预览…</small>}
    {results.error && <small role="status" className="kb-inline-error">{results.error}</small>}
    <div id={id} ref={list} role="listbox" aria-label={`工程${label}位置`} aria-busy={!!results.loading} className="kb-code-reference-list">
      {matches.map((item, index) => <button type="button" role="option" key={index} id={`${id}-${index}`} tabIndex={-1}
        data-reference-index={index} aria-selected={index === active} onMouseDown={event => event.preventDefault()}
        onClick={() => void language.openReference(item)} title={item.preview}>
        <span>{item.path}:{item.location.range.start.line + 1}:{item.location.range.start.character + 1}</span><code>{item.preview}</code>
      </button>)}
    </div>
    {!results.loading && !results.error && !matches.length && <small>{query ? `没有匹配的${label}` : `此处未找到可访问${label}`}</small>}
    <small>工程可读范围{results.kind === "definition" ? "" : " · 含声明"}{results.excluded ? ` · ${results.excluded} 处不可访问` : ""}{results.truncated ? " · 已截断，请缩小查询范围" : ""}
      {" · ↑↓ 选择 · Enter 定位 · Esc 返回代码"}</small>
  </section>;
}
