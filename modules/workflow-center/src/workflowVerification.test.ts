import { expect, it, vi } from "vitest";
import { VerificationRefreshError, verifyAndRefresh } from "./workflowVerification";

it("does not refresh or retry when the verification receipt is unknown", async () => {
  const submit = vi.fn().mockRejectedValue(new Error("结果未确认"));
  const refresh = vi.fn();
  await expect(verifyAndRefresh(submit, refresh)).rejects.toThrow("结果未确认");
  expect(submit).toHaveBeenCalledOnce();
  expect(refresh).not.toHaveBeenCalled();
});

it("distinguishes a confirmed verification from a subsequent read failure", async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const refresh = vi.fn().mockRejectedValue(new Error("读取超时"));
  await expect(verifyAndRefresh(submit, refresh)).rejects.toBeInstanceOf(VerificationRefreshError);
  expect(submit).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
});
