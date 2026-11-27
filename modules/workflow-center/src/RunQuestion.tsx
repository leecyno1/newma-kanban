import { useEffect, useId, useRef, useState } from "react";
import type { BoardRun, createLocalSessionClient } from "./local-session-client";
import type { RunQuestion as Question } from "./run-stream-model";
import { createReceiptRecords } from "./receipt-records";
import { useAttentionItem } from "./ConversationAttention";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { scrollConversationTarget } from "./conversation-scroll";
import { useQuestionDraftWarning } from "./question-draft-warning";
import { elicitationWebUrl, questionAnswerText, questionFieldError } from "./question-field";

interface Draft { choices: string[][]; custom: string[] }
interface AnswerReceipt { status: "sending" | "sent" | "unconfirmed"; answers: string[][]; rejected: boolean; request: object }
const useDraftRecords = createReceiptRecords<Draft | undefined>();
const useSubmittedReceipt = createReceiptRecords<AnswerReceipt | undefined>();

export function RunQuestion({ id, question, run, client, ended, synced, reread, reading }: {
  id: string; question: Question; run: Pick<BoardRun, "id" | "taskId" | "status"> & { request?: Pick<BoardRun["request"], "adapter"> }; client: ReturnType<typeof createLocalSessionClient>; ended: boolean; synced: boolean;
  reread?: () => void; reading?: boolean;
}) {
  const key = JSON.stringify([run.taskId, run.id, id]);
  const drafts = useDraftRecords(client, key), submitted = useSubmittedReceipt(client, key);
  const draft = drafts.value || { choices: question.questions.map(() => []), custom: question.questions.map(() => "") };
  const formId = useId();
  const local = submitted.value, waiting = local?.status === "sending";
  const hasDraft = draft.choices.some(values => values.length > 0) || draft.custom.some(Boolean);
  const unsaved = hasDraft && !ended && !["sent", "expired"].includes(question.status) && local?.status !== "sent";
  useQuestionDraftWarning(unsaved);
  const [error, setError] = useState("");
  const ownedAttempt = useRef<AnswerReceipt | undefined>(undefined);
  const deadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scope = client.draftScope?.();
  function markUnconfirmed(attempt: AnswerReceipt) {
    const current = submitted.get();
    if (current?.request === attempt.request && current.status === "sending") submitted.set({ ...current, status: "unconfirmed" });
  }
  useEffect(() => () => {
    clearTimeout(deadline.current);
    if (ownedAttempt.current) markUnconfirmed(ownedAttempt.current);
    ownedAttempt.current = undefined;
  }, [client, key, scope]);
  const available = !ended && question.status === "pending" && !local;
  const urlRequest = question.source?.url !== undefined;
  const webUrl = urlRequest ? elicitationWebUrl(question.source?.url) : undefined;
  const needsVerification = !ended && !["sent", "expired"].includes(question.status) && local?.status !== "sent"
    && (question.status === "unconfirmed" || local?.status === "unconfirmed");
  const attention = useAttentionItem(available || needsVerification, needsVerification ? "回答待核验" : "Agent 提问");
  const ime = useImeKeyboardGuard(key);
  const answers = question.questions.map((q, i) => {
    const text = questionAnswerText(q, draft.custom[i]);
    return [...new Set([...draft.choices[i]!, ...(q.custom !== false && text ? [text] : [])])];
  });
  const fieldErrors = answers.map((a, i) => questionFieldError(question.questions[i]!, a));
  const answered = fieldErrors.map(error => !error);
  const answeredCount = answered.filter(Boolean).length;
  const valid = answers.length > 0 && answeredCount === answers.length && (!urlRequest || !!webUrl);
  function update(value: Draft) { drafts.set(value); setError(""); }
  function focusMissing() {
    const index = answered.findIndex(value => !value);
    const group = attention.current?.querySelector<HTMLElement>(`[data-kb-question-index="${index}"]`);
    const input = group?.querySelector<HTMLElement>("[data-kb-attention-input]:not(:disabled)");
    if (group && input) { scrollConversationTarget(group); input.focus({ preventScroll: true }); }
  }
  function choose(i: number, label: string) {
    const choices = [...draft.choices];
    choices[i] = question.questions[i]?.multiple
      ? choices[i]!.includes(label) ? choices[i]!.filter(v => v !== label) : [...choices[i]!, label]
      : [label];
    const custom = [...draft.custom];
    if (!question.questions[i]?.multiple) custom[i] = "";
    update({ choices, custom });
  }
  const retryAnswer = question.status === "unconfirmed" ? { answers: question.answers, rejected: question.rejected === true }
    : question.status === "pending" && local?.status === "unconfirmed" ? local : null;
  const retryAvailable = !ended && run.status === "running" && run.request?.adapter === "opencode-native" && local?.status !== "sent"
    && retryAnswer && (retryAnswer.rejected || Array.isArray(retryAnswer.answers));
  async function send(reject: boolean, retry = false) {
    if (!synced || (retry ? !retryAvailable || submitted.get()?.status === "sending" : !available || submitted.get())) return;
    if (!retry && !reject && !valid) {
      setError("还有问题未回答，已定位到第一处。"); focusMissing(); return;
    }
    const attempt: AnswerReceipt = { status: "sending", answers: reject ? [] : retry ? retryAnswer!.answers! : answers, rejected: reject, request: {} };
    ownedAttempt.current = attempt;
    setError(""); submitted.set(attempt);
    const timer = setTimeout(() => markUnconfirmed(attempt), 15000);
    deadline.current = timer;
    try {
      const result = await client.respondQuestion(run.taskId, run.id, id, attempt.answers, reject, ...(retry ? [true] as const : []));
      if (result.status === "invalid" && result.questionId === id && question.source
        && result.rejected === reject && JSON.stringify(result.answers) === JSON.stringify(attempt.answers)) {
        if (submitted.get()?.request === attempt.request) {
          submitted.set(undefined); setError(result.error || "表单未发送，请修改后提交。");
        }
        return;
      }
      const matching = (result.questionId === undefined || result.questionId === id) && result.rejected === reject
        && JSON.stringify(result.answers) === JSON.stringify(attempt.answers);
      const receipt: AnswerReceipt = { ...attempt, status: result.status === "sent" && matching ? "sent" : "unconfirmed" };
      if (submitted.get()?.request === attempt.request) {
        submitted.set(receipt);
        if (receipt.status === "sent") drafts.set(undefined);
      }
    } catch (e) {
      if (submitted.get()?.request === attempt.request) {
        markUnconfirmed(attempt);
        setError(e instanceof Error ? e.message : "未读取到回答回执");
      }
    } finally {
      clearTimeout(timer);
      if (deadline.current === timer) deadline.current = undefined;
      if (ownedAttempt.current === attempt) ownedAttempt.current = undefined;
    }
  }
  const displayed = question.status === "sent" || question.status === "unconfirmed" ? question.rejected ? [] : question.answers
    : local && !local.rejected ? local.answers : undefined;
  const submittedLabel = urlRequest ? "已提交选择，网页结果以工具后续返回为准" : "已提交回答";
  const rejectedLabel = urlRequest ? "已拒绝此请求" : "已跳过";
  const status = question.status === "sent" ? question.rejected ? rejectedLabel : submittedLabel
    : ended || question.status === "expired" ? "此轮已结束"
    : local?.status === "sending" ? "提交中…" : local?.status === "sent" ? local.rejected ? rejectedLabel : submittedLabel
    : question.status === "unconfirmed" ? question.rejected ? "跳过结果待核验，不会自动重发" : "回答待核验，不会重复发送"
    : local ? "回答待核验，不会重复发送" : "";
  return <section {...ime.bind} ref={attention} tabIndex={-1} className="kb-question" aria-label="Agent 提问" onKeyDown={e => {
    if (ime.isComposingKey(e)) return;
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "Enter") {
      e.preventDefault(); e.stopPropagation(); if (!e.repeat) void send(false);
    } else if (!e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.repeat && /^[1-9]$/.test(e.key)
      && e.target instanceof HTMLInputElement && ["radio", "checkbox"].includes(e.target.type) && available) {
      const group = e.target.closest<HTMLElement>("[data-kb-question-index]");
      const index = Number(group?.dataset.kbQuestionIndex), optionIndex = Number(e.key) - 1;
      const option = question.questions[index]?.options[optionIndex];
      if (!option) return;
      e.preventDefault(); e.stopPropagation(); choose(index, option.label);
      group?.querySelector<HTMLElement>(`[data-kb-option-index="${optionIndex}"]`)?.focus({ preventScroll: true });
    }
  }}>
    <header className="kb-question-head"><strong>{urlRequest ? "工具需要网页处理" : "需要你补充信息"}</strong>
      {available && <span><small>{question.source ? "已满足" : "已答"} {answeredCount}/{answers.length}</small>{answers.length > 1 && !valid &&
        <button type="button" data-kb-reading-action onClick={focusMissing}>定位未答</button>}</span>}
    </header>
    {question.source && <p className="kb-history-note">工具：{question.source.server} · {question.source.message}<br />请勿填写密码、密钥或验证码。</p>}
    {urlRequest && <div className="kb-question-web">
      {webUrl && available && synced ? <a href={webUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">打开工具网页 · {new URL(webUrl).host}</a>
        : <small>{!webUrl ? "工具地址无效，请在原工具核验。" : available && !synced ? "正在同步，暂不能打开此链接。" : "此链接不再开放，请查看工具后续结果。"}</small>}
      <p className="kb-history-note">打开网页不会自动提交选择或授予工程权限。这里仅回传你的选择，不代表网页操作已完成。</p>
    </div>}
    {question.questions.map((q, i) => <fieldset key={i} data-kb-question-index={i} disabled={!available}>
      <legend>{q.header || `问题 ${i + 1}`}{q.required === false ? " · 可选" : ""}{!q.options.length ? q.field?.type === "number" || q.field?.type === "integer" ? " · 数字" : " · 文字回答" : q.multiple ? " · 多选" : " · 单选"}</legend>
      <p>{q.question}</p>
      {available ? <>
        <div className="kb-question-options">{q.options.map((option, n) => <label key={n}>
          <input data-kb-attention-input data-kb-option-index={n} type={q.multiple ? "checkbox" : "radio"} name={`${formId}-${i}`} checked={draft.choices[i]!.includes(option.label)} onChange={() => choose(i, option.label)} />
          <span>{option.label}{option.description && <small>{option.description}</small>}</span>
          {n < 9 && <kbd aria-hidden="true">{n + 1}</kbd>}
        </label>)}</div>
        {q.required === false && draft.choices[i]!.length > 0 && <button type="button" onClick={() => {
          const choices = [...draft.choices], custom = [...draft.custom]; choices[i] = []; custom[i] = ""; update({ choices, custom });
        }}>清除此项</button>}
        {q.custom !== false && <textarea data-kb-attention-input rows={q.field ? 1 : 2} maxLength={4000} aria-label={`${q.header || `问题 ${i + 1}`} 补充回答`}
          inputMode={q.field?.type === "number" || q.field?.type === "integer" ? "decimal" : undefined}
          aria-invalid={answers[i]!.length > 0 && !!fieldErrors[i]} placeholder={q.field?.format || (q.field ? "填写此项…" : "或输入自己的回答…")}
          value={draft.custom[i]} onChange={e => {
            const custom = [...draft.custom], choices = [...draft.choices]; custom[i] = e.target.value;
            if (!q.multiple && questionAnswerText(q, e.target.value)) choices[i] = [];
            update({ choices, custom });
          }} />}
        {answers[i]!.length > 0 && fieldErrors[i] && <small className="kb-inline-error">{fieldErrors[i]}</small>}
      </> : displayed?.[i]?.length ? <div className="kb-question-answer">
        {question.status !== "sent" && local?.status !== "sent" && <small>本次回答（待核验）</small>}
        <p>{displayed[i]!.join("、")}</p>
      </div> : null}
    </fieldset>)}
    {available ? <div className="kb-approval-actions"><button className="kb-primary" disabled={!synced || !valid} onClick={() => void send(false)}>{urlRequest ? "提交选择" : "提交回答"}</button>
      <button disabled={!synced} onClick={() => void send(true)}>{urlRequest ? "拒绝此请求" : "跳过问题"}</button>
      <small>{synced ? "选项聚焦时 1–9 选择 · Tab 切换 · ⌘/Ctrl+Enter 提交 · 不改变工具权限" : run.status === "unconfirmed" ? "本轮执行结果待核验，暂不能回答问题" : "正在同步本轮状态…"}</small></div> : <small role="status">{status}</small>}
    {unsaved && <small className="kb-history-note">回答仅保存在当前页面，刷新可能丢失。</small>}
    {!ended && question.status !== "sent" && question.status !== "expired" && !waiting
      && (question.status === "unconfirmed" || local?.status === "unconfirmed") && reread &&
      <button type="button" disabled={reading} onClick={reread} title="只读取已有记录，不会重复提交回答">{reading ? "正在回读…" : "重新读取本轮记录"}</button>}
    {retryAvailable && <button type="button" disabled={!synced || waiting} onClick={() => void send(retryAnswer!.rejected, true)}
      title="只在原端仍等待同一个问题时，再提交上次的同一回答；不重新运行任务">{waiting ? "正在核对…" : retryAnswer!.rejected ? "核对原端并重试跳过" : "核对原端并重试回答"}</button>}
    {error && question.status !== "sent" && <p role="alert" className="kb-inline-error">{error}</p>}
  </section>;
}
