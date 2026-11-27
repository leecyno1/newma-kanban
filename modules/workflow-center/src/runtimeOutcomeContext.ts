type RuntimeSummaryInput = {
  id: string;
  organizationId: string;
  runId: string;
  status: string;
  jobs: Array<{ nodeId: string; status: string; attempt: number }>;
};

export function runtimeJobDisplayStatus(jobStatus: string, nodeStatus: string): string {
  if (jobStatus === "waiting" && nodeStatus === "completed") return "completion_pending";
  return jobStatus === "waiting" && nodeStatus === "waiting_review" ? "waiting_review" : jobStatus;
}

export function isRuntimeCurrent(runId: string | undefined, execution: RuntimeSummaryInput | undefined, organizationId: string | undefined): execution is RuntimeSummaryInput {
  return Boolean(runId && organizationId && execution && execution.runId === runId && execution.organizationId === organizationId);
}

export function currentRuntimeForSelection<T extends RuntimeSummaryInput>(selectedRunId: string, snapshotRunId: string | undefined, execution: T | undefined, organizationId: string | undefined): T | undefined {
  return selectedRunId === snapshotRunId && isRuntimeCurrent(selectedRunId, execution, organizationId) ? execution : undefined;
}

export function runtimeOutcomeContext(runId: string | undefined, execution: RuntimeSummaryInput | undefined, organizationId: string | undefined) {
  if (!isRuntimeCurrent(runId, execution, organizationId)) return null;
  return {
    executionId: execution.id,
    status: execution.status,
    unknownNodes: execution.jobs.filter(job => job.status === "outcome_unknown")
      .map(job => ({ nodeId: job.nodeId, attempt: job.attempt })),
    note: "结果未确认不等于失败或取消；用户核验后可记录证据并确认成功并继续（不会重做原节点、不补造业务输出），也可确认风险后重试。需人工审核的节点仍待审核。",
  };
}
