import { afterEach, expect, it, vi } from "vitest";
import { modPageContextSchema } from "@newma-desk/contracts";
import { buildContext } from "./App";

afterEach(() => vi.unstubAllGlobals());

it("publishes runs metadata inside the strict context summary", () => {
  vi.stubGlobal("window", { location: { search: "?workspace=runs&mod=workflow-runs" } });
  const context = buildContext("runs");
  expect(modPageContextSchema.safeParse(context).success).toBe(true);
  expect(context.data.summary).toHaveProperty("runtime");
  expect(context.data).not.toHaveProperty("runtime");
  expect(context.view.id).toBe("workflow-runs");
});
