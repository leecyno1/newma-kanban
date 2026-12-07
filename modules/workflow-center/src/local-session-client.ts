import { readBoardEvents } from "./board-events";
import { createSharedRead } from "./shared-read";
import type { DiffHunkContext } from "./diff-model";
import { taskPriorityWork } from "./task-priority";

export interface ReplyReceipt { id: string; sessionId: string; status: "running" | "delivered" | "completed" | "cancelled" | "unconfirmed" | "reviewed"; answer: string; answerTruncated?: boolean; error: string; canStop?: boolean; stopRequested?: boolean; note?: string; reviewNote?: string; reviewedAt?: string; source?: "local-unreserved"; mode?: "resume" | "steer" | "live-start"; requestedModel?: string; startedAt?: string; completedAt?: string | null; sourceMessageId?: string; sourceId?: string; turnId?: string }
export interface ModelChoices { supported: boolean; models: { id: string; label: string }[]; note: string }
export interface SourceLiveApproval { id: string; permission: string; patterns: string[]; details: string; detailsTruncated: boolean; detailsIncomplete: boolean; canApprove: boolean; reviewToken: string; command?: string; filepath?: string; diff?: string; deliveryStatus?: "unconfirmed" | "delivered" | "acknowledged" }
export interface SourceLiveQuestion { id: string; questions: { header: string; question: string; options: { label: string; description: string }[]; multiple: boolean; custom: boolean }[]; canAnswer: boolean; reviewToken: string; deliveryStatus?: "unconfirmed" | "delivered" | "acknowledged" }
export interface SourceLiveTool { id: string; name: string; status: "pending" | "running" | "completed" | "error" | "unknown"; path?: string; label?: string; historyDetail?: boolean; detailAvailable?: boolean }
export interface SourceLiveToolDetail { name: string; label?: string; status: string; command?: string; input?: string; inputTruncated?: boolean; note?: string; output?: string; error?: string; outputKind?: "diff"; outputPath?: string; outputStart?: number; startsMidLine?: boolean; endsMidLine?: boolean; hunkContext?: import("./diff-model").DiffHunkContext | null; commandTruncated?: boolean; outputTruncated?: boolean; errorTruncated?: boolean; outputWindow?: "head" | "tail" | "page"; previousCursor?: string | null }
export interface SourceLiveView { legacyReviewToken?: string; status: "idle" | "busy" | "retry" | "unverified"; permissionsAvailable?: boolean; messages: { id: string; role: "user" | "assistant"; text: string; truncated?: boolean; textDetailAvailable?: boolean; tools?: SourceLiveTool[]; toolsTruncated?: boolean }[]; messagesTruncated: boolean; historyCursor?: string | null; fileTargetId?: string | null; permissions: SourceLiveApproval[]; questions?: SourceLiveQuestion[]; pendingQuestions: number; pendingDelivery: boolean; unconfirmedApprovals: string[]; unconfirmedQuestions?: string[] }
export interface SourceLiveReceipt { storeScope?: string; status: "delivered" | "unconfirmed"; sessionId: string; messageId: string }
export interface SourceLiveApprovalReceipt { storeScope?: string; status: "delivered" | "unconfirmed"; sessionId: string; permissionId: string }
export interface SourceLiveQuestionReceipt { storeScope?: string; status: "delivered" | "unconfirmed"; sessionId: string; questionId: string }
export interface LocalSession {
  id: string; nativeId: string; tool: string; toolName: string; title: string; preview?: string; cwd: string; projectName: string;
  model: string; updatedAt: string | null; status: "attention" | "running" | "queued" | "idle" | "unknown";
  statusReason: string; active: boolean; ownerDetected: boolean; ownerUnverified?: boolean; pinned: boolean; url: string; resumeCommand: string;
  replySupported: boolean; replyReason: string; lastReply?: ReplyReceipt;
  replyMode?: "resume" | "steer" | "live-start"; liveTurnId?: string; liveCanInterrupt?: boolean;
  waitingFor?: ("approval" | "input")[];
  profileScoped?: boolean;
  handoffScope?: string;
  storeScope?: string;
  stateObservedAt?: number;
  lastActivityAt?: string;
  lastTurnId?: string;
  lastTurnStatus?: "inProgress" | "completed" | "failed" | "interrupted";
}
export interface LocalSnapshot {
  fetchedAt: string; sessions: LocalSession[]; processError: boolean; limitPerProvider: number | null;
  codexLive?: { connected: boolean; reason: string };
  providers: { id: string; name: string; installed: boolean; count: number; processCount: number; error: string }[];
}
export interface LocalMessage { id?: string; order?: [number, number]; role: string; text: string; truncated?: boolean; textDetailAvailable?: boolean; timestamp?: string; codexItem?: { turnId: string; itemId: string }; tools?: SourceLiveTool[]; toolsTruncated?: boolean }
export interface StatuslineHistory {
  title: string;
  toolName: string;
  messages: Pick<LocalMessage, "role" | "text" | "truncated">[];
  nextCursor: string | null;
  historyNote: string;
}
export interface SourceLiveTextPage { messageId: string; role: "user" | "assistant"; text: string; end: number; totalCharacters: number; nextCursor: string | null }
export interface CodexWatchQuestionPrompt { header: string; question: string; options: { label: string; description: string }[] }
export type CodexCommandStatus = "inProgress" | "completed" | "failed" | "declined";
export interface CodexWatchFile { path: string; kind: "add" | "update" | "delete"; movePath: string | null; diff: string; truncated: boolean }
export interface CodexRecoveryTarget { turnId: string; itemId: string; kind: "message" | "plan" | "tool" | "command" | "files" }
export type CodexWatchUsage = Partial<Record<"inputTokens" | "outputTokens" | "totalTokens" | "cachedInputTokens" | "cacheWriteInputTokens" | "reasoningOutputTokens" | "contextTokens" | "contextWindow", number>>;
export interface CodexToolSnapshot { toolKind: "mcp" | "dynamic" | "web"; name: string; arguments: string | null;
  output: string | null; error: string | null; status: "inProgress" | "completed" | "failed";
  durationMs: number | null; truncated: boolean; nonTextOmitted: boolean }
export type CodexWatchEvent =
  | { type: "ready"; sessionId: string }
  | { type: "usage-update"; turnId: string; usage: CodexWatchUsage }
  | { type: "plan-update"; turnId: string; explanation: string; steps: { text: string; status: "pending" | "in_progress" | "completed" }[]; truncated: boolean }
  | { type: "pong" }
  | ({ type: "tool-start" | "tool-complete"; turnId: string; itemId: string; recovered?: true } & CodexToolSnapshot)
  | { type: "tool-progress"; turnId: string; itemId: string; text: string; truncated: boolean }
  | { type: "output-recovered"; turnId: string; itemId: string; kind: "tool" | "command"; text: string; truncated: boolean }
  | { type: "item-start"; turnId: string; itemId: string; kind: "message" | "plan" }
  | { type: "delta" | "item-complete" | "item-recovered"; turnId: string; itemId: string; kind: "message" | "plan"; text: string }
  | { type: "command-start" | "command-complete"; turnId: string; itemId: string; recovered?: true; command: string; cwd: string; metadataTruncated: boolean; status: CodexCommandStatus; output: string | null; outputTruncated: boolean; exitCode: number | null; durationMs: number | null }
  | { type: "command-output"; turnId: string; itemId: string; text: string; truncated: boolean }
  | { type: "files-start" | "files-update" | "files-complete"; turnId: string; itemId: string; recovered?: true; status: CodexCommandStatus | null; files: CodexWatchFile[]; filesTruncated: boolean }
  | { type: "approval-request"; approvalKind?: "file"; files?: CodexWatchFile[]; requestKey: string; reviewToken: string; turnId: string; itemId: string; command: string; cwd: string; reason: string; canAccept: boolean; rejectDecision: "decline" | "cancel" | null; incomplete: boolean; delivery: "sent" | "unconfirmed" | null }
  | { type: "approval-receipt"; requestKey: string; status: "sent" | "unconfirmed" }
  | { type: "approval-resolved"; requestKey: string }
  | { type: "approval-error"; requestKey: string; message: string }
  | { type: "approval-revised"; requestKey: string; rejectedReviewToken: string; approval: Extract<CodexWatchEvent, { type: "approval-request" }> }
  | { type: "question-request"; requestKey: string; reviewToken: string; turnId: string; itemId: string; questions: CodexWatchQuestionPrompt[]; blocking: boolean; canAnswer: boolean; incomplete: boolean; delivery: "sent" | "unconfirmed" | null }
  | { type: "question-receipt"; requestKey: string; status: "sent" | "unconfirmed" }
  | { type: "question-resolved"; requestKey: string }
  | { type: "question-error"; requestKey: string; message: string }
  | { type: "turn-complete"; turnId: string; status: "completed" | "failed" | "interrupted" }
  | { type: "error"; message: string };
export interface LocalMessages { session: LocalSession; messages: LocalMessage[]; historyNote: string; sourceId?: string; nextCursor?: string | null; resetNote?: string; toolHistory?: boolean;
  historyGap?: { cursor: string; headCursor: string; olderCursor?: string | null; anchorIds: string[] } }
export type TaskLane = "todo" | "incomplete" | "running" | "review" | "done";
export type TaskDisposition = "active" | "archive" | "trash";
export type TaskAction = "archive" | "trash" | "restore" | Exclude<TaskLane, "running">;
export type RunStatus = "submitting" | "queued" | "running" | "completed" | "failed" | "cancelled" | "unconfirmed";
export interface TaskAttachment { id: string; taskId: string; name: string; size: number; kind: "image" | "text" | "pdf"; characters: number; truncated: boolean; source?: { targetId: string; path: string; modified: string } }
export interface TerminalAttachment extends TaskAttachment { path: string; targetId: string; terminalId: string }
export interface ProjectFilePreview { targetId: string; path: string; modified: string; size: number; text: string; previewTruncated: boolean; truncated: boolean; characters: number }
export interface ProjectDocument { targetId: string; path: string; modified: string; size: number; text: string; editable: boolean; newline: "lf" | "crlf" | "mixed"; bom: boolean; note: string }
export interface ProjectDirectoryPage { directory: string; entries: { name: string; path: string; kind: "directory" | "file" }[]; total: number; nextOffset: number | null }
export interface ProjectReference extends ProjectDocument { line: number; column: number; targetLabel: string; sourceEditable?: boolean; sourceLanguage?: boolean; sourceFileOperations?: boolean }
export interface ProjectTextMatch { path: string; line: number; column: number; matchText: string; preview: string; matchStart: number; matchEnd: number; source?: "draft" | "diagnostic" | "navigation" }
export interface ProjectTextResults { matches: ProjectTextMatch[]; stopped: "limit" | "timeout" | null }
export class LocalSessionError extends Error { constructor(message: string, public status: number) { super(message); } }
export interface ProjectChange { path: string; originalPath: string | null; status: string; staged: boolean; unstaged: boolean; untracked: boolean; conflict: boolean }
export type ProjectChangeStatus = "all" | "staged" | "unstaged" | "untracked" | "conflict";
export interface ProjectChangeList { targetId: string; files: ProjectChange[]; hasMore: boolean; total?: number; offset?: number; limit?: number; asOf: string; attribution: "workspace-not-run"; historySupported?: boolean; indexWritable?: boolean; commitsSupported?: boolean }
export interface ProjectChangeDiff { targetId: string; path: string; stage: "staged" | "unstaged"; diff: string; truncated: boolean; binary: boolean; conflict: boolean; asOf: string; attribution: "workspace-not-run"; indexAction?: "stage" | "unstage" | null; indexNote?: string }
export interface ProjectIndexReceipt { targetId: string; path: string; action: "stage" | "unstage"; status: "applied" }
export interface ProjectBranchList {
  targetId: string; branches: { ref: string; name: string; kind: "local" | "remote"; current: boolean }[]; asOf: string; note: string;
}
export interface ProjectHistoryList {
  targetId: string; branch: string | null; head: string | null; anchor: string | null; detached: boolean; shallow: boolean;
  commits: { id: string; author: string; date: string; subject: string }[]; offset: number; limit: number; hasMore: boolean; asOf: string;
}
export interface ProjectCommitFiles {
  targetId: string; commitId: string; parentId: string | null; files: { path: string; status: string }[];
  offset: number; limit: number; total: number; hasMore: boolean;
}
export interface ProjectCommitDiff { targetId: string; commitId: string; path: string; diff: string; binary: boolean; truncated: boolean }
export interface ProjectCommitPreview {
  targetId: string; branch: string; head: string | null; tree: string;
  files: { path: string; status: string }[]; diff: string; asOf: string;
}
export interface ProjectCommitReceipt { targetId: string; status: "committed"; commitId: string; branch: string }
export type CodeReviewTarget = { type: "uncommittedChanges" } | { type: "baseBranch"; branch: string } | { type: "commit"; sha: string } | { type: "custom"; instructions: string };
export interface RunRequest { requestId: string; revision: number; targetId: string; adapter: string; model: string; effort?: string; variant?: string; text?: string; mode?: "read" | "plan" | "edit"; operation?: "compact" | "review"; reviewTarget?: CodeReviewTarget; attachmentIds?: string[]; mcpServers?: string[]; skillIds?: string[]; commandId?: string; nativeAgentId?: string; requestPermissions?: boolean; webTools?: boolean; webSearch?: "disabled" | "cached" | "live" }
export interface NativeAgentOptions { supported: boolean; agents: { id: string; name: string; description: string; scope: string; enabled: boolean; reason?: string }[]; note: string }
export interface NativeCommandOptions { supported: boolean; commands: { id: string; name: string; description: string; argumentHint?: string; source: string; scope?: string; enabled: boolean; reason?: string }[]; note: string }
export interface NativeSkillOptions { supported: boolean; skills: { id: string; name: string; label: string; description: string; scope: string; enabled: boolean }[]; unavailable: number; note: string }
export interface McpOptions { supported: boolean; servers: { id: string; label: string; source: string; transport: string }[]; note: string }
export interface TerminalInfo { id: string; cwd: string; status: "running" | "exited"; exitCode: number | null; cols: number; rows: number; agent?: { tool: string; nativeId: string }; nativeSessionEvents?: boolean; nativeSession?: { nativeId: string; cwd: string; model?: string; observedAt: number }; nativeSessionInactiveAt?: number; screenMode?: "server"; screenError?: string; binaryInput?: boolean; connectionProbe?: boolean; persistent?: boolean; agentPid?: number; nativeScrollback?: boolean }
export interface AgentTerminalFollowResult { task: BoardTask; targetId: string; terminal: TerminalInfo }
export interface AgentTerminalState { supported: boolean; canStart: boolean; reason: string; revision?: number; targetId?: string; tool?: string; nativeId?: string; terminal: TerminalInfo | null; starting?: boolean; attachmentInput?: boolean; followSupported?: boolean; followWorkspaceAccess?: boolean;
  guidance?: { code: string; nextStep: string; workspace?: string };
  authorization?: { workspace: string; revision: number }; workspaceAccess?: { workspace: string; revision: number } }
export interface RunEvent { taskId: string; sequence: number; type: string; data: Record<string, unknown> }
export interface RunInputReceipt {
  requestId: string; expectedTurnId: string; text: string; status: "queued" | "delivered" | "rejected" | "cancelled" | "unconfirmed"; error: string; createdAt: string;
  attachmentIds?: string[];
}
export type ChildInputReceipt = Omit<RunInputReceipt, "status"> & { status: RunInputReceipt["status"] | "reviewed"; itemId: string; childId: string; reviewNote?: string; reviewedAt?: string; source?: "local-unreserved" };
export interface BoardRun {
  id: string; taskId: string; request: RunRequest; status: RunStatus; gatewayTaskId: string | null;
  answer?: string; error: string; title?: string; description?: string; startedAt: string; completedAt: string | null; nativeThreadId?: string; pendingApprovals?: number; unconfirmedDecisions?: number;
  inputs?: Record<string, RunInputReceipt>;
  fileRestore?: FileCheckpointReceipt;
  nativeRevert?: NativeRevertReceipt;
  nativeRevertState?: "undone" | "restored";
  nativeRecovery?: { threadId: string; turnId: string; sequence: number };
}
export interface RunHistoryPage {
  runs: BoardRun[]; nextCursor?: string | null; totalRuns?: number;
  continuations?: { adapter: string; targetId: string }[];
}
export interface TaskHistoryMatch {
  runId: string; anchor: string; label: string; startedAt: string;
  snippet: string; matchStart: number; matchEnd: number;
}
export interface TaskHistoryResult { matches: TaskHistoryMatch[]; hasMore: boolean; scannedRuns: number; totalRuns: number; unavailableRuns: number; limitedChildRuns?: number; nextCursor?: string | null }
export interface BoardHistoryMatch extends TaskHistoryMatch { task: Pick<BoardTask, "id" | "title" | "project" | "tool" | "disposition"> }
export interface BoardHistoryResult extends Omit<TaskHistoryResult, "matches"> { matches: BoardHistoryMatch[] }
export interface ConversationExportRun {
  id: string; startedAt: string; completedAt: string | null; status: RunStatus; adapter: string; model: string;
  blocks: { anchor: string; label: string; text: string }[]; attachmentIds: string[]; warnings: string[];
}
export interface ConversationExportPage { taskId: string; runs: ConversationExportRun[]; nextCursor: string | null; totalRuns: number }
export interface BackgroundTerminal {
  itemId: string; processId: string; command: string; cwd: string; cpuPercent?: number; rssKb?: number;
}
export interface BackgroundTerminalPage { data: BackgroundTerminal[]; nextCursor: string | null }
export interface BackgroundTerminalOutput { text: string | null; truncated: boolean }
export interface FileCheckpointPreview { files: string[]; insertions?: number; deletions?: number; targetLabel: string; restoreToken?: string; restoreNote?: string }
export interface FileCheckpointReceipt { requestId: string; previewToken: string; status: "submitting" | "restored" | "rejected" | "unconfirmed"; files?: string[]; error?: string }
export interface NativeRevertPreview { action: "undo" | "redo"; effect?: "history"; files: string[]; previewToken: string; targetLabel: string }
export interface NativeRevertReceipt { requestId: string; previewToken: string; action: "undo" | "redo"; effect?: "history"; status: "submitting" | "applied" | "rejected" | "unconfirmed"; files?: string[]; error?: string }
export interface AgentConnectionInfo { adapter: string; available: boolean; executable: string | null; version: string | null }
export interface ExecutionOptions {
  enabled: boolean; targetRefresh?: boolean; attachments?: boolean; projectFiles?: boolean; projectChanges?: boolean; projectHistory?: boolean; projectBranches?: boolean; projectCommits?: boolean; projectEditor?: boolean; projectLanguage?: boolean; projectTerminal?: boolean; projectTerminalTabs?: boolean; activeTerminals?: number; targets: { id: string; label: string; editable?: boolean }[];
adapters: { id: string; label: string; connectionInfo?: boolean; targetIds?: string[]; models: { id: string; label: string; resolvedModel?: string; reasoningEfforts?: { id: string; description?: string }[]; variants?: { id: string }[] }[]; modelsLoading?: boolean; modelsRefreshable?: boolean; modelsError?: string; conversation?: boolean; streaming?: boolean; attachments?: boolean; editing?: boolean; planning?: boolean; compaction?: boolean; review?: boolean; mcp?: boolean; skills?: boolean; commands?: boolean; nativeAgents?: boolean; checkpointBranching?: boolean; fileCheckpointPreview?: boolean; fileCheckpointRestore?: boolean; nativeRevert?: boolean; queuedInput?: boolean; queuedInputLimit?: number; cancelQueuedInput?: boolean; subtaskStop?: boolean; backgroundTaskRefresh?: boolean; subtaskResume?: boolean; backgroundTerminals?: boolean; backgroundTerminalsAfterTurn?: boolean; backgroundTerminalOutput?: boolean; modelSwitch?: boolean; sessionModeSwitch?: boolean; permissionRequests?: boolean; webTools?: boolean; webSearch?: boolean }[]; note: string;
}
export interface TaskPriority {
  important: boolean | null;
  urgent: boolean | null;
  complexity: "simple" | "complex" | null;
  reason?: string;
  reviewOn?: string;
}
export interface BoardTask {
  id: string; sessionId: string | null; title: string; description: string; project: string; tool: string; model: string;
  lane: TaskLane; disposition: TaskDisposition; previousDisposition: TaskDisposition; source: "session" | "manual";
  createdAt: string; updatedAt: string; revision: number; manualLane: boolean; running: boolean; session: LocalSession | null;
  priority?: TaskPriority | null;
  priorityRevision?: number;
  priorityReviewedWork?: string | null;
  firstStartedRunId?: string;
  observedRunReturn?: boolean;
  qoderRunObserved?: boolean;
  observedTurnId?: string | null;
  settledReplyId?: string;
  currentRun?: BoardRun;
  branchSource?: { taskId: string; sessionId: string | null; threadId: string; title: string; targetId: string; tool?: "codex" | "claude" | "opencode";
    checkpoint?: { runId: string; turnId: string; position: CheckpointPosition };
    historyCheckpoint?: { messageId: string; position: CheckpointPosition; anchor: string; boundary: string } };
  nativeSource?: { sessionId: string; threadId: string; targetId: string; tool: "codex" | "claude" | "qoder"; confirmedAt: string; historyBoundary: string };
}
export interface AdoptionOptions { supported: boolean; adopted: boolean; revision: number; reason?: string; targetId?: string; targetLabel?: string; targetRefresh?: boolean }
export interface BranchOptions { supported: boolean; reason?: string; revision: number; targetId?: string; targetLabel?: string; existingTaskId?: string; targetRefresh?: boolean }
export type CheckpointPosition = "before" | "after";
export interface BoardSnapshot extends LocalSnapshot { tasks: BoardTask[] }
type BoardWireSnapshot = Omit<BoardSnapshot, "tasks"> & {
  sessionEncoding?: "references-v1";
  tasks: (Omit<BoardTask, "session"> & { session: LocalSession | string | null })[];
};

function decodeBoardSnapshot(snapshot: BoardWireSnapshot): BoardSnapshot {
  // Older connectors ignore compact=true and continue returning full DTOs.
  if (!snapshot.sessionEncoding) return snapshot as BoardSnapshot;
  if (snapshot.sessionEncoding !== "references-v1") throw new Error("看板数据格式暂不支持，请刷新连接");
  const { sessionEncoding: _, ...data } = snapshot;
  const sessions = new Map(data.sessions.map(session => [session.id, session]));
  return { ...data, tasks: data.tasks.map(task => {
    if (typeof task.session !== "string") return task as BoardTask;
    const session = sessions.get(task.session);
    if (!session) throw new Error("会话资料不完整，请刷新核验");
    return { ...task, session };
  }) };
}
export interface TaskWrite { id: string; title: string; description: string; project: string; tool: string; model: string; revision?: number }
export interface TaskResult { changed: BoardTask[]; skipped: { id: string; reason: string }[] }

export function createLocalSessionClient() {
  let token = "";
  let draftScope: string | undefined;
  let sourceLiveEnabled = false;
  let codexWatchEnabled = false;
  async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
    const response = await fetch(path, { ...options, cache: "no-store", credentials: "same-origin",
      headers: { "Content-Type": "application/json", "X-Local-Session-Token": token, ...options.headers } });
    const data = await response.json();
    if (!response.ok) throw new LocalSessionError(typeof data.detail === "string" ? data.detail : "本机会话连接失败", response.status);
    return data as T;
  }
  const optionsRead = createSharedRead(signal => request<ExecutionOptions>("/api/local-sessions/execution-options", { signal }));
  async function refreshOptions<T>(path: string, init: RequestInit) {
    optionsRead.invalidate();
    try { return await request<T>(path, init); }
    finally { optionsRead.invalidate(); }
  }
  async function watchDocument(id: string, parameters: { targetId?: string; expectedTargetId?: string; path: string; modified: string },
    changed: () => void, signal: AbortSignal, source = false) {
    const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/${source ? "source-project-document" : "project-document"}/events?${new URLSearchParams(parameters as Record<string, string>)}`,
      { signal, cache: "no-store", credentials: "same-origin", headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
    await readBoardEvents(response, event => {
      if (event === "unavailable") throw new Error("文件监测已停止");
      if (event === "changed") changed();
    }, signal);
  }
  return {
    draftScope: () => draftScope,
    sourceLiveConfigured: () => sourceLiveEnabled,
    codexWatchConfigured: () => codexWatchEnabled,
    async connect(signal?: AbortSignal) {
      if (!["127.0.0.1", "localhost", "[::1]"].includes(window.location.hostname)) throw new Error("本机会话只允许在本地入口连接");
      optionsRead.cancel();
      sourceLiveEnabled = false;
      codexWatchEnabled = false;
      const connection = await request<{ token: string; draftScope?: string; sourceLiveEnabled?: boolean; codexWatchEnabled?: boolean }>("/api/local-session-connection", { signal });
      signal?.throwIfAborted();
      token = connection.token;
      draftScope = connection.draftScope;
      sourceLiveEnabled = connection.sourceLiveEnabled === true;
      codexWatchEnabled = connection.codexWatchEnabled === true;
    },
    snapshot: () => request<LocalSnapshot>("/api/local-sessions"),
    statuslineHistory(tool: "codex" | "claude", session: string, scope: string, signal: AbortSignal, before?: string) {
      const query = new URLSearchParams({ scope });
      if (before) query.set("before", before);
      return request<StatuslineHistory>(`/api/local-sessions/statusline/${tool}/${encodeURIComponent(session)}?${query}`, { signal });
    },
    board: async (signal?: AbortSignal) => decodeBoardSnapshot(await request<BoardWireSnapshot>("/api/local-sessions/board?compact=true", { signal })),
    async watchBoard(receive: (snapshot: BoardSnapshot) => void, signal: AbortSignal, onActivity?: () => void) {
      const response = await fetch("/api/local-sessions/board/events?compact=true", { signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("状态更新暂不可用");
        if (event === "board") receive(decodeBoardSnapshot(JSON.parse(data) as BoardWireSnapshot));
      }, signal, onActivity);
    },
    async watchTask(id: string, receive: (task: BoardTask) => void, signal: AbortSignal, onActivity?: () => void) {
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/events`, { signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("状态更新暂不可用");
        if (event === "board") {
          const payload: unknown = JSON.parse(data);
          const task = payload && typeof payload === "object" && "task" in payload ? payload.task : null;
          if (!task || typeof task !== "object" || !("id" in task) || task.id !== id) throw new Error("返回的任务与所选卡片不一致");
          receive(task as BoardTask);
        }
      }, signal, onActivity);
    },
    async watchSourceLive(id: string, receive: () => void, signal: AbortSignal, onActivity?: () => void) {
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/events`, { signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("原端状态更新暂不可用");
        if (event === "change") {
          const payload: unknown = JSON.parse(data);
          if (!payload || typeof payload !== "object" || !("taskId" in payload) || payload.taskId !== id) throw new Error("原端事件与所选卡片不一致");
          receive();
        }
      }, signal, onActivity);
    },
    task: (id: string, signal?: AbortSignal) => request<BoardTask>("/api/local-sessions/tasks/" + encodeURIComponent(id), { signal }),
    interruptCodexLive: (id: string, revision: number, expectedTurnId: string, signal?: AbortSignal) => request<{ taskId: string; sessionId: string; turnId: string; status: "requested" }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/codex-live/interrupt`,
      { method: "POST", body: JSON.stringify({ revision, expectedTurnId, confirm: true }), signal }),
    sourceLiveView: (id: string, signal?: AbortSignal) => request<SourceLiveView>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live`, { signal }),
    sourceLiveHistory: (id: string, cursor: string, signal?: AbortSignal) => request<{ messages: SourceLiveView["messages"]; nextCursor: string | null }>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/history?cursor=${encodeURIComponent(cursor)}`, { signal }),
    sourceLiveMessageText: (id: string, messageId: string, signal?: AbortSignal, cursor?: string) => request<SourceLiveTextPage>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/message-text?${new URLSearchParams({ messageId, ...(cursor ? { cursor } : {}) })}`, { signal }),
    sourceLiveToolDetail: (id: string, messageId: string, partId: string, signal?: AbortSignal, window: "head" | "tail" = "tail", cursor?: string) => request<SourceLiveToolDetail>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/tool-detail?${new URLSearchParams({ messageId, partId, window, ...(cursor ? { cursor } : {}) })}`, { signal }),
    historyToolDetail: (id: string, messageId: string, partId: string, signal?: AbortSignal, window: "head" | "tail" = "tail", cursor?: string) => request<SourceLiveToolDetail>(`/api/local-sessions/${encodeURIComponent(id)}/tool-detail?${new URLSearchParams({ messageId, partId, window, ...(cursor ? { cursor } : {}) })}`, { signal }),
    sourceHistoryToolDetail: (id: string, messageId: string, partId: string, signal?: AbortSignal, window: "head" | "tail" = "tail", cursor?: string) => request<SourceLiveToolDetail>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-history/tool-detail?${new URLSearchParams({ messageId, partId, window, ...(cursor ? { cursor } : {}) })}`, { signal }),
    sourceLiveModels: (id: string, signal?: AbortSignal) => request<ModelChoices>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/models`, { signal }),
    sourceLiveSend: (id: string, revision: number, requestId: string, text: string, model: string) => request<SourceLiveReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/messages`,
      { method: "POST", body: JSON.stringify({ revision, requestId, text, model, confirm: true }) }),
    sourceLiveReconcile: (id: string, requestId: string, signal?: AbortSignal) => request<SourceLiveReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/messages/${encodeURIComponent(requestId)}`, { signal }),
    sourceLivePermission: (id: string, revision: number, permissionId: string, requestId: string, decision: "once" | "reject", reviewToken: string) => request<SourceLiveApprovalReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/permissions/${encodeURIComponent(permissionId)}`,
      { method: "POST", body: JSON.stringify({ revision, requestId, decision, reviewToken, confirm: true }) }),
    sourceLiveQuestion: (id: string, revision: number, questionId: string, requestId: string, answers: string[][], reject: boolean, reviewToken: string) => request<SourceLiveQuestionReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/questions/${encodeURIComponent(questionId)}`,
      { method: "POST", body: JSON.stringify({ revision, requestId, answers, reject, reviewToken, confirm: true }) }),
    sourceLiveAcknowledge: (id: string, revision: number, operation: "permission" | "question" | "legacy", targetId: string, signal?: AbortSignal) => request<{ status: "acknowledged"; sessionId: string; storeScope?: string; operation: string; targetId: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-live/unknown/${operation}/${encodeURIComponent(targetId)}/acknowledge`,
      { method: "POST", body: JSON.stringify({ revision, confirm: true }), signal }),
    branchOptions: (id: string, signal?: AbortSignal) => request<BranchOptions>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/branch-options`, { signal }),
    createBranch: (id: string, revision: number) => request<BoardTask>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/branches`,
      { method: "POST", body: JSON.stringify({ revision, confirm: true }) }),
    checkpointOptions: (id: string, runId: string, position: CheckpointPosition, signal?: AbortSignal) => request<BranchOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/branch-options?position=${position}`, { signal }),
    fileCheckpointReceipt: (id: string, runId: string, signal?: AbortSignal) => request<FileCheckpointReceipt | null>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/file-checkpoint-restore`, { signal }),
    nativeRevertPreview: (id: string, runId: string, signal?: AbortSignal) => request<NativeRevertPreview>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/native-revert-preview`, { signal }),
    nativeRevertReceipt: (id: string, runId: string, requestId: string, signal?: AbortSignal) => request<NativeRevertReceipt | null>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/native-revert?request_id=${encodeURIComponent(requestId)}`, { signal }),
    applyNativeRevert: (id: string, runId: string, revision: number, receipt: Pick<NativeRevertReceipt, "requestId" | "previewToken" | "action">, signal?: AbortSignal) => request<NativeRevertReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/native-revert`,
      { method: "POST", body: JSON.stringify({ ...receipt, revision, confirm: true }), signal }),
    restoreFileCheckpoint: (id: string, runId: string, revision: number, requestId: string, previewToken: string, signal?: AbortSignal) => request<FileCheckpointReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/file-checkpoint-restore`,
      { method: "POST", body: JSON.stringify({ revision, requestId, previewToken, confirm: true }), signal }),
    fileCheckpointPreview: (id: string, runId: string, signal?: AbortSignal) => request<FileCheckpointPreview>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/file-checkpoint-preview`, { signal }),
    createCheckpointBranch: (id: string, runId: string, position: CheckpointPosition, revision: number) => request<BoardTask>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/branches`,
      { method: "POST", body: JSON.stringify({ position, revision, confirm: true }) }),
    sourceBranchOptions: (id: string, messageId: string, position: CheckpointPosition, signal?: AbortSignal) => request<BranchOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-branch-options?messageId=${encodeURIComponent(messageId)}&position=${position}`, { signal }),
    createSourceBranch: (id: string, messageId: string, position: CheckpointPosition, revision: number) => request<BoardTask>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-branches`,
      { method: "POST", body: JSON.stringify({ messageId, position, revision, confirm: true }) }),
    adoptionOptions: (id: string, signal?: AbortSignal) => request<AdoptionOptions>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/adoption-options`, { signal }),
    adoptSession: (id: string, revision: number) => request<BoardTask>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/adoption`,
      { method: "POST", body: JSON.stringify({ revision, confirm: true }) }),
    sourceHistory: (id: string, signal?: AbortSignal, before?: string) => request<LocalMessages>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-history${before ? `?before=${encodeURIComponent(before)}` : ""}`, { signal }),
    executionOptions: optionsRead.read,
    executionConnectionInfo: (adapter: string, signal?: AbortSignal) => request<AgentConnectionInfo>(
      `/api/local-sessions/execution-options/adapters/${encodeURIComponent(adapter)}/connection`, { signal }),
    refreshBackgroundTasks: (id: string, runId: string, signal?: AbortSignal) => request<{ status: string; taskCount: number }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/background-tasks/refresh`, { method: "POST", signal }),
    backgroundTerminals: (id: string, runId: string, cursor?: string, signal?: AbortSignal) => request<BackgroundTerminalPage>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/background-terminals${cursor ? "?" + new URLSearchParams({ cursor }) : ""}`, { signal }),
    backgroundTerminalOutput: (id: string, runId: string, itemId: string, processId: string, cursor?: string, signal?: AbortSignal) => request<BackgroundTerminalOutput>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/background-terminals/output?${new URLSearchParams({ itemId, processId, ...(cursor ? { cursor } : {}) })}`, { signal }),
    stopBackgroundTerminal: (id: string, runId: string, itemId: string, processId: string, cursor?: string) => request<{ terminated: boolean }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/background-terminals/terminate`,
      { method: "POST", body: JSON.stringify({ itemId, processId, cursor, confirm: true }) }),
    refreshExecutionTargets: (signal?: AbortSignal) => refreshOptions<{ added: number }>("/api/local-sessions/execution-targets/refresh", { method: "POST", signal, body: JSON.stringify({ confirm: true }) }),
    readCodexChildText: (id: string, runId: string, itemId: string, childId: string, messageId: string, textCursor: string, signal?: AbortSignal) => request<SourceLiveTextPage>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}?${new URLSearchParams({ itemId, messageId, textCursor })}`, { signal }),
    readCodexChild: (id: string, runId: string, itemId: string, childId: string, signal?: AbortSignal, cursor?: string) => request<{ messages: { id?: string; textCursor?: string; role: "user" | "assistant"; text: string; truncated: boolean }[]; hasMore: boolean; nextCursor?: string; activeTurnId?: string; state?: "running" | "attention" | "idle" | "failed" | "interrupted" | "unknown" }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}?${new URLSearchParams({ itemId, ...(cursor ? { cursor } : {}) })}`, { signal }),
    childInputs: (id: string, runId: string, itemId: string, childId: string, signal?: AbortSignal) => request<{ receipts: ChildInputReceipt[]; blockedByUnconfirmed: boolean }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}/inputs?${new URLSearchParams({ itemId })}`, { signal }),
    appendChildInput: (id: string, runId: string, itemId: string, childId: string, input: { requestId: string; expectedTurnId: string; text: string }) => request<ChildInputReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}/inputs`,
      { method: "POST", body: JSON.stringify({ ...input, itemId, confirm: true }) }),
    reviewChildInput: (id: string, runId: string, itemId: string, childId: string, requestId: string, note: string) => request<ChildInputReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}/inputs/${encodeURIComponent(requestId)}/review`,
      { method: "POST", body: JSON.stringify({ itemId, note, confirm: true }) }),
    reviewMissingChildInput: (id: string, runId: string, itemId: string, childId: string, input: { requestId: string; expectedTurnId: string; text: string }, note: string) => request<ChildInputReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/children/${encodeURIComponent(childId)}/inputs/missing-review`,
      { method: "POST", body: JSON.stringify({ ...input, itemId, note, confirm: true }) }),
    refreshExecutionModels: (adapter: string, signal?: AbortSignal) => refreshOptions<{ adapter: string; modelsLoading: boolean }>(
      `/api/local-sessions/execution-options/models/${encodeURIComponent(adapter)}/refresh`, { method: "POST", signal }),
    prewarm: (id: string, targetId: string, adapter: string, signal?: AbortSignal) => request<{ accepted: boolean }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/prewarm?${new URLSearchParams({ targetId, adapter })}`, { method: "POST", signal }),
    languageSocket(id: string, targetId: string, source = false) {
      const url = new URL(`/api/local-sessions/tasks/${encodeURIComponent(id)}/${source ? "source-project-language" : "project-language"}`, window.location.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.searchParams.set("targetId", targetId);
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", token })), { once: true });
      return socket;
    },
    codexWatchSocket(id: string, sessionId: string, recover?: CodexRecoveryTarget[]) {
      const url = new URL(`/api/local-sessions/tasks/${encodeURIComponent(id)}/codex-live/stream`, window.location.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => socket.send(JSON.stringify({ token, sessionId, confirm: true, ...(recover?.length ? { recover } : {}) })), { once: true });
      return socket;
    },
    agentTerminal: (id: string, signal?: AbortSignal) => request<AgentTerminalState>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-terminal`, { signal }),
    setAgentTerminalWorkspaceAccess: (id: string, revision: number, workspace: string, allow: boolean) => request<AgentTerminalState>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-terminal/workspace-access`, { method: "POST", body: JSON.stringify({ revision, workspace, allow, confirm: true }) }),
    startAgentTerminal: (id: string, revision: number, requestId: string) => request<TerminalInfo>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-terminal`, { method: "POST", body: JSON.stringify({ revision, requestId, confirm: true }) }),
    followAgentTerminal: (id: string, revision: number, terminalId: string, observation: NonNullable<TerminalInfo["nativeSession"]>, requestId: string, authorizeTarget = false, signal?: AbortSignal) => request<AgentTerminalFollowResult>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-terminal/follow`, { method: "POST", signal, body: JSON.stringify({ revision, terminalId, observation, requestId, authorizeTarget, confirm: true }) }),
    agentTerminalFollowReceipt: (id: string, terminalId: string, requestId: string, signal?: AbortSignal) => request<AgentTerminalFollowResult | null>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-terminal/follow?${new URLSearchParams({ terminalId, requestId })}`, { signal }),
    terminals: (id: string, targetId: string, signal?: AbortSignal) => request<{ terminals: TerminalInfo[] }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/terminals?${new URLSearchParams({ targetId })}`, { signal }),
    startTerminal: (id: string, targetId: string, requestId: string, newSession = false) => request<TerminalInfo>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/terminals`, { method: "POST", body: JSON.stringify({ targetId, requestId, confirm: true, ...(newSession ? { newSession: true } : {}) }) }),
    closeTerminal: (id: string, targetId: string, terminalId: string) => request<TerminalInfo>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/terminals/${encodeURIComponent(terminalId)}/close`, { method: "POST", body: JSON.stringify({ targetId, confirm: true }) }),
    terminalSocket(id: string, targetId: string, terminalId: string, after: number) {
      const url = new URL(`/api/local-sessions/tasks/${encodeURIComponent(id)}/terminals/${encodeURIComponent(terminalId)}/stream`, window.location.origin);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.searchParams.set("targetId", targetId);
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "auth", token, after })), { once: true });
      return socket;
    },
    mcpOptions: (id: string, targetId: string, adapter: string, signal?: AbortSignal) => request<McpOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/mcp-options?${new URLSearchParams({ targetId, adapter })}`, { signal }),
    agentOptions: (id: string, targetId: string, adapter: string, signal?: AbortSignal) => request<NativeAgentOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/agent-options?${new URLSearchParams({ targetId, adapter })}`, { signal }),
    commandOptions: (id: string, targetId: string, adapter: string, signal?: AbortSignal) => request<NativeCommandOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/command-options?${new URLSearchParams({ targetId, adapter })}`, { signal }),
    skillOptions: (id: string, targetId: string, adapter: string, signal?: AbortSignal) => request<NativeSkillOptions>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/skill-options?${new URLSearchParams({ targetId, adapter })}`, { signal }),
    taskRuns: (id: string, signal?: AbortSignal, before?: string) => request<RunHistoryPage>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/runs${before ? `?before=${encodeURIComponent(before)}` : ""}`, { signal }),
    taskRun: (id: string, runId: string, signal?: AbortSignal) => request<BoardRun>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}`, { signal }),
    readbackRun: (id: string, runId: string, signal?: AbortSignal) => request<{ status: "unconfirmed"; candidate: string | null; canReconcile?: boolean }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/readback`, { signal }),
    reconcileRun: (id: string, runId: string, signal?: AbortSignal) => request<BoardRun>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/reconcile`,
      { method: "POST", body: JSON.stringify({ confirm: true }), signal }),
    searchTaskHistory: (id: string, q: string, signal?: AbortSignal, before?: string) => request<TaskHistoryResult>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/history?${new URLSearchParams({ q, paged: "true", ...(before ? { before } : {}) })}`, { signal }),
    searchBoardHistory: (q: string, includeOrganized: boolean, signal?: AbortSignal, before?: string) => request<BoardHistoryResult>(
      `/api/local-sessions/history?${new URLSearchParams({ q, includeOrganized: String(includeOrganized), ...(before ? { before } : {}) })}`, { signal }),
    exportTaskHistory: (id: string, signal?: AbortSignal, before?: string) => request<ConversationExportPage>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/conversation-export${before ? `?before=${encodeURIComponent(before)}` : ""}`, { signal }),
    uploadAttachment: (id: string, file: File, signal?: AbortSignal) => request<TaskAttachment>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/attachments?name=${encodeURIComponent(file.name)}`,
      { method: "POST", body: file, signal, headers: { "Content-Type": "application/octet-stream" } }),
    uploadTerminalAttachment: (id: string, targetId: string, terminalId: string, file: File, signal?: AbortSignal) => request<TerminalAttachment>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/terminals/${encodeURIComponent(terminalId)}/attachments?${new URLSearchParams({ targetId, name: file.name })}`,
      { method: "POST", body: file, signal, headers: { "Content-Type": "application/octet-stream" } }),
    projectFiles: (id: string, targetId: string, q: string, signal?: AbortSignal) => request<{ files: string[]; hasMore: boolean; matchMode?: "fuzzy" }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-files?${new URLSearchParams({ targetId, q })}`, { signal }),
    projectDirectory: (id: string, targetId: string, directory: string, offset: number, signal?: AbortSignal) => request<ProjectDirectoryPage>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-files?${new URLSearchParams({ targetId, directory, offset: String(offset) })}`, { signal }),
    sourceProjectFiles: (id: string, q: string, signal?: AbortSignal, expectedTargetId?: string) => request<{ files: string[]; hasMore: boolean; matchMode?: "fuzzy"; targetId: string; targetLabel: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-files?${new URLSearchParams({ q, ...(expectedTargetId ? { expectedTargetId } : {}) })}`, { signal }),
    sourceProjectDirectory: (id: string, expectedTargetId: string, directory: string, offset: number, signal?: AbortSignal) => request<ProjectDirectoryPage>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-files?${new URLSearchParams({ expectedTargetId, directory, offset: String(offset) })}`, { signal }),
    searchProjectContent: (id: string, targetId: string, q: string, caseSensitive: boolean, signal?: AbortSignal) => request<ProjectTextResults>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-search?${new URLSearchParams({ targetId, q, caseSensitive: String(caseSensitive) })}`, { signal }),
    searchSourceProjectContent: (id: string, q: string, caseSensitive: boolean, signal?: AbortSignal, expectedTargetId?: string) => request<ProjectTextResults & { targetId: string; targetLabel: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-search?${new URLSearchParams({ q, caseSensitive: String(caseSensitive), ...(expectedTargetId ? { expectedTargetId } : {}) })}`, { signal }),
    watchProjectDocument: (id: string, targetId: string, path: string, modified: string, changed: () => void, signal: AbortSignal) =>
      watchDocument(id, { targetId, path, modified }, changed, signal),
    watchSourceProjectDocument: (id: string, expectedTargetId: string, path: string, modified: string, changed: () => void, signal: AbortSignal) =>
      watchDocument(id, { expectedTargetId, path, modified }, changed, signal, true),
    sourceProjectDocument: (id: string, expectedTargetId: string, path: string, signal?: AbortSignal) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-document?${new URLSearchParams({ expectedTargetId, path })}`, { signal }),
    saveSourceProjectDocument: (id: string, document: ProjectDocument, text: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-document`, { method: "PUT",
        body: JSON.stringify({ targetId: document.targetId, path: document.path, modified: document.modified, text, confirm: true }) }),
    createSourceProjectDocument: (id: string, targetId: string, path: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-document`, { method: "POST", body: JSON.stringify({ targetId, path, confirm: true }) }),
    renameSourceProjectDocument: (id: string, document: ProjectDocument, destination: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-document/rename`, { method: "POST",
        body: JSON.stringify({ targetId: document.targetId, path: document.path, modified: document.modified, destination, confirm: true }) }),
    sourceProjectChanges: (id: string, signal?: AbortSignal, filter?: { q: string; status: ProjectChangeStatus; offset: number }) => request<ProjectChangeList & { targetLabel: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-changes?${new URLSearchParams(filter ? { q: filter.q, status: filter.status, offset: String(filter.offset) } : {})}`, { signal }),
    sourceProjectChange: (id: string, expectedTargetId: string, path: string, stage: "staged" | "unstaged", signal?: AbortSignal) => request<ProjectChangeDiff>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-change?${new URLSearchParams({ expectedTargetId, path, stage })}`, { signal }),
    changeSourceProjectIndex: (id: string, targetId: string, path: string, action: "stage" | "unstage", expectedDiff: string) => request<ProjectIndexReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-index`,
      { method: "POST", body: JSON.stringify({ targetId, path, action, expectedDiff, confirm: true }) }),
    sourceProjectCommitPreview: (id: string, expectedTargetId: string, signal?: AbortSignal) => request<ProjectCommitPreview>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-commit-preview?${new URLSearchParams({ expectedTargetId })}`, { signal }),
    commitSourceProject: (id: string, targetId: string, preview: Pick<ProjectCommitPreview, "head" | "tree" | "branch">, message: string) => request<ProjectCommitReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-commits`,
      { method: "POST", body: JSON.stringify({ targetId, expectedHead: preview.head, expectedTree: preview.tree, expectedBranch: preview.branch, message, confirm: true }) }),
    sourceProjectHistory: (id: string, expectedTargetId: string, anchor: string, offset: number, signal?: AbortSignal) => request<ProjectHistoryList>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-history?${new URLSearchParams({ expectedTargetId, anchor, offset: String(offset) })}`, { signal }),
    sourceProjectCommit: (id: string, expectedTargetId: string, commitId: string, offset: number, signal?: AbortSignal) => request<ProjectCommitFiles>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-commits/${encodeURIComponent(commitId)}?${new URLSearchParams({ expectedTargetId, offset: String(offset) })}`, { signal }),
    sourceProjectCommitDiff: (id: string, expectedTargetId: string, commitId: string, path: string, signal?: AbortSignal) => request<ProjectCommitDiff>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/source-project-commits/${encodeURIComponent(commitId)}/diff?${new URLSearchParams({ expectedTargetId, path })}`, { signal }),
    projectChanges: (id: string, targetId: string, signal?: AbortSignal, filter?: { q: string; status: ProjectChangeStatus; offset: number }) => request<ProjectChangeList>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-changes?${new URLSearchParams({ targetId, ...(filter ? { q: filter.q, status: filter.status, offset: String(filter.offset) } : {}) })}`, { signal }),
    projectChange: (id: string, targetId: string, path: string, stage: "staged" | "unstaged", signal?: AbortSignal) => request<ProjectChangeDiff>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-change?${new URLSearchParams({ targetId, path, stage })}`, { signal }),
    projectBranches: (id: string, targetId: string, signal?: AbortSignal) => request<ProjectBranchList>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-branches?${new URLSearchParams({ targetId })}`, { signal }),
    projectHistory: (id: string, targetId: string, anchor: string, offset: number, signal?: AbortSignal) => request<ProjectHistoryList>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-history?${new URLSearchParams({ targetId, anchor, offset: String(offset) })}`, { signal }),
    projectCommit: (id: string, targetId: string, commitId: string, offset: number, signal?: AbortSignal) => request<ProjectCommitFiles>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-commits/${encodeURIComponent(commitId)}?${new URLSearchParams({ targetId, offset: String(offset) })}`, { signal }),
    projectCommitDiff: (id: string, targetId: string, commitId: string, path: string, signal?: AbortSignal) => request<ProjectCommitDiff>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-commits/${encodeURIComponent(commitId)}/diff?${new URLSearchParams({ targetId, path })}`, { signal }),
    projectCommitPreview: (id: string, targetId: string, signal?: AbortSignal) => request<ProjectCommitPreview>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-commit-preview?${new URLSearchParams({ targetId })}`, { signal }),
    commitProject: (id: string, targetId: string, preview: Pick<ProjectCommitPreview, "head" | "tree" | "branch">, message: string) => request<ProjectCommitReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-commits`,
      { method: "POST", body: JSON.stringify({ targetId, expectedHead: preview.head, expectedTree: preview.tree, expectedBranch: preview.branch, message, confirm: true }) }),
    changeProjectIndex: (id: string, targetId: string, path: string, action: "stage" | "unstage", expectedDiff: string) => request<ProjectIndexReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-index`,
      { method: "POST", body: JSON.stringify({ targetId, path, action, expectedDiff, confirm: true }) }),
    previewProjectFile: (id: string, targetId: string, path: string, signal?: AbortSignal) => request<ProjectFilePreview>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-file?${new URLSearchParams({ targetId, path })}`, { signal }),
    projectDocument: (id: string, targetId: string, path: string, signal?: AbortSignal) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-document?${new URLSearchParams({ targetId, path })}`, { signal }),
    projectReference: (id: string, reference: string, runId?: string, signal?: AbortSignal, expectedTargetId?: string) => request<ProjectReference>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-reference?${new URLSearchParams({ reference, ...(runId ? { runId } : {}), ...(expectedTargetId ? { expectedTargetId } : {}) })}`, { signal }),
    async projectImageReference(id: string, reference: string, runId?: string, signal?: AbortSignal, expectedTargetId?: string) {
      const query = new URLSearchParams({ reference, ...(runId ? { runId } : {}), ...(expectedTargetId ? { expectedTargetId } : {}) });
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/project-image?${query}`,
        { signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": token } });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new LocalSessionError(typeof data.detail === "string" ? data.detail : "图片暂不可读", response.status);
      }
      if (!/^image\/(?:png|jpeg|gif|webp)$/.test(response.headers.get("Content-Type") || "")) throw new Error("不支持的图片格式");
      const blob = await response.blob();
      if (!blob.size || blob.size > 10 * 1024 * 1024) throw new Error("图片为空或超过10MB");
      return blob;
    },
    async projectArtifactReference(id: string, reference: string, runId?: string, signal?: AbortSignal, expectedTargetId?: string) {
      const query = new URLSearchParams({ reference, ...(runId ? { runId } : {}), ...(expectedTargetId ? { expectedTargetId } : {}) });
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/project-artifact?${query}`,
        { signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": token } });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new LocalSessionError(response.status === 404 ? "当前服务不支持成果查看，请更新服务后重试" : typeof data.detail === "string" ? data.detail : "成果文件暂不可读", response.status);
      }
      const type = response.headers.get("Content-Type") || "";
      if (!new Set(["application/pdf", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"]).has(type)) throw new Error("不支持的成果文件格式");
      const blob = await response.blob();
      if (!blob.size || blob.size > 50 * 1024 * 1024) throw new Error("成果文件为空或超过50MB");
      return blob;
    },
    saveProjectDocument: (id: string, document: ProjectDocument, text: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-document`, { method: "PUT",
        body: JSON.stringify({ targetId: document.targetId, path: document.path, modified: document.modified, text, confirm: true }) }),
    createProjectDocument: (id: string, targetId: string, path: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-document`, { method: "POST", body: JSON.stringify({ targetId, path, confirm: true }) }),
    renameProjectDocument: (id: string, document: ProjectDocument, destination: string) => request<ProjectDocument>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/project-document/rename`, { method: "POST",
        body: JSON.stringify({ targetId: document.targetId, path: document.path, modified: document.modified, destination, confirm: true }) }),
    snapshotProjectFile: (id: string, preview: ProjectFilePreview, signal?: AbortSignal) => request<TaskAttachment>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/project-file-snapshots`,
      { method: "POST", signal, body: JSON.stringify({ targetId: preview.targetId, path: preview.path, modified: preview.modified }) }),
    attachmentMetadata: (id: string, attachmentId: string, signal?: AbortSignal) => request<TaskAttachment>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}/metadata`, { signal }),
    async downloadAttachment(id: string, attachmentId: string, signal?: AbortSignal) {
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`,
        { signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": token } });
      if (!response.ok) throw new Error("附件暂不可读，请重新连接后重试");
      return response.blob();
    },
    startRun: (id: string, run: RunRequest) => request<BoardRun>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/runs`,
      { method: "POST", body: JSON.stringify({ ...run, confirm: true }) }),
    cancelRun: (id: string, runId: string, signal?: AbortSignal) => request<BoardRun>(`/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/cancel`,
      { method: "POST", body: JSON.stringify({ confirm: true }), signal }),
    stopRunSubtask: (id: string, runId: string, subtaskId: string, identity?: { itemId: string; subtaskRunId?: string }) => request<{ subtaskId: string; status: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/subtasks/${encodeURIComponent(subtaskId)}/stop`,
      { method: "POST", body: JSON.stringify({ confirm: true, ...identity }) }),
    approvalDiff: (id: string, runId: string, approvalId: string, offset: number, signal?: AbortSignal) => request<{ text: string; offset: number; nextOffset: number | null; total: number; startsMidLine?: boolean; endsMidLine?: boolean; hunkContext?: DiffHunkContext | null }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}/diff?offset=${offset}`, { signal }),
    searchApprovalDiff: (id: string, runId: string, approvalId: string, query: string, start: number, signal?: AbortSignal) =>
      request<{ matchOffset: number | null; pageOffset: number | null; before?: string; match?: string; after?: string }>(
        `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}/diff/search`,
        { method: "POST", body: JSON.stringify({ query, start }), signal }),
    respondApproval: (id: string, runId: string, approvalId: string, decision: "accept" | "decline" | "allow-turn-network" | "allow-turn-permissions" | "accept-session" | "cancel", retry = false) => request<{ status: string; decision: string; reason?: string; approvalId?: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: "POST", body: JSON.stringify({ confirm: true, decision, ...(retry ? { retry: true } : {}) }) }),
    appendRunInput: (id: string, runId: string, input: { requestId: string; expectedTurnId: string; text: string; attachmentIds?: string[] }) => request<RunInputReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/inputs`,
      { method: "POST", body: JSON.stringify({ ...input, confirm: true }) }),
    cancelRunInput: (id: string, runId: string, requestId: string) => request<RunInputReceipt>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/inputs/${encodeURIComponent(requestId)}/cancel`,
      { method: "POST", body: JSON.stringify({ confirm: true }) }),
    respondQuestion: (id: string, runId: string, questionId: string, answers: string[][], reject = false, retry = false) => request<{ status: string; answers: string[][]; rejected: boolean; questionId?: string; error?: string }>(
      `/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/questions/${encodeURIComponent(questionId)}`,
      { method: "POST", body: JSON.stringify({ confirm: true, answers, reject, ...(retry ? { retry: true } : {}) }) }),
    async watchRun(id: string, runId: string, after: number, receive: (event: RunEvent) => void, signal: AbortSignal, synced?: () => void, onActivity?: () => void, toolOutputId?: string) {
      const toolOutput = toolOutputId ? `&toolOutputId=${encodeURIComponent(toolOutputId)}` : "";
      const response = await fetch(`/api/local-sessions/tasks/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/events?after=${after}&compact=true${toolOutput}`,
        { signal, cache: "no-store", credentials: "same-origin", headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("实时过程暂不可读；不会重复提交");
        if (event === "end") return false;
        if (event === "run") receive(JSON.parse(data) as RunEvent);
        if (event === "synced") synced?.();
      }, signal, onActivity);
    },
    createTask: (task: TaskWrite) => request<BoardTask>("/api/local-sessions/tasks", { method: "POST", body: JSON.stringify(task) }),
    editTask: (task: TaskWrite, signal?: AbortSignal) => request<BoardTask>("/api/local-sessions/tasks/" + encodeURIComponent(task.id), { method: "PATCH", body: JSON.stringify(task), signal }),
    setTaskPriority: (task: Pick<BoardTask, "id" | "revision" | "priorityRevision" | "currentRun" | "observedTurnId" | "priorityReviewedWork" | "firstStartedRunId">, priority: TaskPriority | null) =>
      request<Pick<BoardTask, "id" | "revision" | "priority" | "priorityRevision" | "priorityReviewedWork">>("/api/local-sessions/tasks/" + encodeURIComponent(task.id) + "/priority",
        { method: "PATCH", body: JSON.stringify({ revision: task.revision, priorityRevision: task.priorityRevision ?? 0, expectedWork: taskPriorityWork(task), priority }) }),
    changeTasks: (targets: { id: string; revision: number }[], action: TaskAction) => request<TaskResult>("/api/local-sessions/tasks/batch",
      { method: "POST", body: JSON.stringify({ targets, action }) }),
    messages: (id: string, signal?: AbortSignal, before?: string) => request<LocalMessages>(`/api/local-sessions/${encodeURIComponent(id)}/messages${before ? `?before=${encodeURIComponent(before)}` : ""}`, { signal }),
    async watchMessages(id: string, receive: (messages: LocalMessages) => void, signal: AbortSignal, onActivity?: () => void, limit?: number) {
      const query = limit === undefined ? "" : `?limit=${limit}`;
      const response = await fetch(`/api/local-sessions/${encodeURIComponent(id)}/messages/events${query}`, { signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("对话更新暂不可用");
        if (event === "messages") receive(JSON.parse(data) as LocalMessages);
      }, signal, onActivity);
    },
    models: (id: string, signal?: AbortSignal) => request<ModelChoices>(`/api/local-sessions/${encodeURIComponent(id)}/models`, { signal }),
    receipt: (id: string, signal?: AbortSignal) => request<ReplyReceipt>(`/api/local-sessions-replies/${encodeURIComponent(id)}`, { signal }),
    cancelReply: (id: string) => request<ReplyReceipt>(`/api/local-sessions-replies/${encodeURIComponent(id)}/cancel`,
      { method: "POST", body: JSON.stringify({ confirm: true }) }),
    async watchReceipt(id: string, receive: (value: ReplyReceipt) => void, signal: AbortSignal, onActivity?: () => void) {
      const response = await fetch(`/api/local-sessions-replies/${encodeURIComponent(id)}/events`, { signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "text/event-stream", "X-Local-Session-Token": token } });
      await readBoardEvents(response, (event, data) => {
        if (event === "unavailable") throw new Error("回复更新暂不可用");
        if (event === "end") return false;
        if (event === "receipt") receive(JSON.parse(data) as ReplyReceipt);
      }, signal, onActivity);
    },
    replyRequest: (id: string, requestId: string, signal?: AbortSignal) => request<ReplyReceipt>(`/api/local-sessions/${encodeURIComponent(id)}/reply-requests/${encodeURIComponent(requestId)}`, { signal }),
    reviewReply: (id: string, identity: { requestId: string } | { receiptId: string }, note: string) => request<ReplyReceipt>(`/api/local-sessions/${encodeURIComponent(id)}/reply-review`,
      { method: "POST", body: JSON.stringify({ ...identity, note, confirm: true }) }),
    reviewMissingReply: (id: string, input: { requestId: string; text: string; model: string }, note: string) => request<ReplyReceipt>(`/api/local-sessions/${encodeURIComponent(id)}/reply-review-missing`,
      { method: "POST", body: JSON.stringify({ ...input, note, confirm: true }) }),
    reply: (id: string, text: string, requestId: string, target?: { mode: "resume" | "steer" | "live-start"; expectedTurnId?: string; model?: string }) => request<ReplyReceipt>(`/api/local-sessions/${encodeURIComponent(id)}/replies`,
      { method: "POST", body: JSON.stringify({ text, requestId, confirm: true, ...target }) }),
  };
}

export function filterLocalSessions(rows: LocalSession[], query: string, tool: string, mode: string) {
  const needle = query.trim().toLocaleLowerCase();
  return rows.filter(row => (!tool || row.tool === tool)
    && (mode !== "active" || row.active || (row.ownerDetected && !row.ownerUnverified))
    && (mode !== "attention" || row.status === "attention")
    && (!needle || `${row.title} ${row.cwd} ${row.toolName}`.toLocaleLowerCase().includes(needle)));
}


/** Older services return only the native ID. Scoped cards require the matching database as well. */
export function matchesOpenCodeReceipt(sessionId: string, receipt: { sessionId: string; storeScope?: string }) {
  if (!/^ses_[A-Za-z0-9_-]{1,250}$/.test(receipt.sessionId)) return false;
  if (receipt.storeScope === undefined) return sessionId === "opencode:" + receipt.sessionId;
  return /^[a-f0-9]{64}$/.test(receipt.storeScope) && sessionId === `opencode:store-${receipt.storeScope}:${receipt.sessionId}`;
}
