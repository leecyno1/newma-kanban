import type { RunInputReceipt } from "./local-session-client";
import type { RunStreamState } from "./run-stream-model";

export function acceptedInput(receipt: RunInputReceipt) {
  return receipt.status === "queued" || receipt.status === "delivered";
}

export function sameInputRequest(a: RunInputReceipt, b: RunInputReceipt) {
  return a.requestId === b.requestId && a.expectedTurnId === b.expectedTurnId && a.text === b.text
    && JSON.stringify(a.attachmentIds || []) === JSON.stringify(b.attachmentIds || []);
}

/** Native acknowledgement wins over a late queue HTTP response or stale poll. */
export function mergeInputReceipts(saved: Record<string, RunInputReceipt> | undefined,
  local: Record<string, RunInputReceipt>, native: RunStreamState["inputStates"], ended: boolean) {
  const result = { ...saved };
  for (const [id, receipt] of Object.entries(local)) {
    const previous = result[id];
    if (!previous || !sameInputRequest(previous, receipt) || !["delivered", "rejected", "cancelled"].includes(previous.status)
      && !(previous.status === "queued" && receipt.status === "unconfirmed")) result[id] = receipt;
  }
  for (const [id, state] of Object.entries(native || {})) {
    const previous = result[id];
    if (previous && !["delivered", "rejected", "cancelled"].includes(previous.status)) result[id] = { ...previous, ...state };
  }
  if (ended) for (const [id, receipt] of Object.entries(result)) {
    if (receipt.status === "queued") result[id] = { ...receipt, status: "unconfirmed", error: "执行已结束，补充结果待核验；不会自动重发" };
  }
  return result;
}
