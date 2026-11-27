import { useEffect, useRef, useState } from "react";
import type { SourceLiveQuestion, createLocalSessionClient } from "./local-session-client";
import { composerStorage } from "./composer-storage";
import { connectionRecords } from "./conversation-cache";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { useQuestionDraftWarning } from "./question-draft-warning";
import { useAttentionItem } from "./ConversationAttention";
import { scrollConversationTarget } from "./conversation-scroll";

type Draft = { choices: string[][]; custom: string[] };
type Receipt = { requestId: string; reviewToken: string; reject: boolean; status: "unconfirmed" | "delivered" };
const draftsFor = connectionRecords<Draft>();

/** Answers stay in memory; only the request identity is stored in this tab. */
export function SourceLiveQuestionCard({ question, taskId, sessionId, revision, client, disabled, editingDisabled = disabled, refresh }: {
  question: SourceLiveQuestion; taskId: string; sessionId: string; revision: number;
  client: ReturnType<typeof createLocalSessionClient>; disabled: boolean; editingDisabled?: boolean; refresh: () => void;
}) {
  const key = JSON.stringify([taskId, sessionId, question.id]);
  const draftKey = JSON.stringify([key, question.reviewToken]);
  const drafts = draftsFor(client);
  const storage = composerStorage(client, "live-question", key);
  const [saved] = useState(() => storage.read<Receipt>());
  const [record, setRecord] = useState(saved.value);
  const [draft, setDraft] = useState<Draft>(() => drafts.get(draftKey) || {
    choices: question.questions.map(() => []), custom: question.questions.map(() => "") });
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState(saved.error || "");
  const locked = useRef(!!saved.value || !!saved.error);
  const mounted = useRef(true);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ime = useImeKeyboardGuard(draftKey);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; clearTimeout(deadline.current); }; }, []);
  const status = question.deliveryStatus === "acknowledged" ? "acknowledged" : record?.status === "unconfirmed" || question.deliveryStatus === "unconfirmed" ? "unconfirmed" : record?.status || question.deliveryStatus;
  const unsaved = (draft.choices.some(values => values.length > 0) || draft.custom.some(Boolean)) && status !== "delivered";
  useQuestionDraftWarning(unsaved);
  const reviewValid = /^[a-f0-9]{64}$/.test(question.reviewToken);
  const answers = question.questions.map((q, i) => [...new Set([...(draft.choices[i] || []),
    ...(q.custom && draft.custom[i]?.trim() ? [draft.custom[i]!.trim()] : [])])]);
  const answered = answers.map((values, i) => values.length > 0 && values.length <= 32 && (question.questions[i]?.multiple || values.length === 1));
  const answeredCount = answered.filter(Boolean).length;
  const valid = answers.length > 0 && answeredCount === answers.length;
  const available = question.canAnswer && reviewValid && !status && !saved.error && storage.enabled;
  const attention = useAttentionItem(available, "原端 Agent 提问");
  function focusMissing() {
    const index = answered.findIndex(value => !value);
    const group = attention.current?.querySelector<HTMLElement>(`[data-kb-question-index="${index}"]`);
    const input = group?.querySelector<HTMLElement>("[data-kb-attention-input]:not(:disabled)");
    if (group && input) { scrollConversationTarget(group); input.focus({ preventScroll: true }); }
  }
  function update(next: Draft) { drafts.set(draftKey, next); setDraft(next); setError(""); }
  function choose(index: number, label: string) {
    const choices = draft.choices.map(values => [...values]), custom = [...draft.custom];
    choices[index] = question.questions[index]?.multiple
      ? choices[index]!.includes(label) ? choices[index]!.filter(value => value !== label) : [...choices[index]!, label]
      : [label];
    if (!question.questions[index]?.multiple) custom[index] = "";
    update({ choices, custom });
  }
  async function send(reject: boolean) {
    if (disabled || locked.current || !available) return;
    if (!reject && !valid) { setError("还有问题未回答，已定位到第一处。"); focusMissing(); return; }
    const existing = storage.read<Receipt>();
    if (existing.value || existing.error) { locked.current = true; setRecord(existing.value); setError(existing.error || "已有待核验回答，请在原工具确认。"); return; }
    const pending: Receipt = { requestId: crypto.randomUUID(), reviewToken: question.reviewToken, reject, status: "unconfirmed" };
    if (storage.save(pending)) { setError("无法保存回答回执，本次未提交。"); return; }
    locked.current = true; setRecord(pending); setWaiting(true); setError("");
    deadline.current = setTimeout(() => { if (mounted.current) setWaiting(false); }, 15000);
    try {
      const result = await client.sourceLiveQuestion(taskId, revision, question.id, pending.requestId, reject ? [] : answers, reject, pending.reviewToken);
      if (!sessionId.startsWith("opencode:") || result.sessionId !== sessionId.slice("opencode:".length)
          || result.questionId !== question.id || !["delivered", "unconfirmed"].includes(result.status)) throw Error("回执身份不匹配");
      const next: Receipt = { ...pending, status: result.status };
      const failed = storage.save(next);
      if (result.status === "delivered" && !failed) drafts.delete(draftKey);
      if (mounted.current) { setRecord(failed ? pending : next); if (failed) setError("回答回执未保存，请在原工具核验。"); }
    } catch {
      if (mounted.current) setError("回答结果待核验，不会自动重发；请在原工具核对。");
    } finally {
      clearTimeout(deadline.current); deadline.current = undefined;
      if (mounted.current) { setWaiting(false); refresh(); }
    }
  }
  return <section {...ime.bind} ref={attention} tabIndex={-1} className="kb-question" aria-label="原端 Agent 提问" onKeyDown={event => {
    if (ime.isComposingKey(event)) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "Enter") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) void send(false);
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.repeat && /^[1-9]$/.test(event.key)
      && event.target instanceof HTMLInputElement && ["radio", "checkbox"].includes(event.target.type) && available && !editingDisabled) {
      const group = event.target.closest<HTMLElement>("[data-kb-question-index]");
      const index = Number(group?.dataset.kbQuestionIndex), optionIndex = Number(event.key) - 1;
      const option = question.questions[index]?.options[optionIndex];
      if (!option) return;
      event.preventDefault(); event.stopPropagation(); choose(index, option.label);
      group?.querySelector<HTMLElement>(`[data-kb-option-index="${optionIndex}"]`)?.focus({ preventScroll: true });
    }
  }}>
    <header className="kb-question-head"><strong>原端需要你补充信息</strong>{available && <span><small>已答 {answeredCount}/{answers.length}</small>
      {answers.length > 1 && !valid && <button type="button" data-kb-reading-action disabled={editingDisabled} onClick={focusMissing}>定位未答</button>}</span>}</header>
    {!question.canAnswer || !reviewValid ? <small>问题格式或身份不可核验，请在原工具处理。</small> : question.questions.map((q, i) => <fieldset key={i} data-kb-question-index={i} disabled={!available || editingDisabled}>
      <legend>{q.header || `问题 ${i + 1}`}{!q.options.length ? " · 文字回答" : q.multiple ? " · 多选" : " · 单选"}</legend>
      <p>{q.question}</p>
      {available && <><div className="kb-question-options">{q.options.map((option, n) => <label key={n}>
        <input data-kb-attention-input data-kb-option-index={n} type={q.multiple ? "checkbox" : "radio"} name={key + i} checked={draft.choices[i]?.includes(option.label) || false} onChange={() => choose(i, option.label)} />
        <span>{option.label}{option.description && <small>{option.description}</small>}</span>{n < 9 && <kbd aria-hidden="true">{n + 1}</kbd>}
      </label>)}</div>
      {q.custom && <textarea data-kb-attention-input rows={2} maxLength={4000} aria-label={`${q.header || `问题 ${i + 1}`} 补充回答`} placeholder="或输入自己的回答…" value={draft.custom[i] || ""} onChange={event => {
        const custom = [...draft.custom], choices = draft.choices.map(values => [...values]); custom[i] = event.target.value;
        if (!q.multiple && event.target.value.trim()) choices[i] = [];
        update({ choices, custom });
      }} />}</>}
    </fieldset>)}
    {available ? <div className="kb-approval-actions"><button type="button" className="kb-primary" disabled={disabled || !valid} onClick={() => void send(false)}>提交回答</button>
      <button type="button" disabled={disabled} onClick={() => void send(true)}>跳过问题</button><small>选项聚焦时 1–9 选择 · ⌘/Ctrl+Enter 提交</small></div>
      : status && <small role="status">{waiting ? "正在提交回答…" : status === "acknowledged" ? "已人工解除等待，回答结果仍不确定，请在原端处理" : status === "delivered" ? "回答已投递，等待原端继续" : "回答结果待核验，不会自动重发"}</small>}
    {!storage.enabled && <small>本标签页无法保存回答回执，请在原工具处理。</small>}
    {waiting && <button type="button" onClick={() => setWaiting(false)}>停止等待回执</button>}
    {unsaved && <small className="kb-history-note">回答仅保存在当前页面，刷新可能丢失。</small>}
    {error && <p role="alert" className="kb-inline-error">{error}</p>}
  </section>;
}
