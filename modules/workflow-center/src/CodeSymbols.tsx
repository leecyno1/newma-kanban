import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import type { DocumentSymbol, DocumentSymbols, ProjectLanguage } from "./project-language";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";

const kinds: Record<number, string> = { 2: "模块", 3: "命名空间", 5: "类", 6: "方法", 7: "属性", 8: "字段", 9: "构造函数",
  10: "枚举", 11: "接口", 12: "函数", 13: "变量", 14: "常量", 22: "枚举值", 23: "结构", 26: "类型参数" };

/** Navigation over the current unsaved buffer, never a save or execution action. */
export function CodeSymbols({ view, language, select, close }: {
  view: EditorView; language: ProjectLanguage; select: (symbol: DocumentSymbol) => string | undefined; close: () => void;
}) {
  const [query, setQuery] = useState(""), [selected, setSelected] = useState(0), [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<DocumentSymbols>(), [busy, setBusy] = useState(true), [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null), id = useId();
  const ime = useImeKeyboardGuard();
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    let current = true;
    setBusy(true); setError(""); setData(undefined); setSelected(0);
    void language.documentSymbols(view).then(result => { if (current) setData(result); })
      .catch(reason => { if (current) setError(typeof reason?.message === "string" ? reason.message : "文件符号暂不可读，请手动刷新"); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [view, language, attempt]);
  const matches = useMemo(() => {
    const terms = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    return (data?.items || []).filter(item => terms.every(term => (item.name + " " + (kinds[item.kind] || "符号")).toLocaleLowerCase().includes(term)));
  }, [data, query]);
  const active = Math.min(selected, Math.max(0, matches.length - 1));
  function navigate(symbol: DocumentSymbol) { const note = select(symbol); if (note) setError(note); }
  useLayoutEffect(() => {
    const box = list.current, row = box?.querySelector<HTMLElement>(`[data-symbol-index="${active}"]`);
    if (!box || !row) return;
    const top = box.getBoundingClientRect().top + box.clientTop, bounds = row.getBoundingClientRect();
    if (bounds.top < top) box.scrollTop += bounds.top - top;
    else if (bounds.bottom > top + box.clientHeight) box.scrollTop += bounds.bottom - top - box.clientHeight;
  }, [active, query, data]);
  return <section {...ime.bind} className="kb-code-symbols" aria-label="文件符号导航" onKeyDown={event => {
    if (ime.isComposingKey(event)) return;
    event.stopPropagation();
    const plain = isPlainKey(event);
    if (plain && event.key === "Escape" || event.metaKey !== event.ctrlKey && !event.altKey && event.shiftKey && event.key.toLowerCase() === "o") {
      event.preventDefault(); if (!event.repeat) close();
    } else if (plain && event.target === input.current && matches.length
      && (["ArrowDown", "ArrowUp"].includes(event.key) || !query && ["Home", "End"].includes(event.key))) {
      event.preventDefault();
      setSelected(event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1
        : (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length);
    } else if (plain && event.key === "Enter" && event.target === input.current) {
      event.preventDefault(); if (!event.repeat && matches[active]) navigate(matches[active]!);
    }
  }}>
    <header><input ref={input} role="combobox" aria-label="查找文件符号" aria-autocomplete="list" autoComplete="off" maxLength={200}
      aria-expanded="true" aria-controls={id} aria-activedescendant={matches[active] ? `${id}-${active}` : undefined}
      placeholder="函数、类、方法…" value={query} onChange={event => { setQuery(event.target.value); setSelected(0); }} />
      <button type="button" disabled={busy} onClick={() => setAttempt(value => value + 1)}>刷新符号</button>
      <button type="button" onClick={close}>{busy ? "取消读取" : "关闭符号"}</button></header>
    {busy && <small role="status">读取当前草稿符号…</small>}
    {error && <small role="status" className="kb-inline-error">{error}</small>}
    <div id={id} ref={list} role="listbox" aria-label="当前文件符号" aria-busy={busy}>
      {matches.map((item, index) => <button type="button" role="option" key={index} id={`${id}-${index}`} tabIndex={-1}
        data-symbol-index={index} aria-selected={index === active} onMouseDown={event => event.preventDefault()} onClick={() => navigate(item)}
        style={{ paddingInlineStart: 6 + item.depth * 10 }} title={item.name}>
        <small>{kinds[item.kind] || "符号"}</small><code>{item.name}</code><span>:{item.range.start.line + 1}</span>
      </button>)}
    </div>
    {!busy && !error && !matches.length && <small>{query ? "没有匹配的符号" : "当前文件没有可导航符号"}</small>}
    <small>{data?.truncated && "仅显示前500项或16层嵌套 · "}当前草稿 · ↑↓ 选择 · Enter 定位 · Esc 返回代码；不保存、不执行</small>
  </section>;
}
