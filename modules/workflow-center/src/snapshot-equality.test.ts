import { expect, it } from "vitest";
import { sameSnapshotValue } from "./snapshot-equality";

it("compares JSON snapshot structure without depending on object key order", () => {
  expect(sameSnapshotValue({ a: 1, nested: { text: "需求", list: ["a", "b"] } },
    { nested: { list: ["a", "b"], text: "需求" }, a: 1 })).toBe(true);
  expect(sameSnapshotValue({ nested: ["a", "b"] }, { nested: ["b", "a"] })).toBe(false);
  expect(sameSnapshotValue({ nested: { status: "running" } }, { nested: { status: "completed" } })).toBe(false);
  expect(sameSnapshotValue({ nested: null }, { nested: {} })).toBe(false);
  expect(sameSnapshotValue({ present: undefined }, {})).toBe(false);
});
