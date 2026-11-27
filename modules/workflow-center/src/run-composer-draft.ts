import { useSyncExternalStore } from "react";
import type { RunInputReceipt } from "./local-session-client";
import { scopedComposerRecords } from "./conversation-cache";
import { composerStorage } from "./composer-storage";
import { sameInputRequest } from "./run-input-receipts";
import { useQuestionDraftWarning } from "./question-draft-warning";

type Submission = { requestId: string; text?: string; attachmentIds?: string[]; textEdited?: boolean };
type Draft = { text: string; seeded?: boolean; pending?: { runId: string; receipt: RunInputReceipt; textEdited?: boolean }; submission?: Submission; syncRequestId?: string; recoveryBlocked?: boolean; storageNote?: string };
type Record = { value: Draft; listeners: Set<() => void>; persisted: boolean };
const records = scopedComposerRecords<Record>();

/** One unsent message across the live-turn and next-turn editors, scoped to this tab and task DB. */
export function useRunComposerDraft(client: object, taskId: string, observe = true) {
  const tasks = records(client);
  const storage = composerStorage(client, "run", taskId);
  const key = JSON.stringify([storage.scope, taskId]);
  if (!tasks.has(key)) {
    const { value: saved, error } = storage.read<Draft>();
    tasks.set(key, { value: { text: saved?.text || "", seeded: saved?.seeded, pending: saved?.pending, submission: saved?.submission, syncRequestId: saved?.syncRequestId,
      recoveryBlocked: !!error, storageNote: error || (saved ? "已恢复本标签页草稿；请重新确认后发送" : "") }, listeners: new Set(), persisted: !!saved && !error });
  }
  const record = tasks.get(key)!;
  const value = useSyncExternalStore(listener => {
    if (!observe) return () => {};
    record.listeners.add(listener);
    return () => { record.listeners.delete(listener); };
  }, () => record.value);
  useQuestionDraftWarning(observe && !!value.text && (!storage.enabled || !!value.recoveryBlocked || !record.persisted));
  function save(next: Draft, recover = false) {
    if (record.value.recoveryBlocked && !recover) {
      record.value = { ...next, recoveryBlocked: true };
      record.listeners.forEach(listener => listener());
      return false;
    }
    const { text, seeded, pending, submission, syncRequestId } = next;
    const error = storage.save(text || seeded || pending || submission || syncRequestId ? { text, seeded, pending, submission, syncRequestId } : undefined);
    record.persisted = !error;
    record.value = { ...next, recoveryBlocked: recover && !!error, storageNote: error || (storage.enabled && (text || pending || submission || syncRequestId) ? "草稿已保留于本标签页，刷新可恢复" : "") };
    record.listeners.forEach(listener => listener());
    return !error;
  }
  return { ...value,
    acknowledgeRecovery() {
      return !record.value.recoveryBlocked || save(record.value, true);
    },
    seedText(text: string) {
      // A cleared branch draft stays cleared across refresh; existing edits always win.
      if (record.value.recoveryBlocked || record.value.seeded) return;
      const canSeed = !record.value.text && !record.value.pending && !record.value.submission && text.length <= 16000;
      save({ ...record.value, seeded: true, text: canSeed ? text : record.value.text });
    },
    importUnsent(text: string) {
      if (record.value.recoveryBlocked || record.value.pending || record.value.submission || (record.value.text && record.value.text !== text)) return false;
      if (!text) return true;
      return save({ ...record.value, text });
    },
    reserveSubmission(submission: Submission) {
      if (!storage.enabled || record.value.recoveryBlocked || record.value.submission || record.value.syncRequestId) return false;
      if (save({ ...record.value, submission: { ...submission, textEdited: false } })) return true;
      save({ ...record.value, submission: undefined }); return false;
    },
    acceptSubmission(id: string) {
      const request = record.value.submission;
      if (request?.requestId !== id) return false;
      save({ ...record.value, submission: undefined, syncRequestId: id, text: request.textEdited === false && request.text !== undefined && record.value.text.trim() === request.text ? "" : record.value.text });
      return true;
    },
    clearSync(id: string) { if (record.value.syncRequestId === id) save({ ...record.value, syncRequestId: undefined }); },
    isSubmission(id: string) { return record.value.submission?.requestId === id; },
    rejectSubmission(id: string) { if (record.value.submission?.requestId === id) save({ ...record.value, submission: undefined }); },
    setText(text: string) {
      const { pending, submission } = record.value;
      const edited = text !== record.value.text;
      save({ ...record.value, text,
        ...(edited && pending ? { pending: { ...pending, textEdited: true } } : {}),
        ...(edited && submission ? { submission: { ...submission, textEdited: true } } : {}) });
    },
    replaceText(expected: string, text: string) {
      if (record.value.text !== expected) return false;
      const { pending, submission } = record.value;
      const edited = text !== expected;
      save({ ...record.value, text,
        ...(edited && pending ? { pending: { ...pending, textEdited: true } } : {}),
        ...(edited && submission ? { submission: { ...submission, textEdited: true } } : {}) });
      return true;
    },
    clearSent(text: string) { if (record.value.text.trim() === text) save({ ...record.value, text: "" }); },
    hold(runId: string, receipt: RunInputReceipt) {
      if (!storage.enabled || record.value.recoveryBlocked) return false;
      if (save({ ...record.value, pending: { runId, receipt, textEdited: false } })) return true;
      save({ ...record.value, pending: undefined }); return false;
    },
    isPending(runId: string, requestId: string) {
      return record.value.pending?.runId === runId && record.value.pending.receipt.requestId === requestId;
    },
    settle(runId: string, receipt: RunInputReceipt) {
      if (record.value.pending?.runId !== runId || !sameInputRequest(record.value.pending.receipt, receipt)) return;
      const pending = record.value.pending;
      save({ ...record.value, pending: undefined, text: pending.textEdited === false && ["queued", "delivered"].includes(receipt.status) && record.value.text.trim() === receipt.text ? "" : record.value.text,
        ...(receipt.status === "unconfirmed" ? { pending: { ...pending, receipt } } : {}) });
    },
  };
}
