import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { composerStorage } from "./composer-storage";
import { connectionRecords } from "./conversation-cache";
import { useQuestionDraftWarning } from "./question-draft-warning";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { isSendShortcut } from "./send-shortcut";
import type { ChildInputReceipt, createLocalSessionClient } from "./local-session-client";

type Client = ReturnType<typeof createLocalSessionClient>;
type Request = { requestId: string; expectedTurnId: string; text: string };
type Draft = { text: string; pending?: Request & { textEdited?: boolean } };
const unsavedDrafts = connectionRecords<{ draft: Draft; problem: string; dispose: () => void }>();
type Props = { client: Client; taskId: string; runId: string; itemId: string; childId: string; turnId: string; available: boolean; parentEnded: boolean; onInteractionChange?: (active: boolean) => void };

async function waitForReceipt<T>(operation: Promise<T>, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => { onTimeout?.(); reject(Error("receipt timeout")); }, 15000);
    })]);
  } finally { clearTimeout(timer); }
}

export function CodexChildComposer({ client, taskId, runId, itemId, childId, turnId, available, parentEnded, onInteractionChange }: Props) {
  const ime = useImeKeyboardGuard();
  const storage = composerStorage(client, "codex-child", JSON.stringify([taskId, runId, itemId, childId]));
  const drafts = unsavedDrafts(client);
  const draftKey = JSON.stringify([taskId, runId, itemId, childId]);
  const [initial] = useState(() => {
    const saved = storage.read<Draft>(), unsaved = drafts.get(draftKey);
    return { ...saved, value: unsaved?.draft || saved.value, problem: unsaved?.problem || "" };
  });
  const [draft, setDraft] = useState<Draft>(() => initial.value || { text: "" });
  const current = useRef(draft); current.current = draft;
  const [error, setError] = useState(initial.error || (!storage.enabled ? "无法保存本地草稿，暂不能发送" : ""));
  const [storageProblem, setStorageProblem] = useState(initial.problem);
  useQuestionDraftWarning(!!draft.text && (!storage.enabled || !!initial.error || !!storageProblem));
  const [receipts, setReceipts] = useState<ChildInputReceipt[]>();
  const [blocked, setBlocked] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reviewId, setReviewId] = useState<string>();
  const [reviewNote, setReviewNote] = useState("");
  const [checkedPendingId, setCheckedPendingId] = useState<string>();
  const [reviewMissing, setReviewMissing] = useState(false);
  const [focused, setFocused] = useState(false);
  const alive = useRef(true);
  const inFlight = useRef(false);
  const readSequence = useRef(0);
  const reader = useRef<AbortController | null>(null);
  const layerOrigin = useRef<HTMLElement | null>(null);
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const reviewInput = useRef<HTMLTextAreaElement>(null);

  useEffect(() => { alive.current = true; return () => { alive.current = false; readSequence.current++; reader.current?.abort(); }; }, []);
  useEffect(() => { setConfirming(false); }, [turnId, available]);
  useLayoutEffect(() => { if (confirming) confirmButton.current?.focus({ preventScroll: true }); }, [confirming]);
  useLayoutEffect(() => { if (reviewId || reviewMissing) reviewInput.current?.focus({ preventScroll: true }); }, [reviewId, reviewMissing]);
  useEffect(() => { onInteractionChange?.(focused || confirming || !!reviewId || reviewMissing || busy); }, [focused, confirming, reviewId, reviewMissing, busy, onInteractionChange]);
  useEffect(() => () => { onInteractionChange?.(false); }, [onInteractionChange]);

  function forgetUnsaved() {
    drafts.get(draftKey)?.dispose();
    drafts.delete(draftKey);
  }
  function rememberUnsaved(value: Draft, problem: string) {
    if (!value.text && !value.pending) { forgetUnsaved(); return; }
    let entry = drafts.get(draftKey);
    if (!entry) {
      const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
      window.addEventListener("beforeunload", warn);
      entry = { draft: value, problem, dispose: () => window.removeEventListener("beforeunload", warn) };
      drafts.set(draftKey, entry);
    }
    entry.draft = value; entry.problem = problem;
  }

  function save(value: Draft, retainOnError = false) {
    const problem = storage.save(value.text || value.pending ? value : undefined);
    if (problem) {
      if (retainOnError) {
        current.current = value;
        rememberUnsaved(value, problem);
        if (alive.current) setDraft(value);
      }
      if (alive.current) setStorageProblem(problem);
      return false;
    }
    if (storage.enabled) forgetUnsaved();
    else if (retainOnError) rememberUnsaved(value, "");
    if (alive.current) setStorageProblem("");
    current.current = value;
    if (alive.current) setDraft(value);
    return true;
  }
  function same(receipt: ChildInputReceipt, pending: Request) {
    return receipt.requestId === pending.requestId && receipt.expectedTurnId === pending.expectedTurnId
      && receipt.text === pending.text && receipt.itemId === itemId && receipt.childId === childId;
  }
  function settle(receipt: ChildInputReceipt) {
    const pending = current.current.pending;
    if (!pending || !same(receipt, pending) || !["delivered", "rejected", "unconfirmed", "reviewed"].includes(receipt.status)) return;
    if (receipt.status === "unconfirmed") return;
    save({ text: receipt.status === "delivered" && pending.textEdited === false && current.current.text.trim() === pending.text ? "" : current.current.text });
  }
  async function check() {
    reader.current?.abort();
    const controller = new AbortController(); reader.current = controller;
    const sequence = ++readSequence.current;
    try {
      const result = await waitForReceipt(client.childInputs(taskId, runId, itemId, childId, controller.signal), () => controller.abort());
      if (!alive.current || sequence !== readSequence.current || client.draftScope?.() !== storage.scope) return;
      setReceipts(result.receipts);
      setBlocked(result.blockedByUnconfirmed);
      const pending = current.current.pending;
      setCheckedPendingId(pending?.requestId);
      const found = pending && result.receipts.find(receipt => same(receipt, pending));
      if (found) settle(found);
      setError(initial.error || (!storage.enabled ? "无法保存本地草稿，暂不能发送" : ""));
    } catch {
      if (alive.current && sequence === readSequence.current && client.draftScope?.() === storage.scope) { setReceipts(undefined); setError("回执暂不可读，请核验后再发送"); }
    } finally {
      if (sequence === readSequence.current) reader.current = null;
    }
  }
  useEffect(() => { void check(); }, [client, taskId, runId, itemId, childId]);
  useEffect(() => { if (parentEnded && current.current.pending) void check(); }, [parentEnded]);
  const unknown = !!draft.pending || blocked || !!receipts?.some(receipt => receipt.status === "unconfirmed");
  const ready = available && !!turnId && !!receipts && !unknown && !error && !storageProblem && !busy && !!draft.text.trim() && storage.enabled;
  function closeLayer() {
    setConfirming(false); setReviewId(undefined); setReviewMissing(false);
    if (layerOrigin.current?.isConnected) layerOrigin.current.focus({ preventScroll: true });
  }
  function restoreReviewFocus() {
    if (reviewInput.current?.closest("[data-kb-child-layer]")?.contains(document.activeElement)) {
      composerInput.current?.focus({ preventScroll: true });
    }
  }
  async function send() {
    if (!ready || inFlight.current) return;
    const request = { requestId: crypto.randomUUID(), expectedTurnId: turnId, text: draft.text.trim() };
    if (!save({ ...current.current, pending: { ...request, textEdited: false } })) return;
    if (document.activeElement === confirmButton.current) composerInput.current?.focus({ preventScroll: true });
    setCheckedPendingId(undefined);
    readSequence.current++; reader.current?.abort(); reader.current = null;
    inFlight.current = true; setBusy(true); setConfirming(false);
    let receipt: ChildInputReceipt | undefined;
    try {
      const result = await waitForReceipt(client.appendChildInput(taskId, runId, itemId, childId, request));
      if (same(result, request) && ["delivered", "rejected", "unconfirmed"].includes(result.status)) receipt = result;
    } catch { /* Outcome may be unknown, even if the request failed locally. */ }
    // A closed card may already have been reopened and edited in a new component.
    // Leave the durable reservation intact; its new owner can read back the receipt.
    if (!alive.current || client.draftScope?.() !== storage.scope) return;
    if (receipt) {
      settle(receipt);
      if (alive.current) setReceipts(previous => [...(previous || []).filter(item => item.requestId !== receipt!.requestId), receipt!]);
    }
    if (alive.current && !receipt) setError("投递结果待核验，不会自动重发");
    inFlight.current = false;
    if (alive.current) setBusy(false);
  }
  async function review(receipt: ChildInputReceipt) {
    const note = reviewNote.trim();
    if (!parentEnded || !note || busy || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    readSequence.current++; reader.current?.abort(); reader.current = null;
    try {
      const result = await client.reviewChildInput(taskId, runId, itemId, childId, receipt.requestId, note);
      if (!alive.current || client.draftScope?.() !== storage.scope) return;
      if (result.status !== "reviewed" || result.reviewNote !== note || !same(result, receipt)) throw Error();
      restoreReviewFocus();
      settle(result); setReviewId(undefined); setReviewNote("");
      setReceipts(previous => (previous || []).map(item => item.requestId === result.requestId ? result : item));
      await check();
    } catch {
      if (alive.current) setError("人工核验结果待回读，请先核验回执");
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const missing = parentEnded && !!draft.pending && checkedPendingId === draft.pending.requestId && !!receipts
    && !receipts.some(receipt => receipt.requestId === draft.pending?.requestId);
  async function reviewLocalMissing() {
    const pending = current.current.pending, note = reviewNote.trim();
    if (!missing || !pending || !note || busy || inFlight.current) return;
    inFlight.current = true; setBusy(true);
    readSequence.current++; reader.current?.abort(); reader.current = null;
    try {
      const result = await client.reviewMissingChildInput(taskId, runId, itemId, childId,
        { requestId: pending.requestId, expectedTurnId: pending.expectedTurnId, text: pending.text }, note);
      if (!alive.current || client.draftScope?.() !== storage.scope) return;
      if (result.status !== "reviewed" || result.source !== "local-unreserved" || result.reviewNote !== note || !same(result, pending)) throw Error();
      restoreReviewFocus();
      settle(result); setReviewMissing(false); setReviewNote("");
      setReceipts(previous => [...(previous || []), result]);
      await check();
    } catch {
      if (alive.current) setError("人工核验结果待回读，请先核验回执");
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return <section {...ime.bind} aria-label="子任务补充" onFocusCapture={() => setFocused(true)}
    onBlurCapture={event => { ime.bind.onBlurCapture?.(event); if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
    <label>补充子任务<textarea ref={composerInput} aria-label="补充子任务" value={draft.text} maxLength={16000}
      onChange={event => {
        const value = current.current, text = event.target.value;
        save({ ...value, text, ...(value.pending && text !== value.text ? { pending: { ...value.pending, textEdited: true } } : {}) }, true);
      }}
      onKeyDown={event => { if (!ime.isComposingKey(event) && isSendShortcut(event, "mod-enter") && ready) { event.preventDefault(); if (!event.repeat) { layerOrigin.current = event.currentTarget; setConfirming(true); } } }} /></label>
    <button type="button" disabled={!ready} onClick={event => { layerOrigin.current = event.currentTarget; setConfirming(true); }}>发送给子任务</button>
    {confirming && <div role="group" data-kb-child-layer aria-label="确认发送给子任务">确认发送给子任务？<button ref={confirmButton} type="button" disabled={!ready} onClick={() => void send()}>确认发送</button><button type="button" data-kb-child-layer-close onClick={closeLayer}>取消</button></div>}
    {unknown && <small>投递结果待核验，不会自动重发。{!parentEnded && "父任务结束后可人工核验已有回执。"}</small>}
    {(unknown || error) && <button type="button" disabled={busy} onClick={() => void check()}>核验回执</button>}
    {error && <small role="status">{error}</small>}
    {storageProblem && <><small role="status">{storageProblem}</small><button type="button" onClick={() => { save(current.current); }}>重试保存草稿</button></>}
    {missing && typeof client.reviewMissingChildInput === "function" && <button type="button" disabled={busy} onClick={event => { layerOrigin.current = event.currentTarget; setReviewId(undefined); setReviewMissing(true); setReviewNote(""); }}>核验本地未记录请求</button>}
    {missing && reviewMissing && <div role="group" data-kb-child-layer aria-label="核验本地未记录请求"><small>服务端未找到预留记录，请先检查原会话；记录不会证明消息是否送达，也不会重发。</small>
      <label>核验记录<textarea ref={reviewInput} aria-label="核验记录" maxLength={500} value={reviewNote} onChange={event => setReviewNote(event.target.value)} /></label>
      <button type="button" disabled={busy || !reviewNote.trim()} onClick={() => void reviewLocalMissing()}>确认已核验</button>
      <button type="button" data-kb-child-layer-close disabled={busy} onClick={closeLayer}>取消</button></div>}
    {receipts?.map(receipt => <div key={receipt.requestId}><small>{receipt.status === "delivered" ? "已投递给子任务" : receipt.status === "rejected" ? "子任务未接收" : receipt.status === "reviewed" ? "已人工核验，系统未确认投递结果" : "投递结果待核验"}{receipt.error && receipt.status !== "reviewed" ? " · " + receipt.error : ""}</small><pre>{receipt.text}</pre>
      {receipt.source === "local-unreserved" && <small>客户端记录，服务端未发现投递预留</small>}
      {receipt.reviewNote && <small>核验记录：{receipt.reviewNote}</small>}
      {receipt.status === "unconfirmed" && parentEnded && typeof client.reviewChildInput === "function" && <button type="button" disabled={busy} onClick={event => { layerOrigin.current = event.currentTarget; setReviewMissing(false); setReviewId(receipt.requestId); setReviewNote(""); }}>人工核验</button>}
      {reviewId === receipt.requestId && parentEnded && <div role="group" data-kb-child-layer aria-label="人工核验回执"><small>请先检查原会话；记录不会证明消息是否送达，也不会自动重发。</small>
        <label>核验记录<textarea ref={reviewInput} aria-label="核验记录" maxLength={500} value={reviewNote} onChange={event => setReviewNote(event.target.value)} /></label>
        <button type="button" disabled={busy || !reviewNote.trim()} onClick={() => void review(receipt)}>确认已核验</button>
        <button type="button" data-kb-child-layer-close disabled={busy} onClick={closeLayer}>取消</button></div>}
    </div>)}
  </section>;
}

