export class VerificationRefreshError extends Error {
  constructor() { super("核验回执已收到，但页面刷新未完成；请刷新并核对运行状态。"); }
}

export async function verifyAndRefresh(submit: () => Promise<void>, refresh: () => Promise<unknown>): Promise<void> {
  await submit();
  try { await refresh(); } catch { throw new VerificationRefreshError(); }
}
