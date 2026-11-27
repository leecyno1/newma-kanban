import { expect, it } from "vitest";
import { runtimeJobDisplayStatus, runtimeOutcomeContext } from "./runtimeOutcomeContext";

it("distinguishes pending human review from an external operation still waiting", () => {
  expect(runtimeJobDisplayStatus("waiting", "waiting_review")).toBe("waiting_review");
  expect(runtimeJobDisplayStatus("waiting", "completed")).toBe("completion_pending");
  expect(runtimeJobDisplayStatus("waiting", "running")).toBe("waiting");
  expect(runtimeJobDisplayStatus("outcome_unknown", "blocked")).toBe("outcome_unknown");
});

it("tells the Agent about both manual verification and retry without claiming an automatic result", () => {
  const context = runtimeOutcomeContext("run", { id: "execution", organizationId: "org", runId: "run", status: "paused", jobs: [{ nodeId: "source", status: "outcome_unknown", attempt: 1 }] }, "org");
  expect(context?.note).toContain("确认成功并继续");
  expect(context?.note).toContain("不会重做");
  expect(context?.note).toContain("不补造业务输出");
});
