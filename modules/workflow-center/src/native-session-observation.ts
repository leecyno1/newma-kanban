import type { TerminalInfo } from "./local-session-client";

type Observation = Pick<TerminalInfo, "nativeSession" | "nativeSessionInactiveAt">;

function time(value: Observation) {
  return Math.max(value.nativeSession?.observedAt ?? -1, value.nativeSessionInactiveAt ?? -1);
}

/** A route leaving its session is an observation too, not missing metadata.
 * Keep the newest explicit state when HTTP and the existing socket race. */
export function mergeNativeSessionObservation<T extends Observation>(current: T, incoming: Observation): T {
  if (time(incoming) < 0 || time(incoming) < time(current)) return current;
  const inactiveAt = incoming.nativeSessionInactiveAt;
  if (inactiveAt !== undefined && inactiveAt >= (incoming.nativeSession?.observedAt ?? -1)) {
    return !current.nativeSession && current.nativeSessionInactiveAt === inactiveAt ? current
      : { ...current, nativeSession: undefined, nativeSessionInactiveAt: inactiveAt };
  }
  const next = incoming.nativeSession;
  if (!next) return current;
  const previous = current.nativeSession;
  return current.nativeSessionInactiveAt === undefined && previous?.nativeId === next.nativeId
    && previous.cwd === next.cwd && previous.model === next.model && previous.observedAt === next.observedAt ? current
    : { ...current, nativeSession: next, nativeSessionInactiveAt: undefined };
}
