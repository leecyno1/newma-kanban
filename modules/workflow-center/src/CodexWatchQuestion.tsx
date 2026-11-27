import { memo, useEffect, useState } from "react";
import type { CodexWatchEvent } from "./local-session-client";
import { connectionRecords } from "./conversation-cache";
import { useAttentionItem } from "./ConversationAttention";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { useQuestionDraftWarning } from "./question-draft-warning";
import { scrollConversationTarget } from "./conversation-scroll";

export type WatchQuestion = Extract<CodexWatchEvent, { type: "question-request" }> & {
  generation: number;
  state: "pending" | "submitting" | "sent" | "unconfirmed" | "resolved";
  error?: string;
};

type Draft = { choices: string[]; custom: string[] };
const draftsFor = connectionRecords<Draft>();

/** Draft answers remain in this page's memory and are never written to the receipt store. */
export const CodexWatchQuestion = memo(function CodexWatchQuestion({ question, connected, client, scope, submit }: {
  question: WatchQuestion; connected: boolean; client: object; scope: string;
  submit: (question: WatchQuestion, answers: string[], skip: boolean) => void;
}) {
  const key = JSON.stringify([scope, question.requestKey, question.reviewToken]);
  const drafts = draftsFor(client);
  const [draft, setDraft] = useState<Draft>(() => drafts.get(key) || {
    choices: question.questions.map(() => ""), custom: question.questions.map(() => ""),
  });
  const editable = question.canAnswer && question.state === "pending";
  const available = editable && connected;
  const answers = question.questions.map((_, index) => draft.custom[index]?.trim() || draft.choices[index] || "");
  const valid = answers.length > 0 && answers.every(Boolean);
  const answered = answers.filter(Boolean).length;
  const unsaved = (draft.choices.some(Boolean) || draft.custom.some(Boolean))
    && question.state !== "sent" && question.delivery !== "sent";
  useQuestionDraftWarning(unsaved);
  const attention = useAttentionItem(editable, "Codex 原端提问");
  const ime = useImeKeyboardGuard(key);
  useEffect(() => { if (question.state === "sent" || question.delivery === "sent") drafts.delete(key); },
    [drafts, key, question.state, question.delivery]);

  function update(next: Draft) { drafts.set(key, next); setDraft(next); }
  function choose(index: number, label: string) {
    const choices = [...draft.choices], custom = [...draft.custom];
    choices[index] = label; custom[index] = ""; update({ choices, custom });
  }
  function focusMissing() {
    const index = answers.findIndex(value => !value);
    const group = attention.current?.querySelector<HTMLElement>(`[data-kb-question-index="${index}"]`);
    const input = group?.querySelector<HTMLElement>("[data-kb-attention-input]:not(:disabled)");
    if (group && input) { scrollConversationTarget(group); input.focus({ preventScroll: true }); }
  }
  function send(skip: boolean) {
    if (!available) return;
    if (!skip && !valid) { focusMissing(); return; }
    submit(question, skip ? [] : answers, skip);
  }

  return <section {...ime.bind} ref={attention} tabIndex={-1} className="kb-question" aria-label="Codex 原端提问" onKeyDown={event => {
    if (ime.isComposingKey(event)) return;
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key === "Enter") {
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) send(false);
    } else if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.repeat && /^[1-9]$/.test(event.key)
      && event.target instanceof HTMLInputElement && event.target.type === "radio" && editable) {
      const group = event.target.closest<HTMLElement>("[data-kb-question-index]");
      const index = Number(group?.dataset.kbQuestionIndex), optionIndex = Number(event.key) - 1;
      const option = question.questions[index]?.options[optionIndex];
      if (!option) return;
      event.preventDefault(); event.stopPropagation(); choose(index, option.label);
      group?.querySelector<HTMLElement>(`[data-kb-option-index="${optionIndex}"]`)?.focus({ preventScroll: true });
    }
  }}>
    <header className="kb-question-head"><strong>Codex 需要你补充信息</strong>
      {editable && <span><small>已答 {answered}/{answers.length}</small>
        {answers.length > 1 && !valid && <button type="button" data-kb-reading-action onClick={focusMissing}>定位未答</button>}</span>}
    </header>
    {question.incomplete ? <small>问题含保密内容或格式暂不支持，请在原窗口处理。</small>
      : question.questions.map((item, index) => <fieldset key={index} data-kb-question-index={index}>
          <legend>{item.header || `问题 ${index + 1}`}{item.options.length ? " · 单选" : " · 文字回答"}</legend>
          <p>{item.question}</p>
          <div className="kb-question-options">{item.options.map((option, n) => <label key={n}>
            <input data-kb-attention-input data-kb-option-index={n} type="radio" name={key + index} disabled={!editable}
              checked={draft.choices[index] === option.label} onChange={() => choose(index, option.label)} />
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
            {n < 9 && <kbd aria-hidden="true">{n + 1}</kbd>}
          </label>)}</div>
          <textarea data-kb-attention-input rows={2} maxLength={4000} readOnly={!editable} aria-label={`${item.header || `问题 ${index + 1}`} 补充回答`}
            placeholder={item.options.length ? "或输入自己的回答…" : "输入回答…"} value={draft.custom[index] || ""}
            onChange={event => {
              const choices = [...draft.choices], custom = [...draft.custom];
              custom[index] = event.target.value; if (event.target.value.trim()) choices[index] = "";
              update({ choices, custom });
            }} />
        </fieldset>)}
    {question.state === "pending" && !question.canAnswer && !question.incomplete && <small>当前连接未启用回答，请在原窗口处理。</small>}
    {editable && <small>{question.blocking ? "原端正在等待回答。" : "原端可继续运行，请在问题失效前回答。"}</small>}
    {editable && !connected && <small role="status">连接已断开，草稿保留；重新连接后可回答。</small>}
    {available && <div className="kb-approval-actions"><button type="button" className="kb-primary" disabled={!valid} onClick={() => send(false)}>提交回答</button>
      <button type="button" onClick={() => send(true)}>跳过全部问题</button>
      <small>选项聚焦时 1–9 选择 · ⌘/Ctrl+Enter 提交</small></div>}
    {question.state === "submitting" && <small role="status">正在发送回答…</small>}
    {question.state === "sent" && <small role="status">此请求已有回答发送；请以原端结果为准。</small>}
    {question.state === "unconfirmed" && <small role="status">回答结果待核验，不会自动重发；请在原端确认。</small>}
    {question.state === "resolved" && <small role="status">原端问题已结束；具体结果请在原端核对。</small>}
    {unsaved && <small className="kb-history-note">回答仅保存在当前页面，刷新可能丢失。</small>}
    {question.error && <p role="alert" className="kb-inline-error">{question.error}</p>}
  </section>;
});

