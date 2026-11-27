import { expect, it } from "vitest";
import { reconcileSourceReadBack } from "./source-readback";

it("keeps readback identities unique without inspecting unrelated history identities", () => {
  let reads = 0;
  const old = Array.from({ length: 2000 }, (_, index) => ({
    role: index % 2 ? "assistant" : "user", text: `旧消息 ${index}`,
    get order(): [number, number] { reads++; return [index, 0]; },
  }));
  const pending = ["one", "two"].map(requestId => ({ requestId, text: "继续",
    boundary: { sourceId: "source", order: [2000, 0] as [number, number] } }));
  const message = { role: "user", text: "继续", order: [2001, 0] as [number, number] };
  const result = reconcileSourceReadBack(pending, [...old, message], "source");
  expect(result.remaining.map(item => item.requestId)).toEqual(["two"]);
  expect(reconcileSourceReadBack(result.remaining, [message], "source", result.consumed).remaining).toHaveLength(1);
  expect(reads).toBe(0);
});
