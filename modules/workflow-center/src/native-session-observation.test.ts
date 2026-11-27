import { expect, it } from "vitest";
import { mergeNativeSessionObservation as merge } from "./native-session-observation";
import type { TerminalInfo } from "./local-session-client";

it("keeps explicit inactivity newer than delayed HTTP or socket observations", () => {
  const session = { nativeId: "ses_original", cwd: "/project", observedAt: 5 };
  const initial: Pick<TerminalInfo, "nativeSession" | "nativeSessionInactiveAt"> = { nativeSession: session };
  const home = merge(initial, { nativeSessionInactiveAt: 6 });
  expect(home).toEqual({ nativeSession: undefined, nativeSessionInactiveAt: 6 });
  expect(merge(home, initial)).toBe(home);
  expect(merge(home, {})).toBe(home);
  expect(merge(home, { nativeSessionInactiveAt: 6 })).toBe(home);
  const resumed = merge(home, { nativeSession: { ...session, nativeId: "ses_resumed", observedAt: 7 } });
  expect(resumed.nativeSession?.nativeId).toBe("ses_resumed");
  expect(resumed.nativeSessionInactiveAt).toBeUndefined();
  expect(merge(resumed, home)).toBe(resumed);
  expect(merge(resumed, { nativeSession: { ...resumed.nativeSession! } })).toBe(resumed);
});
