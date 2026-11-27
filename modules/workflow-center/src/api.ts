import type {
  DelegationGrant,
  Identity,
  Principal,
  WorkflowArtifact,
  WorkflowEvent,
  WorkflowEdge,
  WorkflowNodeDefinition,
  WorkflowLaneDefinition,
  WorkflowOverview,
  WorkflowRun,
  WorkflowRunSnapshot,
  WorkflowRuntimeExecution,
  WorkflowRuntimeTrigger,
  WorkflowScope,
  WorkflowStageDefinition,
  WorkflowTemplate,
  WorkflowTemplateVersion,
} from "./types";

async function payload<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = typeof body?.detail === "string" ? body.detail : body?.detail?.message || `HTTP ${response.status}`;
    throw new Error(detail);
  }
  return body as T;
}

async function submitVerifiedSuccess(url: string, options: RequestInit, expected: { executionId: string; jobId: string; attempt: number; workspaceId: string }): Promise<WorkflowRuntimeExecution> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      fetch(url, { ...options, signal: controller.signal }).then(response => payload<WorkflowRuntimeExecution>(response)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("提交结果未确认，请刷新并核对审计记录")); }, 15_000);
      }),
    ]);
    const jobs = Array.isArray(result?.jobs) ? result.jobs.filter(job => job?.id === expected.jobId) : [];
    const job = jobs[0];
    if (result?.id !== expected.executionId || result.organizationId !== expected.workspaceId || jobs.length !== 1 ||
        job?.organizationId !== expected.workspaceId || job.executionId !== expected.executionId || job.attempt !== expected.attempt ||
        !["completed", "waiting"].includes(job.status)) {
      throw new Error("核验回执身份或状态不匹配，结果未确认；请刷新并核对审计记录");
    }
    return result;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readWorkflow<T>(url: string, headers: Record<string, string>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetch(url, { headers, signal: controller.signal }).then(response => payload<T>(response)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("工作流读取超时，请刷新后核对")); }, 15_000);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function requestHeaders(identity: Identity, actingPrincipalId: string, json = false) {
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    "X-User-Id": identity.userId,
    "X-Workspace-Id": identity.workspaceId,
    ...(actingPrincipalId ? { "X-Workflow-Principal-Id": actingPrincipalId } : {}),
  };
}

export function workflowClient(identity: Identity, actingPrincipalId: string) {
  const headers = (json = false) => requestHeaders(identity, actingPrincipalId, json);
  const json = (method: string, body: unknown) => ({ method, headers: headers(true), body: JSON.stringify(body) });
  return {
    overview: async () => readWorkflow<WorkflowOverview>("/api/workflows/overview", headers()),
    run: async (runId: string) => readWorkflow<WorkflowRunSnapshot>(`/api/workflows/runs/${encodeURIComponent(runId)}`, headers()),
    createPrincipal: async (input: { kind: "human" | "server_agent"; name: string; role: string; endpoint?: string; externalRef?: string; capabilities?: string[] }) => payload<Principal>(await fetch("/api/workflows/principals", json("POST", input))),
    createTemplate: async (input: { name: string; description: string; nodes: WorkflowNodeDefinition[]; edges: WorkflowEdge[]; lanes: WorkflowLaneDefinition[]; stages: WorkflowStageDefinition[] }) => payload<WorkflowTemplate>(await fetch("/api/workflows/templates", json("POST", input))),
    createTemplateVersion: async (templateId: string, input: { name: string; description: string; nodes: WorkflowNodeDefinition[]; edges: WorkflowEdge[]; lanes: WorkflowLaneDefinition[]; stages: WorkflowStageDefinition[]; expectedVersion: number; changeNote: string }) => payload<WorkflowTemplate>(await fetch(`/api/workflows/templates/${encodeURIComponent(templateId)}/versions`, json("POST", input))),
    templateVersions: async (templateId: string) => payload<{ versions: WorkflowTemplateVersion[] }>(await fetch(`/api/workflows/templates/${encodeURIComponent(templateId)}/versions`, { headers: headers() })),
    restoreTemplateVersion: async (templateId: string, sourceVersion: number, expectedVersion: number, changeNote: string) => payload<WorkflowTemplate>(await fetch(`/api/workflows/templates/${encodeURIComponent(templateId)}/versions/${sourceVersion}/restore`, json("POST", { expectedVersion, changeNote }))),
    createRun: async (input: { templateId: string; title: string; assignments: Record<string, string>; reviewers: Record<string, string>; roleAssignments?: Record<string, string> }) => payload<WorkflowRun>(await fetch("/api/workflows/runs", json("POST", input))),
    claimNode: async (runId: string, nodeId: string, expectedRevision: number) => payload<WorkflowRun>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/claim`, json("POST", { expectedRevision, leaseSeconds: 900 }))),
    releaseNode: async (runId: string, nodeId: string, expectedRevision: number) => payload<WorkflowRun>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/release`, json("POST", { expectedRevision }))),
    submitNode: async (runId: string, nodeId: string, expectedRevision: number, note = "") => payload<WorkflowRun>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/submit`, json("POST", { expectedRevision, note }))),
    reviewNode: async (runId: string, nodeId: string, expectedRevision: number, decision: "approve" | "request_changes", note = "") => payload<WorkflowRun>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/review`, json("POST", { expectedRevision, decision, note }))),
    saveNodeData: async (runId: string, nodeId: string, expectedRevision: number, slotKey: string, data: unknown) => payload<{ run: WorkflowRun }>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/data`, json("POST", { expectedRevision, slotKey, payload: data }))),
    saveArtifact: async (runId: string, nodeId: string, input: { expectedRevision: number; artifactKey: string; label: string; kind: string; uri?: string; content?: unknown; inputArtifactIds?: string[] }) => payload<{ run: WorkflowRun; artifact: WorkflowArtifact; staleNodeIds: string[] }>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/artifacts`, json("POST", input))),
    assignNode: async (runId: string, nodeId: string, input: { expectedRevision: number; accountablePrincipalId: string; reviewerPrincipalId?: string | null }) => payload<WorkflowRun>(await fetch(`/api/workflows/runs/${encodeURIComponent(runId)}/nodes/${encodeURIComponent(nodeId)}/assignment`, json("PUT", input))),
    createGrant: async (input: { delegatePrincipalId: string; scope: WorkflowScope; actions: string[]; allowRedelegate: boolean; maxRedelegationDepth: number; expiresAt?: string }) => payload<DelegationGrant>(await fetch("/api/workflows/grants", json("POST", input))),
    revokeGrant: async (grantId: string) => payload<{ grantId: string; revokedGrantIds: string[] }>(await fetch(`/api/workflows/grants/${encodeURIComponent(grantId)}`, { method: "DELETE", headers: headers() })),
    artifacts: async () => payload<{ artifacts: WorkflowArtifact[] }>(await fetch("/api/workflows/artifacts", { headers: headers() })),
    events: async () => payload<{ events: WorkflowEvent[] }>(await fetch("/api/workflows/events?limit=500", { headers: headers() })),
    runtimeExecutions: async (runId?: string) => readWorkflow<{ executions: Array<Omit<WorkflowRuntimeExecution, "jobs">> }>(`/api/workflows/runtime/executions${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`, headers()),
    runtimeExecution: async (executionId: string) => readWorkflow<WorkflowRuntimeExecution>(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}`, headers()),
    runtimeTriggers: async (runId?: string) => readWorkflow<{ triggers: WorkflowRuntimeTrigger[] }>(`/api/workflows/runtime/triggers${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`, headers()),
    createRuntimeTrigger: async (runId: string, input: { triggerType: "event" | "schedule"; eventType?: string; intervalSeconds?: number; cronExpression?: string; timezone?: string; enabled?: boolean; input?: Record<string, unknown> }) => payload<WorkflowRuntimeTrigger>(await fetch(`/api/workflows/runtime/runs/${encodeURIComponent(runId)}/triggers`, json("POST", input))),
    setRuntimeTriggerEnabled: async (triggerId: string, enabled: boolean) => payload<WorkflowRuntimeTrigger>(await fetch(`/api/workflows/runtime/triggers/${encodeURIComponent(triggerId)}/enabled`, json("POST", { enabled }))),
    startRuntime: async (runId: string, input: Record<string, unknown> = {}) => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/runs/${encodeURIComponent(runId)}/executions`, json("POST", { idempotencyKey: `manual-${Date.now()}-${crypto.randomUUID()}`, triggerType: "manual", input }))),
    tickRuntime: async (executionId: string) => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/tick`, json("POST", { maxJobs: 20 }))),
    pauseRuntime: async (executionId: string, reason = "") => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/pause`, json("POST", { reason }))),
    resumeRuntime: async (executionId: string, reason = "") => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/resume`, json("POST", { reason }))),
    cancelRuntime: async (executionId: string, reason = "") => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/cancel`, json("POST", { reason }))),
    retryRuntimeJob: async (executionId: string, jobId: string, acknowledgeUnknown = false) => payload<WorkflowRuntimeExecution>(await fetch(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/jobs/${encodeURIComponent(jobId)}/retry`, json("POST", { acknowledgeUnknown }))),
    verifyRuntimeJob: async (executionId: string, jobId: string, attempt: number, evidence: string) => submitVerifiedSuccess(`/api/workflows/runtime/executions/${encodeURIComponent(executionId)}/jobs/${encodeURIComponent(jobId)}/verified-success`, json("POST", { attempt, evidence, confirmSuccess: true }), { executionId, jobId, attempt, workspaceId: identity.workspaceId }),
  };
}
