import { useSyncExternalStore } from "react";
import type { LocalMessage, ReplyReceipt } from "./local-session-client";
import { scopedComposerRecords } from "./conversation-cache";
import { composerStorage } from "./composer-storage";
import { reconcileSourceReadBack, type PendingSourceMessage, type SourceBoundary } from "./source-readback";
import { useQuestionDraftWarning } from "./question-draft-warning";

type Request = { id: string; text: string; model: string; modelSlot?: "live-start"; transport?: "source-live"; boundary?: SourceBoundary; textEdited?: boolean; modelEdited?: boolean };
type State = { text: string; model: string; liveStartModel: string; pendingMessages: PendingSourceMessage[]; consumedSourceMessages: string[]; error: string; sending: boolean; checking: boolean; stopping: boolean; recoveryBlocked: boolean; stopError?: string; storageNote?: string;
  request?: Request; receipt?: ReplyReceipt };
type Entry = { value: State; listeners: Set<() => void>; persisted: boolean; client: object };
const records = scopedComposerRecords<Entry>();

/** Unsent drafts and delivery identity survive a refresh; permissions never do. */
export function useSessionComposer(client: object, taskId?: string, sessionId?: string | null) {
  const cache = records(client);
  const storage = composerStorage(client, "source", taskId && sessionId ? JSON.stringify([taskId, sessionId]) : undefined);
  const key = JSON.stringify([storage.scope, taskId, sessionId]);
  if (!cache.has(key)) {
    const { value: saved, error } = storage.read<Pick<State, "text" | "model" | "liveStartModel" | "request" | "receipt" | "pendingMessages" | "consumedSourceMessages">>();
    cache.set(key, { value: { text: saved?.text || "", model: saved?.model || "", liveStartModel: saved?.liveStartModel || "", request: saved?.request, receipt: saved?.receipt,
      pendingMessages: Array.isArray(saved?.pendingMessages) ? saved.pendingMessages : [],
      consumedSourceMessages: Array.isArray(saved?.consumedSourceMessages) ? saved.consumedSourceMessages : [], error: error || "", sending: false, checking: false, stopping: false, recoveryBlocked: !!error,
      storageNote: error || (saved ? "已恢复本标签页草稿；不会自动发送" : "") }, listeners: new Set(), persisted: !!saved && !error, client });
  }
  const entry = cache.get(key)!;
  if (entry.client !== client && !entry.listeners.size) {
    // A reconnect retains the shared pending identity, not the old connection's transient reply.
    entry.value = { ...entry.value, sending: false, checking: false, stopping: false,
      receipt: entry.value.receipt && { ...entry.value.receipt, answer: "", error: "" } };
    entry.client = client;
  }
  const state = useSyncExternalStore(listener => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; }, () => entry.value);
  useQuestionDraftWarning(!!state.text && (!storage.enabled || !!state.recoveryBlocked || !entry.persisted));
  function saveCurrent(value = entry.value) {
    const { text, model, liveStartModel, request, receipt, pendingMessages, consumedSourceMessages } = value;
    // Store prompts and receipt identity in this tab, never replies, authorization or the connection token.
    const pending = receipt && !["completed", "cancelled"].includes(receipt.status) ? { id: receipt.id, sessionId: receipt.sessionId,
      status: receipt.status, startedAt: receipt.startedAt, requestedModel: receipt.requestedModel, source: receipt.source, answer: "", error: "" } : undefined;
    return storage.save(text || model || liveStartModel || request || pending || pendingMessages.length || consumedSourceMessages.length
      ? { text, model, liveStartModel, request, receipt: pending, pendingMessages, consumedSourceMessages } : undefined);
  }
  function update(value: Partial<State>) {
    if (entry.value.request && !("request" in value)) {
      const { request, text } = entry.value;
      const modelKey = request.modelSlot === "live-start" ? "liveStartModel" : "model";
      const textEdited = value.text !== undefined && value.text !== text;
      const modelEdited = value[modelKey] !== undefined && value[modelKey] !== entry.value[modelKey];
      if (textEdited || modelEdited) value = { ...value, request: { ...request,
        textEdited: textEdited ? true : request.textEdited, modelEdited: modelEdited ? true : request.modelEdited } };
    }
    entry.value = { ...entry.value, ...value };
    if (entry.value.recoveryBlocked) {
      entry.listeners.forEach(listener => listener());
      return false;
    }
    const { text, model, liveStartModel, request } = entry.value;
    const error = saveCurrent();
    entry.persisted = !error;
    entry.value.storageNote = error || (storage.enabled && (text || model || liveStartModel || request) ? "草稿已保留于本标签页，刷新可恢复" : "");
    entry.listeners.forEach(listener => listener());
    return !error;
  }
  function transferableText() {
    const value = entry.value;
    if (value.recoveryBlocked || value.request || value.sending || value.stopping || value.checking
      || value.pendingMessages.length || ["running", "unconfirmed"].includes(value.receipt?.status || "")) return undefined;
    return value.text;
  }
  return { ...state, update, transferableText,
    copyIntoEmpty(text: string) {
      if (!storage.enabled || !text.trim() || transferableText() !== "") return false;
      const next = { ...entry.value, text, storageNote: "已保存草稿副本" };
      if (saveCurrent(next)) return false;
      entry.value = next;
      entry.persisted = true;
      entry.listeners.forEach(listener => listener());
      return true;
    },
    acknowledgeRecovery() {
      if (!entry.value.recoveryBlocked) return true;
      const error = saveCurrent();
      if (error) {
        entry.value = { ...entry.value, storageNote: error };
        entry.listeners.forEach(listener => listener());
        return false;
      }
      entry.value = { ...entry.value, recoveryBlocked: false, error: "", storageNote: "已确认原会话状态；当前草稿已保留于本标签页" };
      entry.persisted = true;
      entry.listeners.forEach(listener => listener());
      return true;
    },
    currentText() { return entry.value.text; },
    isCurrentRequest(id: string) { return entry.value.request?.id === id; },
    stopWaiting() {
      if (!entry.value.sending || !entry.value.request) return;
      update({ sending: false, error: "已停止等待回执；原任务可能仍在执行，请先核验，不会自动重发。" });
    },
    clearDraft(text: string) { if (entry.value.text === text) return update({ text: "" }); return false; },
    beginStop() {
      if (entry.value.stopping) return false;
      update({ stopping: true, stopError: "" });
      return true;
    },
    begin(request: Request) {
      if (entry.value.recoveryBlocked || entry.value.sending || entry.value.request || ["running", "unconfirmed"].includes(entry.value.receipt?.status || "")) return false;
      if (!storage.enabled) {
        update({ error: "当前连接无法保存投递记录，本次未发送；请复制草稿并重新连接" });
        return false;
      }
      if (!update({ request: { ...request, textEdited: false, modelEdited: false }, sending: true, error: "", receipt: undefined })) {
        update({ request: undefined, sending: false, error: "草稿存储不可用，本次未发送；请复制输入后重试" }); return false;
      }
      return true;
    },
    accept(request: Request, receipt: ReplyReceipt) {
      if (receipt.sessionId !== sessionId) throw Error("回执不属于当前会话，请核验投递");
      if (entry.value.request?.id !== request.id) return;
      if (receipt.status === "unconfirmed") {
        update({ sending: false, checking: false, error: "投递结果待核验。草稿保留，不自动重发。" });
        return;
      }
      if (receipt.status === "reviewed") {
        update({ receipt, sending: false, checking: false, request: undefined, error: "" });
        return;
      }
      const submitted = entry.value.request;
      const pendingMessages = entry.value.pendingMessages.some(item => item.requestId === submitted.id) ? entry.value.pendingMessages
        : [...entry.value.pendingMessages, { requestId: submitted.id, text: submitted.text, boundary: submitted.boundary, startedAt: receipt.startedAt,
          ...(receipt.sourceMessageId && receipt.sourceId ? { nativeMessageId: receipt.sourceMessageId, nativeSourceId: receipt.sourceId } : {}) }];
      update({ receipt, sending: false, checking: false, request: undefined, error: "", pendingMessages,
        text: submitted.textEdited === false && entry.value.text.trim() === request.text ? "" : entry.value.text,
        ...(submitted.modelSlot === "live-start"
          ? { liveStartModel: submitted.modelEdited === false && entry.value.liveStartModel.trim() === request.model ? "" : entry.value.liveStartModel }
          : { model: submitted.modelEdited === false && entry.value.model.trim() === request.model ? "" : entry.value.model }) });
    },
    fail(request: Request, error: string, rejected = false) {
      if (entry.value.request?.id !== request.id) return;
      update({ error, sending: false, ...(rejected ? { request: undefined } : {}) });
    },
    acceptReviewed(receipt: ReplyReceipt) {
      if (receipt.sessionId !== sessionId || receipt.status !== "reviewed" || entry.value.sending
        || entry.value.receipt?.status === "running") return;
      update({ receipt, ...(!entry.value.request ? { error: "" } : {}), stopError: "" });
    },
    observe(receipt: ReplyReceipt) {
      if (receipt.sessionId !== sessionId) return;
      if (entry.value.request || entry.value.receipt === receipt) return;
      if (entry.value.receipt && entry.value.receipt.id !== receipt.id) return;
      if (["completed", "cancelled", "delivered", "reviewed"].includes(entry.value.receipt?.status || "") && receipt.status !== entry.value.receipt?.status) return;
      const previous = entry.value.receipt;
      if (entry.persisted && previous && !["completed", "cancelled"].includes(receipt.status)
        && previous.status === receipt.status && previous.startedAt === receipt.startedAt && previous.requestedModel === receipt.requestedModel) {
        entry.value = { ...entry.value, receipt };
        entry.listeners.forEach(listener => listener());
        return;
      }
      update({ receipt, ...(["completed", "cancelled"].includes(receipt.status) ? { stopError: "" } : {}) });
    },
    readBackMessages(messages: LocalMessage[], sourceId?: string) {
      const result = reconcileSourceReadBack(entry.value.pendingMessages, messages, sourceId, entry.value.consumedSourceMessages);
      if (result.matched) update({ pendingMessages: result.remaining, consumedSourceMessages: result.consumed });
    },
  };
}
