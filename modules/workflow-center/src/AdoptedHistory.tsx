import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { BoardTask, LocalMessages, SourceLiveToolDetail, createLocalSessionClient } from "./local-session-client";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { mergeConversationHistory } from "./conversation-history";
import { ConversationMessage } from "./ConversationMessage";
import { FileReferenceProvider } from "./FileReferences";
import { temporaryReadFailure } from "./local-read-failure";
import { useSessionComposer } from "./session-composer";
import { useRunComposerDraft } from "./run-composer-draft";
import { revealConversationContent } from "./ConversationBody";
import { scrollConversationTarget } from "./conversation-scroll";
import { SourceMessageBranch } from "./RunBranch";
import { SourceLiveToolSteps } from './SourceLiveToolSteps';
import { sourceMessageSearchText } from "./source-message-search";
import { useSearchComposition } from "./search-composition";

const records = connectionRecords<LocalMessages>();

export function AdoptedHistory({ task, client, preserveReading, navigateReading, search, inputRef, closeSearch, available = false, changed, openTask, queryState, initialTarget, onInitialTargetConsumed, searchTarget, onPromptsLoaded }: {
  task: BoardTask; client: ReturnType<typeof createLocalSessionClient>; preserveReading: () => void; navigateReading?: () => void;
  search: boolean; inputRef: RefObject<HTMLInputElement | null>; closeSearch: () => void;
  available?: boolean; changed?: () => Promise<void>; openTask?: (id: string) => void;
  queryState?: { value: string; change: (value: string) => void };
  initialTarget?: { key: string; query: string }; onInitialTargetConsumed?: () => void;
  searchTarget?: HTMLElement | null;
  onPromptsLoaded?: (prompts: string[], page?: Pick<LocalMessages, "sourceId" | "nextCursor">) => void;
}) {
  const cache = records(client), source = task.nativeSource!;
  const key = JSON.stringify([task.id, source.historyBoundary]);
  const [page, setPage] = useState(() => cache.get(key)), [error, setError] = useState("");
  const prompts = useMemo(() => (page?.messages || []).filter(message => message.role === "user").map(message => message.text).reverse(), [page?.messages]);
  useEffect(() => { onPromptsLoaded?.(prompts, page ? { sourceId: page.sourceId, nextCursor: page.nextCursor } : undefined); },
    [onPromptsLoaded, prompts, page?.sourceId, page?.nextCursor]);
  const [busy, setBusy] = useState(false), [localQuery, setLocalQuery] = useState(""), [match, setMatch] = useState(0);
  const query = queryState?.value ?? localQuery;
  // A cached hit can become stale when the original history is read again.
  const pendingTarget = useRef(initialTarget);
  const [restoreMissing, setRestoreMissing] = useState(false);
  useEffect(() => { if (initialTarget) onInitialTargetConsumed?.(); }, []);
  const setQuery = (value: string) => { pendingTarget.current = undefined; setRestoreMissing(false); (queryState?.change ?? setLocalQuery)(value); };
  const searchInput = useSearchComposition(query, setQuery, search);
  const [branchMessage, setBranchMessage] = useState<string>();
  const canBranch = available && task.disposition === "active" && !task.running
    && !["submitting", "queued", "running", "unconfirmed"].includes(task.currentRun?.status || "");
  const content = useRef<HTMLElement>(null), request = useRef<AbortController | null>(null), alive = useRef(true);
  const oldDraft = useSessionComposer(client, task.id, task.sessionId);
  const nextDraft = useRunComposerDraft(client, task.id);
  async function read(older = false) {
    if (request.current || older && !page?.nextCursor) return;
    const controller = new AbortController(); request.current = controller; setBusy(true); setError("");
    try {
      const result = await client.sourceHistory(task.id, controller.signal, older ? page?.nextCursor || undefined : undefined);
      if (!alive.current || controller.signal.aborted) return;
      if (result.session.id !== source.sessionId) throw new Error("原历史不属于本卡，未显示");
      const previous = cache.get(key);
      if (older && previous?.sourceId !== result.sourceId) throw new Error("原历史边界已变化，请核验原记录");
      const next = mergeConversationHistory(previous, result, older);
      if (previous?.sourceId !== result.sourceId) setBranchMessage(undefined);
      if (older) preserveReading();
      rememberConversation(cache, key, next); setPage(next);
    } catch (reason) {
      if (!alive.current || controller.signal.aborted) return;
      if (!temporaryReadFailure(reason)) { cache.delete(key); setPage(undefined); }
      setError(reason instanceof Error ? reason.message : "原历史暂不可读");
    } finally { if (request.current === controller) { request.current = null; if (alive.current) setBusy(false); } }
  }
  useEffect(() => {
    alive.current = true; void read();
    return () => { alive.current = false; request.current?.abort(); request.current = null; };
  }, [key, client]);
  const messages = page?.messages || [];
  const matches = useMemo(() => {
    const needle = search ? query.trim().toLocaleLowerCase() : "";
    return needle ? messages.flatMap((m, i) => sourceMessageSearchText(m).includes(needle) ? [i] : []) : [];
  }, [messages, query, search]);
  const matchIndices = useMemo(() => new Set(matches), [matches]);
  const current = matches.length ? match % matches.length : -1;
  useEffect(() => { setMatch(0); }, [query]);
  useEffect(() => {
    const target = pendingTarget.current;
    if (!target) return;
    if (!search || query !== target.query) { pendingTarget.current = undefined; setRestoreMissing(false); return; }
    if (!page) return;
    const positions = matches.flatMap((index, at) => `source:${page.sourceId}:${messages[index]?.id}` === target.key ? [at] : []);
    if (positions.length === 1) { setRestoreMissing(false); setMatch(positions[0]!); }
    else setRestoreMissing(true);
  }, [search, query, matches, page, messages]);
  useEffect(() => { if (search) inputRef.current?.focus({ preventScroll: true }); }, [search, searchTarget]);
  useEffect(() => {
    if (!search || current < 0) return;
    preserveReading();
    const target = content.current?.querySelector<HTMLElement>(`[data-message-index="${matches[current]}"]`);
    if (!target) return;
    const locate = () => { if (!revealConversationContent(target)) return false; scrollConversationTarget(target, "center"); return true; };
    const observer = new MutationObserver(() => { if (locate()) observer.disconnect(); });
    if (!locate()) observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-kb-deferred"] });
    return () => observer.disconnect();
  }, [search, current, query, matches[current]]);
  // Draft subscribers update on every keystroke; keep unchanged history elements
  // (including their action slots) stable so memoized messages can stay asleep.
  const loadToolDetail = useCallback((messageId: string, partId: string, signal: AbortSignal, window: 'head' | 'tail', cursor?: string): Promise<SourceLiveToolDetail> =>
    client.sourceHistoryToolDetail(task.id, messageId, partId, signal, window, cursor), [client, task.id]);
  const historyMessages = useMemo(() => messages.map((m, i) => {
    const windowed = messages.length >= 60 && !m.tools?.some(tool => tool.status === "running" || tool.status === "pending");
    return <ConversationMessage key={`${page?.sourceId}:${m.id}`} {...m} index={i} immediate={i >= messages.length - 3} windowed={windowed}
    deferLayout={windowed && i < messages.length - 3 && branchMessage !== m.id
      && (!search || current < 0 || Math.abs(i - matches[current]!) > 3)}
    messageKey={`source:${page?.sourceId}:${m.id}`} label={m.role === "user" ? "你" : !m.text && m.tools?.length ? '工具执行' : source.tool === "claude" ? "Claude" : source.tool === "qoder" ? "Qoder" : "Codex"}
    match={search && matchIndices.has(i)} active={search && matches[current] === i} searchQuery={search && matchIndices.has(i) ? query : ""}
    actions={source.tool !== "qoder" && !!m.text && !m.tools?.length && m.id && openTask && changed && <button type="button" data-kb-reading-action disabled={!canBranch}
      aria-expanded={branchMessage === m.id} onClick={() => { preserveReading(); setBranchMessage(branchMessage === m.id ? undefined : m.id); }}>
      {m.role === "user" ? "修改并分支" : "从此处继续"}</button>}>
    {controlsVisible => <>{source.tool !== "qoder" && m.id && branchMessage === m.id && openTask && changed && <SourceMessageBranch taskId={task.id} messageId={m.id}
      position={m.role === "user" ? "before" : "after"} tool={source.tool} revision={task.revision} client={client}
      available={canBranch} changed={changed} openTask={openTask} />}
    {!!m.tools?.length && <SourceLiveToolSteps tools={m.tools} truncated={m.toolsTruncated} messageId={m.id} searchQuery={search && matchIndices.has(i) ? query : ""}
      detailsVisible={controlsVisible} loadDetail={page?.toolHistory ? loadToolDetail : undefined} />}</>}
  </ConversationMessage>;}), [messages, page?.sourceId, page?.toolHistory, source.tool, search, matches, matchIndices, current, query, openTask, changed, canBranch, branchMessage, preserveReading, task.id, task.revision, client, loadToolDetail]);
  const searchBar = search && <div className="kb-conversation-search"><input ref={inputRef} aria-label="搜索接入前对话" placeholder="正文、工具名、文件路径" title="仅搜索已加载正文及工具摘要；详细参数和输出需展开后查找" maxLength={200} value={searchInput.value} {...searchInput.bind} onKeyDown={e => {
      if (e.key === "Enter" && !searchInput.isComposingKey(e) && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && matches.length) { e.preventDefault(); pendingTarget.current = undefined; setRestoreMissing(false); setMatch(n => (n + (e.shiftKey ? -1 : 1) + matches.length) % matches.length); }
    }} /><small>{matches.length ? `${current + 1} / ${matches.length}` : query ? "未找到" : `${messages.length} 条`}</small>
      <button aria-label="上一个匹配" disabled={!matches.length} onClick={() => { pendingTarget.current = undefined; setRestoreMissing(false); setMatch(n => (n - 1 + matches.length) % matches.length); }}>上一条</button>
      <button aria-label="下一个匹配" disabled={!matches.length} onClick={() => { pendingTarget.current = undefined; setRestoreMissing(false); setMatch(n => (n + 1) % matches.length); }}>下一条</button><button onClick={closeSearch}>关闭搜索</button></div>;
  return <section ref={content} data-kb-adopted-history aria-label="接入前的原会话历史">
    {searchTarget ? createPortal(searchBar, searchTarget) : searchBar}
    {search && restoreMissing && <small className="kb-history-note kb-search-restore-note" role="status">先前的搜索位置不在当前已加载记录中，请重新定位或读取更早记录。</small>}
    <div className="kb-history-pages"><small>接入前对话 · {messages.length} 条已加载</small>
      {page?.nextCursor && <button disabled={busy} onClick={() => void read(true)}>{busy ? "读取中…" : "加载更早原对话"}</button>}
      {!page && !error && <small>正在读取原历史…</small>}
      {error && <><span className="kb-inline-error" role="alert">{error}</span><button disabled={busy} onClick={() => void read()}>重试读取原历史</button></>}
    </div>
    <FileReferenceProvider taskId={task.id} client={client} onNavigate={preserveReading} onReturnNavigate={navigateReading}>
      {historyMessages}
    </FileReferenceProvider>
    {oldDraft.text && <details className="kb-native"><summary>接入前的未发送草稿</summary><p>{oldDraft.text}</p>
      <button disabled={!!nextDraft.pending || !!nextDraft.submission || !!nextDraft.text && nextDraft.text !== oldDraft.text} onClick={() => {
        const text = oldDraft.currentText(); if (nextDraft.importUnsent(text)) oldDraft.clearDraft(text);
      }}>放入输入区（不发送）</button><small>已有新草稿时不会覆盖；原草稿保留至手动取用。</small></details>}
    <p className="kb-history-note">以上为接入前的原历史；以下为看板接续轮次，仍是同一原会话。</p>
  </section>;
}
