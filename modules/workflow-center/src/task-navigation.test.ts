import { expect, it } from "vitest";
import { visitTaskTrail, type TaskTrail } from "./task-navigation";

const empty = (): TaskTrail => ({ ids: [], index: -1 });
it("records visible visits and traverses confirmed destinations without duplicating them", () => {
  let trail = empty();
  for (const id of ["first", "second", "third"]) trail = visitTaskTrail(trail, id);
  trail = visitTaskTrail(trail, "second", 1);
  expect(trail).toEqual({ ids: ["first", "second", "third"], index: 1 });
  trail = visitTaskTrail(trail, "first", 0);
  trail = visitTaskTrail(trail, "third", 2);
  expect(trail.index).toBe(2);
  expect(trail.ids).toEqual(["first", "second", "third"]);
});
it("branches navigation when another task is opened after going back", () => {
  let trail = { ids: ["first", "second", "third"], index: 1 };
  trail = visitTaskTrail(trail, "another");
  expect(trail).toEqual({ ids: ["first", "second", "another"], index: 2 });
});
it("does not record loading, hidden or unchanged snapshots", () => {
  const trail = { ids: ["first", "second"], index: 0 };
  expect(visitTaskTrail(trail, "")).toBe(trail);
  expect(visitTaskTrail(trail, "first")).toBe(trail);
});
it("does not mistake a different destination for the requested history position", () => {
  expect(visitTaskTrail({ ids: ["first", "second"], index: 1 }, "another", 0))
    .toEqual({ ids: ["first", "second", "another"], index: 2 });
});
it("bounds navigation memory without modifying the previous trail", () => {
  const previous = { ids: Array.from({ length: 40 }, (_, i) => String(i)), index: 39 };
  const next = visitTaskTrail(previous, "next");
  expect(next.ids).toHaveLength(40); expect(next.ids[0]).toBe("1"); expect(next.ids[39]).toBe("next");
  expect(previous.ids[0]).toBe("0"); expect(previous.ids[39]).toBe("39");
});
