import { expect, test } from "vitest";
import { axisLetter, matrixCoordinate, moveOrSwapNode, reorderAxisById } from "./matrix";

test("moving into an occupied cell swaps the nodes without losing either", () => {
  const original = [{ id: "research", laneId: "a", stageId: "1" }, { id: "review", laneId: "b", stageId: "2" }];
  expect(moveOrSwapNode(original, "research", "b", "2")).toEqual([
    { id: "research", laneId: "b", stageId: "2" }, { id: "review", laneId: "a", stageId: "1" },
  ]);
  expect(original[0]?.laneId).toBe("a");
});

test("axis order controls the visible coordinate", () => {
  const lanes = [{ id: "a", name: "研究", description: "" }, { id: "b", name: "决策", description: "" }];
  const stages = [{ id: "1", name: "输入", description: "" }, { id: "2", name: "交付", description: "" }];
  expect(matrixCoordinate("b", "2", lanes, stages)).toBe("B2");
  expect(matrixCoordinate("b", "2", reorderAxisById(lanes, "b", "a"), stages)).toBe("A2");
  expect(axisLetter(25)).toBe("Z");
});
