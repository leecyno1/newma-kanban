import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollWithin } from "./conversation-scroll";
import { useSearchComposition } from "./search-composition";

export type EarlierPrompts = {
  cursor: string; label: string;
  load: (cursor: string, signal: AbortSignal) => Promise<{ history: string[]; nextCursor?: string | null }>;
};
const promptItems = (history: string[]) => [...new Set(history.filter(text => text.trim()))]
  .map(text => ({ text, search: text.toLocaleLowerCase() }));

/** Only explicit reads extend this search. Choosing edits the draft, never the PTY. */
export function PromptHistorySearch({ history, choose, close, older }: {
  history: string[]; choose: (text: string) => boolean; close: () => void; older?: EarlierPrompts | EarlierPrompts[];
}) {
  // Streaming history must not reorder the option under the user's cursor.
  const [items, setItems] = useState(() => promptItems(history));
  const [readers] = useState(() => older ? Array.isArray(older) ? older : [older] : []);
  const [cursors, setCursors] = useState(() => readers.map(reader => reader.cursor || undefined));
  const [loading, setLoading] = useState<number>(), [error, setError] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); request.current = null; }, []);
  const [query, setQuery] = useState(""), [index, setIndex] = useState(0);
  const search = useSearchComposition(query, value => { if (value !== query) { setQuery(value); setIndex(0); } }, true);
  const input = useRef<HTMLInputElement>(null), list = useRef<HTMLDivElement>(null);
  const id = useId(), ime = useImeKeyboardGuard();
  const matches = useMemo(() => {
    const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
    return items.filter(item => words.every(word => item.search.includes(word)));
  }, [items, query]);
  const start = Math.floor(index / 30) * 30, page = matches.slice(start, start + 30);
  useLayoutEffect(() => { input.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    scrollWithin(list.current, list.current?.querySelector<HTMLElement>('[aria-selected="true"]'));
  }, [index, query]);
  function select(text: string) { if (choose(text)) close(); }
  async function loadOlder(at: number) {
    const reader = readers[at], cursor = cursors[at];
    if (!reader || !cursor || request.current) return;
    const controller = new AbortController(); request.current = controller;
    setLoading(at); setError("");
    const deadline = setTimeout(() => {
      if (request.current !== controller) return;
      controller.abort(); request.current = null; setLoading(undefined); setError("更早需求读取超时，请重试");
    }, 10000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const page = await reader.load(cursor, controller.signal);
      if (controller.signal.aborted) return;
      if (page.nextCursor === cursor) throw Error("历史分页未推进，请关闭搜索后重试");
      setItems(previous => {
        const seen = new Set(previous.map(item => item.text));
        return [...previous, ...promptItems(page.history).filter(item => !seen.has(item.text))];
      });
      setCursors(previous => previous.map((value, index) => index === at ? page.nextCursor || undefined : value));
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "更早需求读取失败，请重试");
    } finally {
      clearTimeout(deadline);
      if (request.current === controller) { request.current = null; setLoading(undefined); }
    }
  }
  return <section {...ime.bind} className="kb-mention-menu" aria-label="历史需求搜索" data-kb-child-layer onKeyDown={event => {
    event.stopPropagation();
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    const plain = isPlainKey(event);
    if (event.key === "Escape" && plain) {
      event.preventDefault(); if (!event.repeat) close();
    } else if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "r") {
      event.preventDefault(); input.current?.focus({ preventScroll: true }); input.current?.select();
    } else if (event.target === input.current && plain && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      setIndex(value => matches.length ? (value + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length : 0);
    } else if (event.target === input.current && event.key === "Enter") {
      event.preventDefault(); if (plain && !event.repeat && matches[index]) select(matches[index]!.text);
    }
  }}>
    <div className="kb-mention-hint"><input ref={input} role="combobox" aria-label="搜索已加载需求"
      aria-expanded="true" aria-controls={id} aria-activedescendant={matches[index] ? `${id}-${index}` : undefined}
      autoComplete="off" placeholder="关键词，可用空格组合" value={search.value} {...search.bind} />
      <button type="button" aria-label="关闭历史需求搜索" data-kb-child-layer-close onClick={close}>关闭</button></div>
    <div ref={list} id={id} role="listbox" aria-label="匹配的历史需求">
      {page.map((item, offset) => <button type="button" role="option" key={start + offset} id={`${id}-${start + offset}`}
        tabIndex={-1} aria-selected={start + offset === index} aria-posinset={start + offset + 1} aria-setsize={matches.length}
        title={item.text} onMouseDown={event => event.preventDefault()} onClick={() => select(item.text)}>{item.text}</button>)}
      {!matches.length && <small role="status">没有匹配的已加载需求</small>}
    </div>
    {matches.length > 30 && <div className="kb-mention-hint"><small>{start + 1}–{start + page.length} / {matches.length}</small>
      <button type="button" disabled={start === 0} onClick={() => setIndex(start - 30)}>上一页</button>
      <button type="button" disabled={start + 30 >= matches.length} onClick={() => setIndex(start + 30)}>下一页</button></div>}
    {readers.map((reader, at) => cursors[at] && <div key={at} className="kb-mention-hint"><button type="button" disabled={loading !== undefined}
      onMouseDown={event => event.preventDefault()} onClick={() => { input.current?.focus({ preventScroll: true }); void loadOlder(at); }}>{loading === at ? "读取更早需求…" : reader.label}</button>
      <small role="status">{loading === at ? "只读加载，不改变当前会话" : "按页读取；保留当前搜索与选择"}</small></div>)}
    {error && <small role="alert" className="kb-inline-error">{error}</small>}
    <small>仅搜索已加载需求，不是完整 CLI 历史。↑↓ 选择 · Enter 加入草稿 · Esc 返回；不发送。</small>
  </section>;
}
