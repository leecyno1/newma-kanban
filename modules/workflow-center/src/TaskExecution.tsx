import { Activity, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { scrollConversationTarget } from "./conversation-scroll";
import type { BoardRun, BoardTask, CodeReviewTarget, ExecutionOptions, LocalMessages, RunRequest, createLocalSessionClient } from "./local-session-client";
import { runLabel, canOrganize } from "./task-board-model";
import { ConversationMarkdown } from "./ConversationMessage";
import { CopyText } from "./ConversationCopy";
import { RunStream } from "./RunStream";
import { RunBranch } from "./RunBranch";
import { AttachmentPicker, useTaskAttachments } from "./TaskAttachments";
import { ProjectMentionInput } from "./ProjectMentionInput";
import { SendShortcutSelect, useSendShortcut } from "./send-shortcut";
import { WorkspaceChanges } from "./WorkspaceChanges";
import { ProjectEditorSurface } from "./ProjectEditorSurface";
import { TaskMcpTools } from "./TaskMcpTools";
import { TaskNativeSkills } from "./TaskNativeSkills";
import { TaskNativeCommand } from "./TaskNativeCommand";
import { TaskNativeAgent } from "./TaskNativeAgent";
import { TaskTerminal } from "./TaskTerminal";
import { useConversationExpansion } from "./conversation-reading";
import { useTaskRunHistory, type EnsureHistoryRun } from "./task-run-history";
import { useRunComposerDraft } from "./run-composer-draft";
import { sameInputRequest } from "./run-input-receipts";
import { createReceiptRecords } from "./receipt-records";
import { draftFor, saveDraft, type ExecutionDraft } from "./task-execution-preferences";
export { independentTaskPreferences, seedIndependentTaskPreferences } from "./task-execution-preferences";
import { FileReferenceProvider, ReferenceRun } from "./FileReferences";
import { TaskCodeReview } from "./TaskCodeReview";
import type { EditorFocusRequest } from "./CodeEditor";
import { PromptRecallScope, usePromptRecall } from "./PromptRecall";
import type { EarlierPrompts } from "./PromptHistorySearch";
import { SubtaskContinuation } from "./SubtaskContinuation";
import { useOutlineRun } from "./ConversationOutline";
import { ModelPicker } from "./ModelPicker";
import { ModelRefresh } from "./ModelRefresh";
import { AgentConnection } from "./AgentConnection";
import { RunBackgroundCommands } from "./RunBackgroundCommands";
import { RunFileCheckpoint } from "./RunFileCheckpoint";
import { RunNativeRevert } from "./RunNativeRevert";
import { ContextHandoff } from "./ContextHandoff";
import { handoffSource } from "./context-handoff";
import { appendCodeQuote } from "./code-quote";
import { appendTerminalQuote } from "./terminal-quote";
import type { ComposerActionRequest, ConversationActionId } from "./ConversationActions";
import { PrepareTerminalCommand, type PrepareTerminalCode, type PreparedTerminalCommand } from "./TerminalCommand";

type Client = ReturnType<typeof createLocalSessionClient>;
const WEB_SEARCH_NAMES = { disabled: "关闭", cached: "缓存索引", live: "实时联网" };
const optionRecords = new WeakMap<Client, ExecutionOptions>();
const MemoWorkspaceChanges = memo(WorkspaceChanges);
const MemoProjectEditor = memo(ProjectEditorSurface);
const MemoTaskTerminal = memo(TaskTerminal);
type ToolInteractions = {
  feedback: NonNullable<ComponentProps<typeof WorkspaceChanges>["feedback"]>;
  code: NonNullable<ComponentProps<typeof ProjectEditorSurface>["quote"]>;
  terminal: NonNullable<ComponentProps<typeof TaskTerminal>["quote"]>;
};

function runPrompts(runs: BoardRun[], adapter: string, target: string) {
  return runs.filter(run => !run.request.operation && run.request.adapter === adapter && run.request.targetId === target).flatMap(run => {
    const inputs = Object.values(run.inputs || {}).filter(input => input.status === "delivered").sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return [...inputs.map(input => input.text), run.request.text || [run.title, run.description].filter(Boolean).join("\n\n")];
  });
}

function executionSelection(task: BoardTask, options: ExecutionOptions | undefined, saved: ExecutionDraft) {
  if (!options) return { target: "", adapter: "" };
  const source = task.nativeSource || task.branchSource;
  const target = source ? source.targetId
    : saved.targetId || task.currentRun?.request.targetId || options.targets[0]?.id || "";
  const branchAdapter = (source?.tool || "codex") + "-native";
  const adapter = source ? branchAdapter
    : saved.adapter || task.currentRun?.request.adapter || options.adapters.find(a => a.id === task.tool + "-native" || a.id === task.tool + "-cli")?.id
      || options.adapters[0]?.id || "";
  return { target, adapter };
}

const RunRecord = memo(function RunRecord({ run, client, label, latest, composerTarget, interactive, onComposerReady, onEnded, preview, showComposer, attachmentsEnabled, queueEnabled, queueLimit, withdrawEnabled, subtaskStopEnabled, backgroundTaskRefreshEnabled, backgroundTerminalsEnabled, backgroundTerminalsAfterTurn, backgroundTerminalOutputEnabled, backgroundAvailable, fileCheckpointPreviewEnabled, fileCheckpointRestoreEnabled, nativeRevertEnabled, branchAvailable, revision, changed, openTask, approvalFeedback, reveal, navigateReading, reuseInput }: {
  run: BoardRun; client: Client; label: string; latest: boolean; composerTarget?: HTMLElement | null; interactive: boolean; onComposerReady?: () => void;
  preview?: boolean; showComposer: boolean; attachmentsEnabled: boolean; queueEnabled: boolean; queueLimit?: number; withdrawEnabled: boolean; subtaskStopEnabled: boolean; backgroundTaskRefreshEnabled: boolean; onEnded: (runId: string) => void;
  backgroundTerminalsEnabled: boolean; backgroundTerminalsAfterTurn: boolean; backgroundAvailable: boolean;
  backgroundTerminalOutputEnabled: boolean;
  fileCheckpointPreviewEnabled: boolean;
  fileCheckpointRestoreEnabled: boolean;
  nativeRevertEnabled: boolean;
  branchAvailable: boolean; revision: number; changed: () => Promise<void>; openTask?: (id: string) => void;
  approvalFeedback?: (text: string, adapter: string, target: string) => string | undefined;
  reveal?: { sequence: number; trigger: HTMLElement }; navigateReading?: () => void; reuseInput?: (run: BoardRun) => string | undefined;
}) {
  const [open, setOpen] = useConversationExpansion(client, run.taskId, "run:" + run.id, latest);
  const [reuseNote, setReuseNote] = useState("");
  const active = latest && ["submitting", "queued", "running", "unconfirmed"].includes(run.status);
  const outline = useOutlineRun(run);
  useEffect(() => { if (reveal) setOpen(true); }, [reveal?.sequence]);
  useEffect(() => {
    if (!open || !reveal || !reveal.trigger.isConnected || document.activeElement !== reveal.trigger) return;
    const button = outline.current?.querySelector<HTMLButtonElement>("[data-kb-input-readback]");
    if (button && !button.disabled) { button.focus({ preventScroll: true }); scrollConversationTarget(button); }
  }, [open, reveal?.sequence]);
  return <ReferenceRun.Provider value={run.id}><details ref={outline} data-kb-outline-run data-kb-run={run.id} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary data-kb-history-anchor="run">{runLabel(run)} · {run.request.adapter.replace(/-(cli|native)$/, "")} · {new Date(run.startedAt).toLocaleString()}</summary>
    {preview && <p className="kb-history-note">定位的历史轮次 · 中间尚有未加载轮次，未改变当前执行会话</p>}
    <small>{run.request.model ? "请求模型：" + run.request.model : "沿用会话配置"} · {label} · {run.request.adapter === "openclaw-native" ? "OpenClaw 外部权限" : run.request.mode === "plan" ? "规划 · 只读" : run.request.mode === "edit" ? "工程编辑" : "只读"}</small>
    {(run.request.effort || run.request.variant) && <small>本轮请求：{run.request.effort ? "推理 " + run.request.effort : "变体 " + run.request.variant}</small>}
    {!!run.request.mcpServers?.length && <small>MCP：{run.request.mcpServers.join("、")} · 本轮逐次确认</small>}
    {!!run.request.skillIds?.length && <small title={run.request.skillIds.join("\n")}>本轮技能：{run.request.skillIds.map(id => id.split("/").slice(-2, -1)[0]).join("、")}</small>}
    {run.request.commandId && <small>原生命令：/{run.request.commandId}</small>}
    {run.request.nativeAgentId && <small>本轮原生角色：{run.request.nativeAgentId}</small>}
    {run.request.requestPermissions && <small>本轮可申请额外文件或联网权限；每项须确认</small>}
    {run.request.webTools && <small>本轮已选择网页工具；每次调用仍需确认</small>}
    {run.request.webSearch && <small>本轮请求网页检索：{WEB_SEARCH_NAMES[run.request.webSearch]}</small>}
    {run.nativeRevertState === "undone" && <p className="kb-history-note">此轮已从 {run.request.adapter === "codex-native" ? "Codex" : "OpenCode"} 上下文撤回 · 以下仅为原执行审计记录</p>}
    {run.request.adapter.endsWith("-native") ? (open || active) && <RunStream run={run} client={client} composerTarget={latest ? composerTarget : undefined} interactive={interactive} onComposerReady={latest ? onComposerReady : undefined} onEnded={latest ? onEnded : undefined} showComposer={latest && showComposer} attachmentsEnabled={attachmentsEnabled} queueEnabled={queueEnabled} queueLimit={queueLimit} withdrawEnabled={withdrawEnabled} subtaskStopEnabled={subtaskStopEnabled} backgroundTaskRefreshEnabled={backgroundTaskRefreshEnabled} approvalFeedback={approvalFeedback} approvalFeedbackEnabled={latest} projectLabel={label} navigateReading={navigateReading} />
      : open && <><article className="kb-message user" tabIndex={-1} data-kb-history-anchor="request"><p>{run.request.text || [run.title, run.description].filter(Boolean).join("\n\n")}</p></article>
        {run.answer && <article className="kb-message assistant" data-kb-history-anchor="answer"><header><CopyText text={run.answer} label="复制回复" /></header><ConversationMarkdown text={run.answer} immediate={!latest} /></article>}</>}
    {(open || active) && backgroundTerminalsEnabled && run.request.adapter === "codex-native" && <RunBackgroundCommands run={run} client={client}
      available={backgroundAvailable && (latest || backgroundTerminalsAfterTurn)} afterTurn={backgroundTerminalsAfterTurn} outputEnabled={backgroundTerminalOutputEnabled} />}
    {run.error && <p className="kb-inline-error" data-kb-history-anchor="error">{run.error}</p>}
    {open && ["failed", "cancelled"].includes(run.status) && run.request.adapter.endsWith("-native") && !run.request.operation && !run.request.commandId
      && (!!run.request.text?.trim() || !!run.request.attachmentIds?.length) && <div className="kb-composer-bottom">
      <button type="button" disabled={!reuseInput} title="加入本轮最初发出的需求和附件，不含后续补充；不恢复旧模型、权限或工具，不回退上下文，不自动发送"
        onClick={() => setReuseNote(reuseInput?.(run) || "")}>复用初始输入与附件</button>
      {reuseNote && <small role="status" className="kb-inline-error">{reuseNote}</small>}
    </div>}
    {open && (run.nativeRevert || latest && nativeRevertEnabled) && ["completed", "failed", "cancelled"].includes(run.status)
      && (run.request.adapter === "codex-native" || run.request.adapter === "opencode-native" && run.request.mode === "edit") && !run.request.operation
      && <RunNativeRevert run={run} client={client} available={latest && branchAvailable && nativeRevertEnabled} revision={revision} changed={changed} />}
    {open && (run.fileRestore || latest && fileCheckpointPreviewEnabled) && ["completed", "failed", "cancelled"].includes(run.status) && run.request.mode === "edit"
      && run.request.adapter === "claude-native" && !run.request.operation && <RunFileCheckpoint run={run} client={client}
        available={latest && branchAvailable} revision={revision} restoreAvailable={fileCheckpointRestoreEnabled} changed={changed} />}
    {open && openTask && ["codex-native", "claude-native", "opencode-native"].includes(run.request.adapter) && !run.request.operation && run.nativeThreadId
      && ["completed", "failed", "cancelled"].includes(run.status) && <RunBranch key={run.taskId + ":" + run.id} run={run} revision={revision}
        client={client} available={branchAvailable} changed={changed} openTask={openTask} />}
  </details></ReferenceRun.Provider>;
});

const useStopReceipt = createReceiptRecords<"requested" | "confirmed">();

export type NextTurnActions = {
  available: readonly ConversationActionId[];
  prepare: (activate: () => void) => void;
};

export type TaskExecutionProps = {
  task: BoardTask; client: Client; changed: (expectedRunId?: string) => Promise<void>;
  sourcePrompts?: string[];
  sourcePromptPage?: Pick<LocalMessages, "sourceId" | "nextCursor">;
  composerTarget?: HTMLElement | null; onComposerReady?: () => void; onFocusComposer?: () => void;
  onOpenActions?: (request: ComposerActionRequest) => void;
  onNextTurnActions?: (actions: NextTurnActions | undefined) => void;
  onHistoryLoader?: (load: EnsureHistoryRun | undefined) => void; preserveReading?: () => void; navigateReading?: () => void;
  available?: boolean;
  visible?: boolean;
  openTask?: (id: string) => void;
};

export function TaskExecution(props: TaskExecutionProps) {
  return <PromptRecallScope><TaskExecutionBody {...props} /></PromptRecallScope>;
}

function TaskExecutionBody({ task, client, changed, sourcePrompts, sourcePromptPage, composerTarget, onComposerReady, onFocusComposer, onOpenActions, onNextTurnActions, onHistoryLoader, preserveReading, navigateReading, available: connected = true, visible = true, openTask }: TaskExecutionProps) {
  const available = connected && visible;
  const sendShortcut = useSendShortcut(client, "mod-enter");
  const sendLabel = sendShortcut.mode === "enter" ? "Enter" : "⌘/Ctrl+Enter";
  const [options, setOptions] = useState(() => optionRecords.get(client));
  const [optionsFresh, setOptionsFresh] = useState(false);
  const [optionsError, setOptionsError] = useState("");
  const [modelPollError, setModelPollError] = useState("");
  const [optionsLoading, setOptionsLoading] = useState(true);
  const [optionsAttempt, setOptionsAttempt] = useState(0);
  const optionsScope = useRef({ client, taskId: task.id, available });
  const projectScope = useRef({ client, taskId: task.id, available });
  projectScope.current = { client, taskId: task.id, available };
  const projectRefresh = useRef<AbortController | undefined>(undefined);
  const optionsVersion = useRef(0);
  const [refreshingProjects, setRefreshingProjects] = useState(false);
  const [projectRefreshNote, setProjectRefreshNote] = useState("");
  const runHistory = useTaskRunHistory(task, client, preserveReading, visible);
  const { runs, loaded } = runHistory;
  const [target, setTarget] = useState(() => executionSelection(task, options, draftFor(client, task.id)).target);
  const [adapter, setAdapter] = useState(() => executionSelection(task, options, draftFor(client, task.id)).adapter);
  const [model, setModel] = useState(() => draftFor(client, task.id).model ?? task.model ?? "");
  const [effort, setEffort] = useState(() => draftFor(client, task.id).effort || "");
  const [variant, setVariant] = useState(() => draftFor(client, task.id).variant || "");
  const draft = useRunComposerDraft(client, task.id);
  const { text } = draft;
  const branchPosition = task.branchSource?.checkpoint?.position || task.branchSource?.historyCheckpoint?.position;
  useEffect(() => {
    if (loaded && !runs.length && branchPosition === "before") draft.seedText(task.description);
  }, [loaded, task.id, task.description, branchPosition]);
  const [nextForRun, setNextForRun] = useState(() => draftFor(client, task.id).nextForRun);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [openedFile, setOpenedFile] = useState<{ targetId: string; path: string; line?: number; column?: number; focusRequest?: EditorFocusRequest }>();
  const [terminalCommand, setTerminalCommand] = useState<{ targetId: string; command: PreparedTerminalCommand }>();
  useEffect(() => { setTerminalCommand(undefined); }, [client, task.id, target]);
  const [mode, setMode] = useState<"read" | "plan" | "edit">("read");
  const [requestPermissions, setRequestPermissions] = useState(false);
  const [webTools, setWebTools] = useState(false);
  const [webSearch, setWebSearch] = useState<NonNullable<RunRequest["webSearch"]> | "">("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waitingReceipt, setWaitingReceipt] = useState(false);
  const [verifyingReceipt, setVerifyingReceipt] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stoppedRun, setStoppedRun] = useState<string>();
  const stopFlight = useRef<{ controller: AbortController; release: () => void; timer: ReturnType<typeof setTimeout> } | undefined>(undefined);
  const [compactConfirm, setCompactConfirm] = useState(false);
  const [mentionBusy, setMentionBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locateError, setLocateError] = useState("");
  const [revealRun, setRevealRun] = useState<{ runId: string; sequence: number; trigger: HTMLElement }>();
  const locateFlight = useRef<AbortController | undefined>(undefined);
  const locateSequence = useRef(0);
  const [mcpServers, setMcpServers] = useState<string[]>([]);
  const [skillIds, setSkillIds] = useState<string[]>(() => {
    const saved = draftFor(client, task.id).skills;
    return saved?.targetId === target && saved.adapter === adapter ? saved.ids : [];
  });
  const [commandId, setCommandId] = useState(() => {
    const saved = draftFor(client, task.id).command;
    return saved?.targetId === target && saved.adapter === adapter ? saved.id : "";
  });
  const [nativeAgentId, setNativeAgentId] = useState(() => {
    const saved = draftFor(client, task.id).nativeAgent;
    return saved?.targetId === target && saved.adapter === adapter ? saved.id : "";
  });
  const [error, setError] = useState("");
  const [reusedInput, setReusedInput] = useState<{ client: Client; scope: string; before: string; after: string; beforeIds: string[]; afterIds: string[] }>();
  const reuseFocus = useRef(false);
  const reuseInputCurrent = useRef<(run: BoardRun) => string | undefined>(() => "输入尚未就绪");
  const reuseInput = useCallback((run: BoardRun) => reuseInputCurrent.current(run), []);
  useLayoutEffect(() => {
    if (reuseFocus.current) {
      reuseFocus.current = false;
      (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
    }
  });
  const pending = useRef<RunRequest | undefined>(undefined);
  const pendingOperation = useRef<RunRequest | undefined>(undefined);
  const inFlight = useRef(false);
  const receiptFlight = useRef<string | undefined>(undefined);
  const verification = useRef<{ requestId: string; token: symbol } | undefined>(undefined);
  const syncRequest = useRef<symbol | undefined>(undefined);
  const active = useRef(true);
  const focused = useRef(false);
  const switchFocus = useRef(false);
  const nextAction = useRef<(() => void) | undefined>(undefined);
  const root = useRef<HTMLElement>(null);
  const form = useRef<HTMLDivElement>(null);
  const sendFocus = useRef<{ client: Client; taskId: string; origin: Element } | undefined>(undefined);
  const slashDraft = useRef<{ scope: string; text: string } | undefined>(undefined);
  const docked = composerTarget !== undefined;
  useEffect(() => {
    if (!busy || !sendFocus.current) return;
    const cancel = () => { sendFocus.current = undefined; };
    const refocus = (event: FocusEvent) => { if (event.target !== document.body) cancel(); };
    // A disabled send button can drop focus to body. Only restore that loss, never
    // override a deliberate click, another field, or leaving the window.
    document.addEventListener("focusin", refocus, true);
    document.addEventListener("pointerdown", cancel, true);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("focusin", refocus, true);
      document.removeEventListener("pointerdown", cancel, true);
      window.removeEventListener("blur", cancel);
    };
  }, [busy]);
  useLayoutEffect(() => {
    if (!visible) { sendFocus.current = undefined; return; }
    if (busy) return;
    const pending = sendFocus.current;
    sendFocus.current = undefined;
    if (!pending || pending.client !== client || pending.taskId !== task.id || document.hidden
      || document.activeElement !== document.body && document.activeElement !== pending.origin) return;
    (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("textarea[data-kb-composer]:not(:disabled)")?.focus({ preventScroll: true });
  }, [busy, visible, client, task.id, composerTarget]);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => {
    setRefreshingProjects(false); setProjectRefreshNote("");
    return () => { projectRefresh.current?.abort(); projectRefresh.current = undefined; };
  }, [client, task.id, available]);
  useEffect(() => () => { locateFlight.current?.abort(); }, [client, task.id, visible]);
  useEffect(() => {
    if (!visible) return;
    onHistoryLoader?.(runHistory.ensureRun);
    return () => onHistoryLoader?.(undefined);
  }, [onHistoryLoader, runHistory.ensureRun, visible]);

  useEffect(() => {
    const controller = new AbortController();
    const scope = optionsScope.current;
    if (scope.client !== client || scope.taskId !== task.id || scope.available !== available) setOptionsError("");
    optionsScope.current = { client, taskId: task.id, available };
    setOptionsFresh(false); setOptionsLoading(true); setConfirm(false); setMode("read");
    if (!available) { setOptionsLoading(false); return () => controller.abort(); }
    const deadline = setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort(); setOptionsLoading(false);
      setOptionsError("执行配置读取超时，草稿已保留；可手动重试。");
    }, 10000);
    void client.executionOptions(controller.signal).then(value => {
      if (controller.signal.aborted) return;
      const selection = executionSelection(task, value, draftFor(client, task.id));
      optionRecords.set(client, value); setOptions(value); setOptionsFresh(true); setOptionsError("");
      setTarget(selectionRef.current.target || selection.target); setAdapter(selectionRef.current.adapter || selection.adapter);
    }).catch(() => { if (!controller.signal.aborted) setOptionsError("执行配置读取失败，草稿已保留"); })
      .finally(() => { clearTimeout(deadline); if (!controller.signal.aborted) setOptionsLoading(false); });
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [client, task.id, optionsAttempt, available]);
  useEffect(() => {
    setConfirm(false);
  }, [task.revision]);
  const modelsLoading = options?.adapters.some(item => item.modelsLoading) === true;
  const selectionRef = useRef({ options, target, adapter, model, effort });
  selectionRef.current = { options, target, adapter, model, effort };
  useEffect(() => {
    if (!available || !modelsLoading) { setModelPollError(""); return; }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let attempt: AbortController | undefined;
    async function refresh() {
      const current = new AbortController(); attempt = current;
      const version = optionsVersion.current;
      try {
        const timeout = new Promise<never>((_, reject) => {
          deadline = setTimeout(() => { current.abort(); reject(new Error("model options timeout")); }, 8000);
        });
        const next = await Promise.race([client.executionOptions(current.signal), timeout]);
        if (controller.signal.aborted) return;
        if (version !== optionsVersion.current) { timer = setTimeout(refresh, 1500); return; }
        const selection = selectionRef.current;
        if (["codex-native", "claude-native", "qoder-native"].includes(selection.adapter) && selection.effort) {
          const supports = (value?: ExecutionOptions) => value?.adapters.find(item => item.id === selection.adapter)?.models
            .find(item => item.id === selection.model.trim() || item.resolvedModel === selection.model.trim())?.reasoningEfforts
            ?.some(item => item.id === selection.effort) === true;
          if (supports(selection.options) !== supports(next)) setConfirm(false);
        }
        optionRecords.set(client, next); setOptions(next); setModelPollError("");
        if (!next.adapters.some(item => item.modelsLoading)) return;
      } catch {
        if (controller.signal.aborted) return;
        setModelPollError("模型目录暂无法刷新，已保留当前选项；正在重试。");
      } finally {
        clearTimeout(deadline); deadline = undefined;
        if (attempt === current) attempt = undefined;
      }
      timer = setTimeout(refresh, 1500);
    }
    timer = setTimeout(refresh, 1500);
    return () => { controller.abort(); attempt?.abort(); clearTimeout(deadline); clearTimeout(timer); };
  }, [available, client, task.id, modelsLoading]);

  async function refreshProjects() {
    if (!available || optionsLoading || projectRefresh.current) return;
    const controller = new AbortController();
    const scope = { client, taskId: task.id };
    const current = () => active.current && !controller.signal.aborted && projectRefresh.current === controller
      && projectScope.current.client === scope.client && projectScope.current.taskId === scope.taskId && projectScope.current.available;
    projectRefresh.current = controller; optionsVersion.current++;
    setRefreshingProjects(true); setProjectRefreshNote("");
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        deadline = setTimeout(() => { reject(new Error("timeout")); }, 15000);
      });
      const result = await Promise.race([client.refreshExecutionTargets(controller.signal), timeout]);
      if (!current()) return;
      const next = await Promise.race([client.executionOptions(controller.signal), timeout]);
      if (!current()) return;
      const selection = selectionRef.current;
      const selected = (value?: ExecutionOptions) => JSON.stringify([
        value?.targets.find(item => item.id === selection.target),
        value?.adapters.find(item => item.id === selection.adapter),
      ]);
      if (selected(selection.options) !== selected(next)) setConfirm(false);
      optionsVersion.current++;
      optionRecords.set(client, next); setOptions(next); setOptionsFresh(true); setOptionsError("");
      setProjectRefreshNote(result.added ? `发现 ${result.added} 个工程，请自行选择；不会自动启动。` : "没有发现新工程。");
    } catch {
      if (current()) {
        optionsVersion.current++;
        setOptionsFresh(false); setConfirm(false);
        setProjectRefreshNote("刷新工程失败，草稿和当前设置已保留；可重试。");
      }
    } finally {
      clearTimeout(deadline);
      if (projectRefresh.current === controller) {
        projectRefresh.current = undefined;
        if (currentScope()) setRefreshingProjects(false);
      }
      controller.abort();
    }
    function currentScope() {
      return active.current && projectScope.current.client === scope.client && projectScope.current.taskId === scope.taskId && projectScope.current.available;
    }
  }

  const blocked = !canOrganize(task);
  const verified = available && optionsFresh && loaded;
  const selectedAdapter = options?.adapters.find(item => item.id === adapter);
  const targetUnsupported = !!selectedAdapter?.targetIds && !selectedAdapter.targetIds.includes(target);
  const selectionValid = !!options && options.targets.some(item => item.id === target) && !!selectedAdapter && !targetUnsupported;
  useEffect(() => { if (!selectionValid) setConfirm(false); }, [selectionValid]);
  useEffect(() => {
    if (!verified || !selectionValid || blocked || task.disposition !== "active" || task.nativeSource || task.branchSource || adapter !== "codex-native") return;
    const controller = new AbortController();
    const timer = setTimeout(() => { void client.prewarm?.(task.id, target, adapter, controller.signal).catch(() => {}); }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [verified, selectionValid, blocked, task.id, task.disposition, task.nativeSource, task.branchSource, target, adapter, client]);
  const current = task.currentRun;
  const stopReceipt = useStopReceipt(client, JSON.stringify([task.id, current?.id]));
  const stoppedCurrent = !!current && (stoppedRun === current.id || stopReceipt.value === "confirmed");
  const stopPending = stopReceipt.value === "requested" && !stoppedCurrent;
  const stopScope = client.draftScope?.();
  const stopFeedbackKey = JSON.stringify([stopScope, task.id, current?.id, visible]);
  const stopFeedback = useRef({ client, key: stopFeedbackKey });
  if (stopFeedback.current.client !== client || stopFeedback.current.key !== stopFeedbackKey)
    stopFeedback.current = { client, key: stopFeedbackKey };
  useEffect(() => {
    if (!current || !(stoppedRun === current.id || ["completed", "failed", "cancelled"].includes(current.status))) return;
    if (stopReceipt.value === "requested") stopReceipt.set("confirmed");
    const flight = stopFlight.current;
    if (flight) { flight.controller.abort(); flight.release(); }
  }, [current?.id, current?.status, stoppedRun, stopReceipt.value]);
  useEffect(() => () => {
    const flight = stopFlight.current;
    if (flight) { clearTimeout(flight.timer); flight.controller.abort(); flight.release(); }
  }, [client, stopScope, task.id, current?.id, visible]);
  // Keep the current draft surface during a transient disconnect. Freshness
  // gates RunStream.interactive (sending), not the editor's identity/IME state.
  const canQueue = ["claude-native", "opencode-native"].includes(current?.request.adapter || "") && !current?.request.commandId
    && options?.adapters.find(a => a.id === current?.request.adapter)?.queuedInput === true;
  const canSteer = !stopping && !stopPending && !stoppedCurrent && blocked && (current?.request.adapter === "codex-native" || canQueue) && !current?.request.operation
    && !!current
    && ["submitting", "queued", "running"].includes(current.status);
  const showNext = !canSteer || nextForRun === current?.id;
  async function locatePending(trigger: HTMLElement) {
    const pending = draft.pending;
    if (!pending || locateFlight.current) return;
    const controller = new AbortController(), scope = client.draftScope?.();
    locateFlight.current = controller; setLocating(true); setLocateError("");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([runHistory.ensureRun(pending.runId, controller.signal), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Error("timeout")); }, 10000);
      })]);
      if (controller.signal.aborted || !active.current || client.draftScope?.() !== scope || !draft.isPending(pending.runId, pending.receipt.requestId)) return;
      preserveReading?.();
      setRevealRun({ runId: pending.runId, sequence: ++locateSequence.current, trigger });
    } catch {
      if (active.current && client.draftScope?.() === scope) setLocateError("记录暂不可定位，请重试；草稿保留，不会重发。");
    } finally {
      clearTimeout(timer);
      if (locateFlight.current === controller) { locateFlight.current = undefined; if (active.current) setLocating(false); }
    }
  }
  useEffect(() => {
    if (!visible || !switchFocus.current) return;
    switchFocus.current = false;
    (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
  }, [showNext, composerTarget, visible]);
  function chooseComposer(next: boolean) {
    switchFocus.current = true;
    const runId = next ? current?.id : undefined;
    setNextForRun(runId); saveDraft(client, task.id, { nextForRun: runId }); setConfirm(false);
  }
  const native = options?.adapters.find(a => a.id === adapter)?.conversation;
  const attachmentsSupported = !!native && !!options?.attachments && options?.adapters.find(a => a.id === adapter)?.attachments !== false;
  const modelOptions = options?.adapters.find(a => a.id === adapter)?.models.find(m => m.id === model.trim() || model.trim() && m.resolvedModel === model.trim());
  const efforts = native && ["codex-native", "claude-native", "qoder-native"].includes(adapter) ? modelOptions?.reasoningEfforts || [] : [];
  const variants = native && adapter === "opencode-native" ? modelOptions?.variants || [] : [];
  const selectedEffort = efforts.some(e => e.id === effort) ? effort : "";
  const effortUnavailable = !!native && ["codex-native", "claude-native", "qoder-native"].includes(adapter) && !!effort && !selectedEffort;
  const selectedVariant = variants.some(v => v.id === variant) ? variant : "";
  const files = useTaskAttachments(task.id, "start:" + task.id, client, verified && attachmentsSupported && !busy && !draft.pending, () => setConfirm(false));
  useEffect(() => {
    if (!draft.pending) return;
    const pendingRun = current?.id === draft.pending.runId ? current : runs.find(run => run.id === draft.pending!.runId);
    const receipt = pendingRun?.inputs?.[draft.pending.receipt.requestId];
    if (!receipt || !sameInputRequest(draft.pending.receipt, receipt) || receipt.status === "unconfirmed") return;
    if (receipt.status === "queued" && (stoppedRun === pendingRun?.id || ["completed", "failed", "cancelled", "unconfirmed"].includes(pendingRun?.status || ""))) return;
    if (receipt.status === "delivered" || receipt.status === "queued") files.clear(receipt.attachmentIds || []);
    draft.settle(pendingRun!.id, receipt);
  }, [current, runs, draft.pending, stoppedRun]);
  const canEdit = available && optionsFresh && native && options?.adapters.find(a => a.id === adapter)?.editing && options.targets.find(t => t.id === target)?.editable;
  const canPlan = available && optionsFresh && native && options?.adapters.find(a => a.id === adapter)?.planning;
  const canPrepareNext = verified && !!options?.enabled && !busy && !refreshingProjects && task.disposition === "active";
  const nextActions = useMemo<ConversationActionId[]>(() => {
    if (!canPrepareNext || showNext) return [];
    const actions: ConversationActionId[] = ["settings"];
    if (!selectionValid) return actions;
    if (adapter !== "openclaw-native" || selectedAdapter?.modelSwitch) actions.push("model");
    if (canEdit || canPlan) actions.push("mode");
    if (selectedAdapter?.commands || selectedAdapter?.skills) actions.push("native");
    if (selectedAdapter?.nativeAgents && mode !== "plan") actions.push("agent");
    if (selectedAdapter?.mcp && !(mode === "plan" && ["opencode-native", "claude-native"].includes(adapter))) actions.push("mcp");
    return actions;
  }, [canPrepareNext, showNext, selectionValid, adapter, selectedAdapter, canEdit, canPlan, mode]);
  useLayoutEffect(() => {
    const activate = nextAction.current;
    nextAction.current = undefined;
    if (!activate || !canPrepareNext || !showNext) return;
    switchFocus.current = false;
    activate();
  }, [showNext, canPrepareNext, current?.id]);
  useLayoutEffect(() => {
    if (!nextActions.length) { onNextTurnActions?.(undefined); return; }
    onNextTurnActions?.({ available: nextActions, prepare: activate => {
      // Reuse the original action only after its next-turn control has mounted.
      nextAction.current = activate;
      chooseComposer(true);
    } });
    return () => onNextTurnActions?.(undefined);
  }, [onNextTurnActions, nextActions, current?.id, client, task.id]);
  const continuing = native && (runHistory.continuations
    ? runHistory.continuations.some(scope => scope.adapter === adapter && scope.targetId === target)
    : runs.some(run => run.request.adapter === adapter && run.request.targetId === target && run.nativeThreadId));
  const handoff = verified && native && selectionValid && !blocked && !task.nativeSource && !task.branchSource
    ? handoffSource(runs, adapter, target, current) : undefined;
  const hermesCanSwitch = adapter === "hermes-native" && options?.adapters.find(a => a.id === adapter)?.sessionModeSwitch;
  const hermesRun = adapter === "hermes-native" && !hermesCanSwitch ? runs.find(run => !run.request.operation && run.request.adapter === adapter && run.request.targetId === target && run.nativeThreadId) : undefined;
  const hermesMode = hermesRun ? hermesRun.request.mode === "edit" ? "edit" : "read" : undefined;
  useEffect(() => {
    if (optionsFresh && hermesMode) { setMode(hermesMode); setConfirm(false); }
  }, [optionsFresh, hermesRun?.nativeThreadId, hermesMode, target, adapter]);
  const promptHistory = useMemo(() => {
    const own = runPrompts(runs, adapter, target);
    return task.nativeSource?.tool + "-native" === adapter && task.nativeSource?.targetId === target ? [...own, ...(sourcePrompts || [])] : own;
  }, [runs, adapter, target, task.nativeSource, sourcePrompts]);
  const earlierPrompts: EarlierPrompts[] = [];
  if (runHistory.nextCursor) earlierPrompts.push({ cursor: runHistory.nextCursor, label: "加载更早看板需求", load: async (cursor, signal) => {
      const page = await client.taskRuns(task.id, signal, cursor);
      if (page.runs.some(run => run.taskId !== task.id)) throw Error("返回的记录不属于本卡，请重新打开搜索");
      return { history: runPrompts(page.runs, adapter, target), nextCursor: page.nextCursor };
  } });
  const source = task.nativeSource;
  if (source && source.tool + "-native" === adapter && source.targetId === target && (!sourcePromptPage || sourcePromptPage.nextCursor)) {
    // Keep the original-history identity in the search cursor, including when
    // the first original page has not finished loading when the user opens it.
    earlierPrompts.push({ cursor: JSON.stringify([sourcePromptPage?.sourceId ?? null, sourcePromptPage?.nextCursor ?? null]),
      label: "加载接管前原会话需求", load: async (cursor, signal) => {
        const [sourceId, before] = JSON.parse(cursor) as [string | null, string | null];
        const page = await client.sourceHistory(task.id, signal, before || undefined);
        if (page.session.id !== source.sessionId || sourceId !== null && page.sourceId !== sourceId)
          throw Error("接管前原历史已变更，请重新载入对话后搜索");
        return { history: page.messages.filter(message => message.role === "user").map(message => message.text).reverse(),
          nextCursor: page.nextCursor ? JSON.stringify([page.sourceId ?? null, page.nextCursor]) : null };
      } });
  }
  const recall = usePromptRecall({ scope: JSON.stringify([task.id, adapter, target, source?.historyBoundary]), value: text, history: promptHistory, searchableHistory: true,
    earlierPrompts,
    enabled: visible && !!native && task.disposition === "active" && !busy && !draft.pending && !draft.submission,
    setValue: value => { draft.setText(value); setConfirm(false); if (blocked) chooseComposer(true); },
    focus: () => (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true }),
  });
  const reuseScope = JSON.stringify([client.draftScope?.(), task.id, adapter, target]);
  const canReuseInput = verified && !!native && options?.enabled && selectionValid && !blocked && !busy && !refreshingProjects
    && !draft.recoveryBlocked && !draft.syncRequestId && !draft.pending && !draft.submission && task.disposition === "active";
  reuseInputCurrent.current = run => {
    if (!canReuseInput || run.taskId !== task.id) return "当前不能复用，请先核验任务执行状态。";
    if (run.request.adapter !== adapter || run.request.targetId !== target) return "请先选择原轮次的 Agent 和工程；当前草稿和设置未改变。";
    const original = run.request.text || "", ids = run.request.attachmentIds || [];
    const next = text + (text && original ? "\n\n" : "") + original;
    if (next.length > 16000) return "加入后超过16000字，请先精简草稿；文字和附件均未改变。";
    if (ids.length && !attachmentsSupported) return "当前接入不支持附件，未复用文字或附件；没有静默丢弃。";
    const merged = [...new Set([...files.ids, ...ids])];
    if (!files.canRestoreReferences(merged)) return files.busy ? "附件正在处理，请完成后再复用。" : "加入后超过8个附件，请先整理当前附件；草稿未改变。";
    const beforeIds = files.ids;
    if (ids.length && !files.restoreReferences(merged)) return "附件暂不可复用，当前草稿未改变。";
    draft.setText(next); setConfirm(false); slashDraft.current = undefined;
    setReusedInput({ client, scope: reuseScope, before: text, after: next, beforeIds, afterIds: merged });
    reuseFocus.current = true;
    return undefined;
  };
  const reused = reusedInput?.client === client && reusedInput.scope === reuseScope && text === reusedInput.after
    && JSON.stringify(files.ids) === JSON.stringify(reusedInput.afterIds) ? reusedInput : undefined;
  function undoReusedInput() {
    if (!reused || !canReuseInput) return;
    files.clear(reused.afterIds.filter(id => !reused.beforeIds.includes(id)));
    draft.setText(reused.before); setReusedInput(undefined); setConfirm(false); reuseFocus.current = true;
  }
  const continuationThread = runs.find(run => run.request.adapter === adapter && run.request.targetId === target)?.nativeThreadId;
  const canPrepareSubtask = verified && options?.enabled && selectedAdapter?.subtaskResume === true && adapter === "claude-native"
    && canEdit && mode === "edit" && !blocked && task.disposition === "active" && !busy && !draft.pending && !draft.submission && visible;
  const subtaskContinuation = useMemo(() => canPrepareSubtask && continuationThread
    ? { targetId: target, threadId: continuationThread, prepare: recall.reuse } : undefined,
  [canPrepareSubtask, continuationThread, target, recall.reuse]);
  const approvalSelection = useRef({ adapter, target }); approvalSelection.current = { adapter, target };
  const addApprovalFeedback = useCallback((value: string, sourceAdapter: string, sourceTarget: string) => {
    if (approvalSelection.current.adapter !== sourceAdapter || approvalSelection.current.target !== sourceTarget)
      return "请先将下一轮 Agent 和工程切回本次拟修改的来源；意见未丢失。";
    return recall.reuse(value) ? undefined : "当前无法加入草稿，请检查提交状态或缩小选区；意见未丢失。";
  }, [recall.reuse]);
  const latestPlan = runs[0];
  // Only the verified latest round can prepare a continuation, never a search/older result.
  const latestPlanReady = verified && options?.enabled && continuing && !blocked && task.disposition === "active"
    && latestPlan?.status === "completed" && latestPlan.request.mode === "plan" && latestPlan.answer?.trim()
    && latestPlan.nativeThreadId && latestPlan.request.adapter === adapter && latestPlan.request.targetId === target
    && (!current || current.id === latestPlan.id && current.status === "completed");
  const planToExecute = latestPlanReady && canEdit;
  const planToRefine = latestPlanReady && canPlan;
  function preparePlanRefinement() {
    if (!planToRefine || busy || draft.pending || draft.submission || files.busy || mentionBusy) return;
    setMode("plan"); setConfirm(false); setCompactConfirm(false); setMcpServers([]); setCommandId("");
    saveDraft(client, task.id, { command: undefined });
    if (!text.trim()) draft.setText("请继续完善上一轮计划，并说明需要确认的问题。");
    setSettingsOpen(true);
    form.current?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
  }
  function preparePlanExecution() {
    if (!planToExecute || busy || draft.pending || draft.submission || files.busy || mentionBusy) return;
    setMode("edit"); setConfirm(false); setCompactConfirm(false); setMcpServers([]); setCommandId("");
    saveDraft(client, task.id, { command: undefined });
    if (!text.trim()) draft.setText("请按上一轮计划实施；如有未明确的问题，先向我确认。");
    setSettingsOpen(true);
    form.current?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
  }
  const canCompact = verified && selectionValid && options?.enabled && options.adapters.find(a => a.id === adapter)?.compaction && continuing && !blocked && !draft.recoveryBlocked && !draft.syncRequestId && !draft.pending && !draft.submission && task.disposition === "active";
  const canReview = verified && selectionValid && options?.enabled && options.adapters.find(a => a.id === adapter)?.review && target && !blocked && !draft.recoveryBlocked && !draft.syncRequestId && !effortUnavailable && !draft.pending && !draft.submission && task.disposition === "active";
  useEffect(() => { setCompactConfirm(false); }, [adapter, target, task.id]);
  useEffect(() => { setMcpServers([]); setRequestPermissions(false); setWebTools(false); setWebSearch(""); setConfirm(false); }, [adapter, target, task.id, mode]);
  useEffect(() => {
    const saved = draftFor(client, task.id).skills;
    const matches = saved?.targetId === target && saved.adapter === adapter;
    setSkillIds(matches ? saved.ids : []); setConfirm(false);
    if (target && adapter && !matches) saveDraft(client, task.id, { skills: undefined });
  }, [adapter, target, task.id, client]);
  useEffect(() => {
    const saved = draftFor(client, task.id).command;
    const matches = saved?.targetId === target && saved.adapter === adapter;
    setCommandId(matches ? saved.id : ""); setConfirm(false);
    if (target && adapter && !matches) saveDraft(client, task.id, { command: undefined });
  }, [adapter, target, task.id, client]);
  useEffect(() => {
    const saved = draftFor(client, task.id).nativeAgent;
    const matches = saved?.targetId === target && saved.adapter === adapter;
    const prior = task.currentRun?.request;
    const id = matches ? saved.id : prior?.targetId === target && prior.adapter === adapter ? prior.nativeAgentId || "" : "";
    setNativeAgentId(id); setConfirm(false);
    if (target && adapter && !matches) saveDraft(client, task.id, { nativeAgent: { targetId: target, adapter, id } });
  }, [adapter, target, task.id, client]);
  useEffect(() => {
    if (!visible || !form.current?.querySelector("[data-kb-composer]")) { focused.current = false; return; }
    if (focused.current || !docked || !composerTarget) return;
    focused.current = true; onComposerReady?.();
  }, [docked, composerTarget, loaded, native, blocked, showNext, onComposerReady, visible]);
  // An explicit send is sufficient for ordinary read-only continuation. New
  // tasks and requests with additional modes/tools still require confirmation.
  const directReply = ["codex-native", "claude-native"].includes(adapter) && !!(continuing || task.nativeSource)
    && mode === "read" && !mcpServers.length && !skillIds.length && !commandId && !webTools && !webSearch;
  const nativeAgentUnavailable = !!nativeAgentId && mode !== "plan" && !selectedAdapter?.nativeAgents;
  const ready = verified && selectionValid && options?.enabled && target && adapter && (confirm || directReply) && !busy && !refreshingProjects && !blocked && task.disposition === "active"
    && (!hermesMode || mode === hermesMode) && (mode !== "edit" || !!canEdit)
    && !effortUnavailable && !nativeAgentUnavailable && !draft.recoveryBlocked && !draft.syncRequestId && !draft.pending && !draft.submission && !files.busy && !files.unavailable && (attachmentsSupported || !files.ids.length) && !mentionBusy && (!(continuing || task.branchSource || task.nativeSource) || !!text.trim() || files.files.length > 0 || !!commandId);
  function refreshAfterReceipt(requestId: string) {
    const token = Symbol(); syncRequest.current = token;
    void Promise.resolve().then(() => changed(requestId)).then(() => {
      if (syncRequest.current === token && active.current) { syncRequest.current = undefined; draft.clearSync(requestId); }
    }).catch(() => {
      if (syncRequest.current === token && active.current) setError("本卡状态同步失败；请重新刷新，不会重新发送。");
    });
  }
  function clearSubmittedRequest(requestId: string) {
    if (pending.current?.requestId === requestId) pending.current = undefined;
    if (pendingOperation.current?.requestId === requestId) pendingOperation.current = undefined;
  }
  async function start() {
    if (!ready || inFlight.current) return;
    const origin = document.activeElement;
    sendFocus.current = native && origin && form.current?.contains(origin) ? { client, taskId: task.id, origin } : undefined;
    inFlight.current = true; setBusy(true); setError("");
    const choice = { revision: task.revision, targetId: target, adapter, model: model.trim(), ...(native ? { text: text.trim() } : {}),
      ...(selectedEffort ? { effort: selectedEffort } : {}), ...(selectedVariant ? { variant: selectedVariant } : {}),
      ...(attachmentsSupported && files.ids.length ? { attachmentIds: files.ids } : {}),
      ...(native && mcpServers.length ? { mcpServers } : {}),
      ...(native && options?.adapters.find(a => a.id === adapter)?.skills && skillIds.length ? { skillIds } : {}),
      ...(native && options?.adapters.find(a => a.id === adapter)?.commands && commandId ? { commandId } : {}),
      ...(native && selectedAdapter?.nativeAgents && mode !== "plan" && nativeAgentId ? { nativeAgentId } : {}),
      ...(adapter === "codex-native" && mode === "edit" && selectedAdapter?.permissionRequests && requestPermissions ? { requestPermissions: true } : {}),
      ...(adapter === "claude-native" && mode !== "plan" && selectedAdapter?.webTools && webTools ? { webTools: true } : {}),
      ...(adapter === "codex-native" && selectedAdapter?.webSearch && webSearch ? { webSearch } : {}),
      ...(canPlan && mode === "plan" ? { mode: "plan" as const } : canEdit && mode === "edit" ? { mode: "edit" as const } : {}) };
    if (!pending.current || Object.entries(choice).some(([key, value]) => JSON.stringify(pending.current?.[key as keyof RunRequest]) !== JSON.stringify(value))
      || Object.keys(pending.current).some(key => key !== "requestId" && !(key in choice))) {
      pending.current = { ...choice, requestId: crypto.randomUUID() };
    }
    if (!draft.reserveSubmission({ requestId: pending.current.requestId, text: choice.text, attachmentIds: choice.attachmentIds })) {
      inFlight.current = false; setBusy(false); setError("草稿存储不可用或有投递待核验，本次未发送"); return;
    }
    const submitted = pending.current;
    receiptFlight.current = submitted.requestId; setWaitingReceipt(true);
    let accepted = false;
    try {
      const run = await client.startRun(task.id, submitted);
      if (run.id !== submitted.requestId || run.taskId !== task.id) throw Error("启动回执不属于本次任务，请核验投递");
      if (!draft.acceptSubmission(submitted.requestId)) return;
      clearSubmittedRequest(submitted.requestId);
      accepted = true; refreshAfterReceipt(submitted.requestId);
      releaseVerification(submitted.requestId);
      runHistory.recordRun(run);
      files.clear(choice.attachmentIds || []);
      const selected = draftFor(client, task.id).skills;
      if (selected?.targetId === choice.targetId && selected.adapter === choice.adapter && selected.ids === choice.skillIds)
        saveDraft(client, task.id, { skills: undefined });
      const selectedCommand = draftFor(client, task.id).command;
      if (selectedCommand?.targetId === choice.targetId && selectedCommand.adapter === choice.adapter && selectedCommand.id === choice.commandId)
        saveDraft(client, task.id, { command: undefined });
      if (active.current) { setConfirm(false); setMcpServers([]); setSkillIds([]); setCommandId(""); setRequestPermissions(false); setWebTools(false); setWebSearch(""); }
    } catch (e) {
      const status = e && typeof e === "object" && "status" in e ? e.status : undefined;
      const rejected = typeof status === "number" && [400, 401, 403, 404, 409, 422].includes(status);
      if (receiptFlight.current === submitted.requestId && draft.isSubmission(submitted.requestId)) {
        if (rejected) { draft.rejectSubmission(submitted.requestId); clearSubmittedRequest(submitted.requestId); }
        if (active.current) setError((e instanceof Error ? e.message : "启动结果未确认") + (rejected ? "；本次未启动，请调整后重新发送。" : "；先核验记录，不自动重发。"));
      }
    } finally {
      if (receiptFlight.current === submitted.requestId) {
        receiptFlight.current = undefined; inFlight.current = false;
        if (active.current) { setBusy(false); setWaitingReceipt(false); }
        if (!accepted) void changed().catch(() => {});
      }
    }
  }
  function stopWaitingReceipt() {
    if (!receiptFlight.current) return;
    receiptFlight.current = undefined; inFlight.current = false;
    setWaitingReceipt(false); setBusy(false);
    setError("已停止等待回执；任务可能仍在执行，请先核验，不会自动重发。");
  }
  function releaseVerification(requestId: string) {
    if (verification.current?.requestId !== requestId) return;
    verification.current = undefined;
    if (active.current) { setVerifyingReceipt(false); setBusy(false); }
  }
  function stopWaitingVerification() {
    const requestId = verification.current?.requestId;
    if (!requestId) return;
    releaseVerification(requestId);
    setError("已停止等待核验；原任务状态仍未确认，不会自动重发。");
  }
  async function verifySubmission() {
    const request = draft.submission;
    if (!visible || !request || busy || verification.current) return;
    const token = Symbol(); verification.current = { requestId: request.requestId, token };
    setBusy(true); setVerifyingReceipt(true); setError("");
    try {
      const run = await client.taskRun(task.id, request.requestId);
      if (verification.current?.token !== token) return;
      if (run.id !== request.requestId || run.taskId !== task.id) throw Error("回执不属于当前任务");
      if (!draft.acceptSubmission(request.requestId)) return;
      clearSubmittedRequest(request.requestId);
      runHistory.recordRun(run); files.clear(request.attachmentIds || []);
      setConfirm(false);
      if (!run.request.operation) { setMcpServers([]); setSkillIds([]); setCommandId(""); setRequestPermissions(false); setWebTools(false); setWebSearch(""); }
      refreshAfterReceipt(request.requestId);
    } catch { if (verification.current?.token === token && draft.isSubmission(request.requestId) && active.current) setError("暂未确认上次投递，请检查执行记录；未找到不代表未发送，不会自动重发。"); }
    finally { if (verification.current?.token === token) releaseVerification(request.requestId); }
  }
  function stopWaitingForStop(timedOut = false) {
    const flight = stopFlight.current;
    if (!flight) return;
    if (!timedOut && document.activeElement) sendFocus.current = { client, taskId: task.id, origin: document.activeElement };
    flight.controller.abort(); flight.release();
    setError(stopReceipt.get() === "confirmed" ? "已结束等待任务卡同步；本轮已结束，没有重发停止请求。"
      : timedOut ? "停止回执等待超时，原任务是否停止仍待核验；不会自动重发。"
      : "已停止等待，原任务是否停止仍待核验；没有重发停止请求。");
  }
  async function stop(retry = false) {
    if (!visible || !current?.gatewayTaskId || inFlight.current) return;
    const feedback = { client, key: stopFeedbackKey }; stopFeedback.current = feedback;
    const runId = current.id;
    let confirmed = stoppedRun === runId || stopReceipt.get() === "confirmed";
    const verifyOnly = !retry && stopReceipt.get() === "requested";
    inFlight.current = true; setBusy(true); setStopping(true); setError("");
    chooseComposer(true); // Keep typing in the shared draft, never steer a stopping turn.
    const controller = new AbortController();
    let release!: () => void;
    const abandoned = new Promise<void>(resolve => { release = resolve; });
    const flight = { controller, release, timer: setTimeout(() => {
      if (stopFlight.current === flight) stopWaitingForStop(true);
    }, 20000) };
    stopFlight.current = flight;
    try {
      await Promise.race([abandoned, (async () => {
        try {
          if (!confirmed) {
            if (!verifyOnly) stopReceipt.set("requested");
            const receipt = verifyOnly ? await client.taskRun(task.id, runId, controller.signal)
              : await client.cancelRun(task.id, runId, controller.signal);
            if (controller.signal.aborted) return;
            if (receipt.taskId !== task.id || receipt.id !== runId) throw Error("停止回执不属于当前轮次；请刷新核验状态。");
            runHistory.recordRun(receipt);
            confirmed = ["cancelled", "completed", "failed"].includes(receipt.status);
            if (confirmed) { stopReceipt.set("confirmed"); if (active.current) setStoppedRun(runId); }
            else if (active.current) setError("原轮次尚未确认停止，可再次核验；需要时由你再次请求停止。");
          }
        } finally {
          if (!controller.signal.aborted) await changed().catch(error => {
            if (!confirmed) throw error;
            // Acknowledgement releases the UI before this read finishes. Keep
            // its failure visible, but never overwrite a newer round/read.
            if (active.current && stopFeedback.current === feedback)
              setError("任务状态刷新失败；可再次刷新核验，不会重新发送停止请求。");
          });
        }
      })()]);
    }
    catch (e) {
      if (controller.signal.aborted) return;
      if (active.current) setError(confirmed ? "任务状态刷新失败；可再次刷新核验，不会重新发送停止请求。"
        : e instanceof Error ? e.message : "停止结果未确认");
    }
    finally {
      clearTimeout(flight.timer);
      if (stopFlight.current === flight) {
        stopFlight.current = undefined;
        inFlight.current = false;
        if (active.current) { setBusy(false); setStopping(false); }
      }
    }
  }
  async function startOperation(operation: "compact" | "review", reviewTarget?: CodeReviewTarget) {
    if ((operation === "compact" ? !canCompact || !compactConfirm : !canReview || !reviewTarget) || busy || files.busy || mentionBusy || inFlight.current) return false;
    inFlight.current = true; setBusy(true); setError(""); setConfirm(false);
    const choice = { revision: task.revision, targetId: target, adapter, model: model.trim(), operation,
      ...(operation === "review" ? { reviewTarget, ...(selectedEffort ? { effort: selectedEffort } : {}) } : {}) };
    if (!pendingOperation.current || Object.entries(choice).some(([key, value]) => JSON.stringify(pendingOperation.current?.[key as keyof RunRequest]) !== JSON.stringify(value))
      || Object.keys(pendingOperation.current).some(key => key !== "requestId" && !(key in choice))) {
      pendingOperation.current = { ...choice, requestId: crypto.randomUUID() };
    }
    if (!draft.reserveSubmission({ requestId: pendingOperation.current.requestId })) {
      inFlight.current = false; setBusy(false); setError("草稿存储不可用或有投递待核验，本次未发送"); return;
    }
    const submitted = pendingOperation.current;
    receiptFlight.current = submitted.requestId; setWaitingReceipt(true);
    let accepted = false;
    try {
      const run = await client.startRun(task.id, submitted);
      if (run.id !== submitted.requestId || run.taskId !== task.id) throw Error("操作回执不属于本次任务，请核验投递");
      if (!draft.acceptSubmission(submitted.requestId)) return false;
      clearSubmittedRequest(submitted.requestId);
      accepted = true; refreshAfterReceipt(submitted.requestId);
      releaseVerification(submitted.requestId);
      runHistory.recordRun(run);
      if (active.current) setCompactConfirm(false);
      return true;
    } catch (e) {
      const status = e && typeof e === "object" && "status" in e ? e.status : undefined;
      if (receiptFlight.current === submitted.requestId && draft.isSubmission(submitted.requestId)) {
        if (typeof status === "number" && [400, 401, 403, 404, 409, 422].includes(status)) { draft.rejectSubmission(submitted.requestId); clearSubmittedRequest(submitted.requestId); }
        if (active.current) setError((e instanceof Error ? e.message : "操作结果未确认") + "；请先回读记录，不自动重发。");
      }
      return false;
    } finally {
      if (receiptFlight.current === submitted.requestId) {
        receiptFlight.current = undefined; inFlight.current = false;
        if (active.current) { setBusy(false); setWaitingReceipt(false); }
        if (!accepted) void changed().catch(() => {});
      }
    }
  }

  function openSlashPicker(event: KeyboardEvent<HTMLDivElement>) {
    const input = event.target;
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== "/"
      || event.ctrlKey || event.metaKey || event.altKey || !(input instanceof HTMLTextAreaElement)
      || !input.hasAttribute("data-kb-composer") || input.disabled || input.value !== "") return;
    const trigger = event.currentTarget.querySelector<HTMLButtonElement>('[data-kb-native-picker-trigger]:not([data-kb-native-picker-kind="角色"]):not([data-kb-native-picker-kind="分支"]):not(:disabled)');
    if (!onOpenActions && !trigger) return;
    event.preventDefault(); event.stopPropagation();
    if (event.repeat) return;
    // Keep the literal slash if the picker is cancelled (e.g. an absolute path).
    slashDraft.current = { scope: JSON.stringify([task.id, target, adapter]), text: "/" };
    draft.setText("/"); setConfirm(false);
    if (onOpenActions) onOpenActions({ input,
      changeQuery: query => syncSlash(query.replace(/^\//, "")),
      select: (id, nativeQuery) => { if (id === "native") syncSlash(nativeQuery ?? ""); else consumeSlash(); },
      dismiss: () => { slashDraft.current = undefined; },
    });
    else trigger!.click();
  }
  function consumeSlash(replacement = "") {
    const slash = slashDraft.current;
    if (slash?.scope === JSON.stringify([task.id, target, adapter]) && draft.replaceText(slash.text, replacement)) setConfirm(false);
    slashDraft.current = undefined;
  }
  function syncSlash(query: string) {
    const slash = slashDraft.current;
    if (!slash || slash.scope !== JSON.stringify([task.id, target, adapter])) return;
    const next = "/" + query;
    if (draft.replaceText(slash.text, next)) { slash.text = next; setConfirm(false); }
    else slashDraft.current = undefined;
  }
  function dismissSlash(query: string) {
    syncSlash(query);
    slashDraft.current = undefined;
  }

  const status = current && <div className="kb-run-status" role="status"><strong>{stoppedCurrent ? "本轮已结束" : runLabel(current)}</strong>
      {current.status === "unconfirmed" && !stoppedCurrent && <p>原任务可能仍在执行，请先核对原会话和文件变更。也可在看板新建独立任务，但不会继承原会话，可能重复执行。</p>}
      {blocked && current.gatewayTaskId && <button data-kb-stop-current={!stoppedCurrent ? "" : undefined} disabled={busy} title={!stoppedCurrent ? stopPending ? "只读核验，不再次发送停止请求" : "停止当前轮次 · ⌘/Ctrl+." : undefined} onClick={() => void stop()}>{stopping ? stoppedCurrent ? "同步中…" : "处理中…" : stoppedCurrent ? "刷新本卡状态" : stopPending ? "核验停止结果" : "停止本卡执行"}</button>}
      {stopping && <button type="button" title="仅结束本页等待，不会重新发送或确认原任务已停止" onClick={() => stopWaitingForStop()}>结束等待</button>}
      {blocked && stopPending && !stopping && <><small>停止结果待核验，不代表原任务已结束。</small>
        <button type="button" disabled={busy} onClick={() => void stop(true)}>再次请求停止本轮</button></>}
      {blocked && stoppedCurrent && <small>本轮已结束，等待任务卡同步；不会自动发送草稿。</small>}
      {current.error && <p>{current.error}</p>}</div>;
  const modelParameters = <>
    {!!efforts.length && <label className="kb-run-mode">推理强度<select aria-label="推理强度" disabled={busy} value={selectedEffort} onChange={e => { setEffort(e.target.value); saveDraft(client, task.id, { effort: e.target.value }); setConfirm(false); }}>
      <option value="">{adapter === "qoder-native" ? "沿用 Qoder 默认" : "看板默认 · low"}</option>{efforts.map(e => <option key={e.id} value={e.id}>{e.id}</option>)}</select>
      <small>{efforts.find(e => e.id === selectedEffort)?.description} {selectedEffort === "ultra" ? "此档可能自动委派子任务。" : ""}下次发送生效，不改变在途任务；{adapter === "qoder-native" ? "发送前重新核验，CLI 本地记录可供核对；" : ""}服务端可能调整实际强度。</small></label>}
    {!!variants.length && <label className="kb-run-mode">模型变体<select aria-label="模型变体" disabled={busy} value={selectedVariant} onChange={e => { setVariant(e.target.value); saveDraft(client, task.id, { variant: e.target.value }); setConfirm(false); }}>
      <option value="">模型默认</option>{variants.map(v => <option key={v.id} value={v.id}>{v.id}</option>)}</select>
      <small>OpenCode 模型专属参数；下次发送生效，不修改全局配置。</small></label>}
  </>;
  const modeNote = mode === "plan" ? "先澄清需求、制定计划；不修改工程文件，不自动开始执行。"
    : mode === "edit" ? "可修改所选工程；额外权限需逐次确认，不自动批准、不提交或发布。" : "仅分析，不写工程文件。";
  const modeControl = (canEdit || canPlan) && <label className={docked ? "kb-quick-mode" : "kb-run-mode"} data-mode={mode}
    title={modeNote + " 下次发送生效，不改变在途任务。" + (docked ? " ⌘/Ctrl+Shift+L 定位，Esc 返回输入。" : "")}>{docked ? "模式" : "执行模式"}
    <select aria-label="执行模式" aria-keyshortcuts={docked ? "Control+Shift+L Meta+Shift+L" : undefined} disabled={busy} value={mode}
      onChange={e => { setMode(e.target.value as "read" | "plan" | "edit"); setConfirm(false); }}
      onKeyDown={event => {
        if (!docked || event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229
          || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) form.current?.querySelector<HTMLTextAreaElement>("textarea[data-kb-composer]")?.focus({ preventScroll: true });
      }}>
      <option value="read" disabled={hermesMode === "edit"}>只读分析</option>{canPlan && <option value="plan">规划模式</option>}
      {canEdit && <option value="edit" disabled={hermesMode === "read"}>工程编辑</option>}
    </select>{!docked && <small>{modeNote}</small>}
  </label>;
  const modelControl = options?.enabled && (adapter !== "openclaw-native" || selectedAdapter?.modelSwitch) && <div className={docked ? "kb-quick-model" : "kb-model-field"}>
    {!docked && <span>本次模型</span>}
    <ModelPicker key={task.id + ":" + adapter} label="执行模型" value={model} disabled={busy}
      models={selectedAdapter?.models || []} keepOpenOnSelect={docked}
      selectionNote={docked ? "选择模型后可继续调整参数" : undefined}
      change={value => { setModel(value); setEffort(""); setVariant(""); saveDraft(client, task.id, { model: value, effort: "", variant: "" }); setConfirm(false); }}>
      {docked && (!!efforts.length || !!variants.length) ? modelParameters : undefined}
    </ModelPicker>
    {docked && (selectedEffort || selectedVariant || efforts.length || variants.length) ? <small className="kb-model-current">
      {selectedEffort ? "推理 " + selectedEffort : selectedVariant ? "变体 " + selectedVariant : efforts.length ? adapter === "qoder-native" ? "默认强度" : "推理 low" : "默认变体"}
    </small> : null}
  </div>;
  const controls = <>
    {(!docked || blocked) && status}
    {draft.syncRequestId && <div className="kb-composer-bottom"><small role="status">已收到回执，等待本卡状态同步；同步前不会再次启动。</small><button onClick={() => refreshAfterReceipt(draft.syncRequestId!)}>重新刷新状态</button></div>}
    {draft.submission && <div className="kb-composer-bottom"><small role="status">{waitingReceipt ? "正在提交，原内容已固定；可继续编辑草稿，不会自动发送。" : "上次投递待核验；可继续编辑草稿，不会重新启动。"}</small>{waitingReceipt ? <button onClick={stopWaitingReceipt}>停止等待回执</button> : verifyingReceipt ? <button onClick={stopWaitingVerification}>停止等待核验</button> : <button disabled={busy} onClick={() => void verifySubmission()}>核验上次投递</button>}</div>}
    {draft.recoveryBlocked && <div className="kb-inline-error" role="alert">本标签页的投递记录无法恢复，可能存在未确认的任务或补充。请先核验任务执行记录；确认后将替换无法读取的本地记录。核验前新草稿仅保存在页面内，刷新会丢失。<button onClick={() => draft.acknowledgeRecovery()}>已核验，继续</button></div>}
    {draft.storageNote && <small className="kb-history-note" role="status">{draft.storageNote}</small>}
    {canSteer && task.disposition === "active" && <div className="kb-composer-tabs" role="group" aria-label="输入发送时机">
      <button aria-pressed={!showNext} onClick={() => chooseComposer(false)}>{canQueue ? "接续输入" : "追加本轮"}</button>
      <button aria-pressed={showNext} onClick={() => chooseComposer(true)}>下一轮草稿</button>
    </div>}
    {showNext && task.disposition === "active" && <div ref={form} className={`kb-run-form${docked ? " kb-docked-form" : ""}`} onKeyDown={openSlashPicker} onPaste={files.onPaste} onDragOver={files.onDragOver} onDrop={files.onDrop}>
      {draft.pending && <div className="kb-composer-bottom"><small role="status" className="kb-inline-error">上次追加结果待核验，草稿已保留；核验前不能再次发送。</small>
        <button type="button" aria-disabled={locating} onClick={event => void locatePending(event.currentTarget)}>{locating ? "正在定位…" : "定位待核验记录"}</button></div>}
      {locateError && draft.pending && <small role="status" className="kb-inline-error">{locateError}</small>}
      {options?.enabled && <>
        {blocked && <small className="kb-history-note">可先写下一轮；本轮结束后确认发送，不会自动执行。设置只影响下一轮。</small>}
        {optionsFresh && !selectionValid && <div className="kb-composer-bottom"><small role="alert" className="kb-inline-error">{targetUnsupported ? "当前 Agent 不支持所选工程，草稿已保留；请选择已接入的工程。" : "所选执行配置已不可用，草稿已保留；请选择可用的 Agent 和目录，或重新读取配置。"}</small><button disabled={optionsLoading} onClick={() => setOptionsAttempt(value => value + 1)}>重新读取配置</button></div>}
        {planToRefine && !planToExecute && mode !== "plan" && <div className="kb-composer-bottom" role="group" aria-label="计划续聊">
          <small>继续讨论已完成的计划，不会自动发送。</small>
          <button disabled={busy || !!draft.pending || !!draft.submission || files.busy || mentionBusy} onClick={preparePlanRefinement}>继续完善计划</button>
        </div>}
        {planToExecute && <div className="kb-composer-bottom" role="group" aria-label="计划转执行">
          <small>{mode === "edit" ? "已选工程编辑；请检查需求并确认发送。" : "规划轮次已完成；可准备执行，不会自动发送。"}{commandId && mode !== "edit" ? " 将清除已选命令，保留草稿。" : ""}</small>
          {planToRefine && mode !== "plan" && <button disabled={busy || !!draft.pending || !!draft.submission || files.busy || mentionBusy} onClick={preparePlanRefinement}>继续完善计划</button>}
          {mode !== "edit" && <button disabled={busy || !!draft.pending || !!draft.submission || files.busy || mentionBusy} onClick={preparePlanExecution}>准备执行计划</button>}
        </div>}
        {effortUnavailable && <div className="kb-composer-bottom"><small>已选推理强度 {effort} 暂不可核验；可等待加载、重选模型或清除选择。</small><button onClick={() => { setEffort(""); saveDraft(client, task.id, { effort: "" }); setConfirm(false); }}>清除推理强度</button></div>}
        {docked && (modelControl || modeControl) && <div className="kb-composer-controls">{modelControl}{modeControl}</div>}
        <details className="kb-execution-settings" data-kb-execution-settings open={!docked || settingsOpen} onToggle={e => setSettingsOpen(e.currentTarget.open)}>
        <summary>{options.adapters.find(a => a.id === adapter)?.label} · {model || (adapter === "openclaw-native" ? "沿用会话模型" : "默认模型")}{selectedEffort || selectedVariant ? " · " + (selectedEffort || selectedVariant) : ""} · {options.targets.find(t => t.id === target)?.label} · {adapter === "openclaw-native" ? "外部权限" : mode === "edit" ? "工程编辑" : mode === "plan" ? "只读规划" : "只读"}<span>运行设置</span></summary>
        <div className="kb-run-fields"><label>执行目录<select aria-label="执行目录" value={target} onChange={e => { setTarget(e.target.value); saveDraft(client, task.id, { targetId: e.target.value }); setMode("read"); setConfirm(false); }} disabled={!!(task.nativeSource || task.branchSource) || busy || files.busy || mentionBusy}>{!options.targets.some(t => t.id === target) && <option value={target} disabled>原目录不可用</option>}{options.targets.map(t => <option key={t.id} value={t.id} disabled={!!selectedAdapter?.targetIds && !selectedAdapter.targetIds.includes(t.id)}>{t.label}</option>)}</select></label>
          <label>Agent<select aria-label="执行Agent" value={adapter} disabled={!!(task.nativeSource || task.branchSource) || busy || files.busy || mentionBusy} onChange={e => { setAdapter(e.target.value); setModel(""); setEffort(""); setVariant(""); saveDraft(client, task.id, { adapter: e.target.value, model: "", effort: "", variant: "" }); setMode("read"); setConfirm(false); }}>{!options.adapters.some(a => a.id === adapter) && <option value={adapter} disabled>原 Agent 不可用</option>}{options.adapters.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}</select></label>
          {!docked && modelControl}</div>
        {options.targetRefresh && <div className="kb-composer-bottom">
          <button type="button" disabled={!available || optionsLoading || refreshingProjects || busy} onClick={() => void refreshProjects()}>{refreshingProjects ? "正在刷新工程…" : "刷新原会话工程"}</button>
          {projectRefreshNote && <small role="status">{projectRefreshNote}</small>}
        </div>}
        {selectedAdapter?.modelsRefreshable && <ModelRefresh key={task.id + ":" + adapter} client={client} adapter={adapter}
          loading={selectedAdapter.modelsLoading} disabled={!available} updated={next => { optionRecords.set(client, next); setOptions(next); setConfirm(false); }} />}
        {selectedAdapter?.connectionInfo && typeof client.executionConnectionInfo === "function" && <AgentConnection key={task.id + ":" + adapter}
          client={client} adapter={adapter} active={available && (!docked || settingsOpen)} />}
        {selectedAdapter?.modelsError && !selectedAdapter.modelsLoading && <small role="status">{selectedAdapter.modelsError}</small>}
        {selectedAdapter?.modelsLoading && modelPollError && <small role="status">{modelPollError}</small>}
        {options.adapters.find(a => a.id === adapter)?.modelsLoading && <small role="status">正在获取 {options.adapters.find(a => a.id === adapter)?.label} 模型能力；可继续编辑需求，结果会自动更新。</small>}
        {adapter === "openclaw-native" && <small>工具和权限由 OpenClaw 自身配置决定，可能执行操作；看板不能逐次审批。使用其配置的工作目录。{options.adapters.find(a => a.id === adapter)?.modelSwitch ? " 切换需要 OpenClaw 管理员权限（该权限本身可管理其他会话）；看板仅修改本卡会话，不修改全局默认模型。留空沿用当前会话模型；列表为启动时快照，发送前会重新核验。" : " 当前沿用会话模型，模型切换未启用。"}</small>}
        {!docked && modelParameters}
        {adapter === "codex-native" && selectedAdapter?.webSearch && <label className="kb-run-mode">Codex 网页检索<select aria-label="Codex 网页检索" value={webSearch} disabled={busy}
          onChange={event => { setWebSearch(event.target.value as typeof webSearch); setConfirm(false); }}>
          <option value="">沿用 CLI 配置</option><option value="disabled">关闭检索</option><option value="cached">缓存索引</option><option value="live">实时联网</option>
        </select><small>仅覆盖下一次发送；缓存检索不是离线。实时检索可直接访问网络，不逐次弹出审批；不开放终端联网或文件写入。是否可用取决于当前模型服务。</small></label>}
        {!docked && modeControl}
        {docked && modeControl && <small className="kb-history-note">{modeNote}下次发送生效，不改变在途任务。</small>}
        {adapter === "codex-native" && selectedAdapter?.permissionRequests && canEdit && mode === "edit" && <label className="kb-run-mode"><span><input type="checkbox" checked={requestPermissions} disabled={busy} onChange={e => { setRequestPermissions(e.target.checked); setConfirm(false); }} />允许 Codex 申请额外权限（实验）</span><small>仅为本轮开放申请工具；每项文件或联网权限仍需你确认，不修改全局配置。未选择时沿用 Codex 配置。</small></label>}
        {adapter === "claude-native" && selectedAdapter?.webTools && mode !== "plan" && <label className="kb-run-mode"><span><input type="checkbox" checked={webTools} disabled={busy} onChange={e => { setWebTools(e.target.checked); setConfirm(false); }} />本轮网页检索</span><small>开启 Claude 网页搜索和读取，每次调用仍需确认；不额外开放文件写入，不保存到下一轮。是否可用取决于当前模型服务。</small></label>}
        {adapter === "hermes-native" && canEdit && <small className="kb-history-note">{hermesCanSwitch ? "切换会重新连接并核验会话；" : "Hermes 会话模式固定；如需切换只读或编辑，请新建任务。"}编辑模式的文件读取和搜索可能访问工程外，未提供系统沙箱；修改需逐次确认。</small>}
        {mode === "plan" && adapter === "opencode-native" && <small>OpenCode 原生规划：计划直接显示在对话中，本轮不连接 MCP；执行需切换工程编辑并重新确认。</small>}
        {mode === "plan" && adapter === "claude-native" && <small>Claude 原生规划：仅可更新 CLI 自身的计划文档，本轮不连接 MCP；确认计划不会自动执行。</small>}
        {verified && !(mode === "plan" && ["opencode-native", "claude-native"].includes(adapter)) && options.adapters.find(a => a.id === adapter)?.mcp && target && <TaskMcpTools key={task.id + ":" + target + ":" + adapter}
          taskId={task.id} targetId={target} adapter={adapter} client={client} selected={mcpServers} disabled={busy}
          select={ids => { setMcpServers(ids); setConfirm(false); }} />}
        </details>
        {handoff && <ContextHandoff key={JSON.stringify([task.id, handoff.id, adapter, target])} run={handoff}
          sourceAgent={options.adapters.find(item => item.id === handoff.request.adapter)?.label || handoff.request.adapter.replace(/-(native|cli)$/, "")}
          sourceProject={options.targets.find(item => item.id === handoff.request.targetId)?.label || handoff.request.targetId}
          destination={selectedAdapter?.label || adapter} continuing={!!continuing}
          disabled={busy || !!draft.pending || !!draft.submission || files.busy || mentionBusy} append={recall.reuse} />}
        {verified && target && (selectedAdapter?.commands || selectedAdapter?.nativeAgents || selectedAdapter?.skills) && <div className="kb-native-controls" role="group" aria-label="原生能力">
        {selectedAdapter?.commands && <TaskNativeCommand key={"command:" + task.id + ":" + target + ":" + adapter}
          taskId={task.id} targetId={target} adapter={adapter} client={client} selected={commandId} disabled={busy} onDismiss={dismissSlash} onQueryChange={syncSlash}
          select={(id, argumentText) => { if (id) consumeSlash(argumentText); setCommandId(id); saveDraft(client, task.id, { command: { targetId: target, adapter, id } }); setConfirm(false); }} />}
        {selectedAdapter?.nativeAgents && <TaskNativeAgent key={"agent:" + task.id + ":" + target + ":" + adapter}
          taskId={task.id} targetId={target} adapter={adapter} client={client} selected={nativeAgentId} disabled={busy || mode === "plan"}
          select={id => { setNativeAgentId(id); saveDraft(client, task.id, { nativeAgent: { targetId: target, adapter, id } }); setConfirm(false); }} />}
        {selectedAdapter?.skills && <TaskNativeSkills key={"skills:" + task.id + ":" + target + ":" + adapter}
          taskId={task.id} targetId={target} adapter={adapter} client={client} selected={skillIds} disabled={busy} onDismiss={dismissSlash} onQueryChange={syncSlash}
          select={(ids, argumentText) => { if (ids.length) consumeSlash(argumentText); setSkillIds(ids); saveDraft(client, task.id, { skills: { targetId: target, adapter, ids } }); setConfirm(false); }} />}
        </div>}
        {nativeAgentId && mode === "plan" && <small role="status">规划使用内置角色；已选角色 {nativeAgentId} 暂停使用，返回问答或编辑后恢复。</small>}
        {nativeAgentUnavailable && <small role="alert">当前连接未开放原生角色，已有选择保留；请恢复配套连接后发送。</small>}
      </>}
        {(!options?.enabled || native || !selectionValid && adapter.endsWith("-native")) && <ProjectMentionInput key={task.id} aria-label={blocked ? "下一轮草稿" : "补充需求"} data-kb-composer
          positionScope={{ owner: client, key: JSON.stringify(["execution", task.id]) }}
          placeholder={!options?.enabled ? "可以先写需求；连接就绪后由你发送…" : blocked ? "先写好下一轮需求，结束后由你发送…" : commandId ? "所选命令的参数或补充要求（可选）…" : task.nativeSource ? "向原会话补充需求，@ 引用工程文件…" : task.branchSource && !continuing ? "输入接续需求；发送后才会建立原生分支…" : continuing ? "继续补充需求，@ 引用工程文件…" : "补充本次需求（可选），@ 引用工程文件…"} value={text} maxLength={16000}
          onValueChange={value => {
            slashDraft.current = undefined; draft.setText(value); setConfirm(false);
            // A late capability response must not replace an actively edited next-turn draft with steer/queue input.
            if (blocked && current && !canSteer && nextForRun !== current.id) {
              setNextForRun(current.id); saveDraft(client, task.id, { nextForRun: current.id });
            }
          }} submit={() => void start()} recallKeyDown={recall.keyDown} sendMode={sendShortcut.mode}
          project={attachmentsSupported && options?.projectFiles && target ? { taskId: task.id, targetId: target, client } : undefined}
          canMention={attachmentsSupported && verified && !busy && !draft.pending && !files.busy && files.files.length < 8} add={files.addProjectFile}
          onPendingChange={value => { setMentionBusy(value); if (value) setConfirm(false); }} />}
      {options?.enabled ? <>
        {recall.search}
        {recall.notice}
        {reused && <div className="kb-composer-bottom" role="status"><small>已加入本轮初始输入与附件，不含后续补充 · 当前模型与权限不变 · 未发送</small>
          <button type="button" disabled={!canReuseInput} onClick={undoReusedInput}>撤销复用输入与附件</button></div>}
        {(attachmentsSupported || !!files.ids.length) && <AttachmentPicker value={files} disabled={!verified || busy || mentionBusy || !!draft.pending} addDisabled={!attachmentsSupported}
          project={attachmentsSupported && options.projectFiles ? { taskId: task.id, targetId: target, client } : undefined} />}
        {["openclaw-native", "hermes-native", "qoder-native"].includes(adapter) && attachmentsSupported && <small className="kb-history-note">单张图片不超过 6 MiB，合计不超过 16 MiB；模型不一定支持识图。</small>}
        {canCompact && <div className="kb-context-control">
          <button data-kb-compact-trigger disabled={busy || files.busy || mentionBusy} aria-expanded={compactConfirm} onClick={() => { setCompactConfirm(value => !value); setConfirm(false); }}>整理上下文</button>
          {compactConfirm && <div role="group" aria-label="确认整理上下文" onKeyDown={event => {
            if (event.key === "Escape" && !event.nativeEvent.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
              event.preventDefault(); event.stopPropagation();
              if (!event.repeat) event.currentTarget.querySelector<HTMLButtonElement>("[data-kb-operation-close]")?.click();
            }
          }}>
            <small>调用所选模型压缩当前会话，可能计费；保留看板历史，不发送未发草稿，不改变任务完成状态。</small>
            <button disabled={busy || files.busy || mentionBusy} onClick={() => void startOperation("compact")}>确认整理</button><button data-kb-operation-close disabled={busy} onClick={() => { setCompactConfirm(false); form.current?.querySelector<HTMLButtonElement>("[data-kb-compact-trigger]")?.focus({ preventScroll: true }); }}>取消</button>
          </div>}
        </div>}
        {canReview && <TaskCodeReview key={target + ":" + adapter + ":" + model + ":" + selectedEffort} disabled={busy || files.busy || mentionBusy}
          project={options.targets.find(item => item.id === target)?.label || target} model={model}
          history={options.projectHistory && typeof client.projectHistory === "function" ? { taskId: task.id, targetId: target, client } : undefined}
          branches={options.projectBranches && typeof client.projectBranches === "function" ? { taskId: task.id, targetId: target, client } : undefined}
          submit={reviewTarget => startOperation("review", reviewTarget)} />}
        <div className="kb-compose-submitbar">
        {!blocked && !directReply && <label className="kb-run-confirm"><input type="checkbox" checked={confirm} disabled={!verified || busy || !!draft.pending} onChange={e => setConfirm(e.target.checked)} />{adapter === "openclaw-native" ? "确认理解 OpenClaw 可能执行工具，其权限由自身配置决定" : mcpServers.length ? "确认连接本轮所选 MCP；工具可能访问工程外数据，每次调用由我确认" : canPlan && mode === "plan" ? "确认本轮仅规划，由我回答澄清问题，不自动执行" : canEdit && mode === "edit" ? "确认允许本轮修改所选工程；额外权限由我确认" : webTools ? "确认本轮网页工具可发送查询或访问网址；每次调用由我确认" : native ? "确认发送到本卡原生会话，仅只读；模型在本轮生效" : "确认启动独立分析任务，不修改工程文件"}{webSearch === "live" ? "，并允许本轮实时联网检索（不逐次审批）" : webSearch === "cached" ? "，并允许查询网页缓存索引" : ""}</label>}
        <div className="kb-composer-bottom"><small title={options.note}>{blocked ? "草稿保留在当前页面，切换卡片不会丢失" : !verified ? optionsLoading || runHistory.loading ? "正在核对执行状态…" : "读取未完成，请重试；不会自动发送" : adapter === "openclaw-native" ? `${sendLabel} 发送 · 权限由 OpenClaw 控制` : directReply ? `只读续聊 · ${sendLabel} 发送 · 不修改工程` : docked ? `${sendLabel} 发送 · 空输入 / 操作 · @ 文件 · ⇧⌘/Ctrl+M 模型` : options.note}</small>{recall.searchButton}{native && <SendShortcutSelect value={sendShortcut} />}<button className="kb-primary" disabled={!ready} onClick={() => void start()}>{busy ? "提交中…" : blocked ? current?.status === "unconfirmed" ? "先核验执行" : "等待本轮结束" : continuing || task.nativeSource ? "继续对话" : runs.length && !native ? "再次执行" : "启动任务"}</button></div>
        </div>
      </> : <div className="kb-composer-bottom kb-compose-submitbar"><small role="status">{optionsLoading ? "正在连接，可先编辑草稿…" : optionsError ? "连接暂不可用，草稿可继续编辑" : options?.note || "连接未就绪，草稿可继续编辑"}</small>
        <SendShortcutSelect value={sendShortcut} /><button className="kb-primary" disabled>等待连接</button></div>}
    </div>}
    {error && <p className="kb-inline-error" role="alert">{error}</p>}
    {optionsError && <div className="kb-composer-bottom"><small className={optionsLoading ? undefined : "kb-inline-error"} role={optionsLoading ? "status" : "alert"}>{optionsLoading ? "正在重新读取执行配置，草稿已保留…" : optionsError}</small>
      <button disabled={optionsLoading} onClick={() => setOptionsAttempt(value => value + 1)}>{optionsLoading ? "正在重读配置…" : "重试读取配置"}</button></div>}
    {runHistory.error && <div className="kb-composer-bottom"><small className="kb-inline-error" role="alert">{runHistory.error}</small>
      <button disabled={runHistory.loading} onClick={runHistory.retry}>{runHistory.loading ? "正在重读记录…" : "重试读取记录"}</button></div>}
  </>;
  const visibleRuns = current && !runs.some(run => run.id === current.id) ? [current, ...runs] : runs;
  const history = docked ? [...visibleRuns].reverse() : visibleRuns;
  const focusedRun = runHistory.focusedRun && !visibleRuns.some(run => run.id === runHistory.focusedRun!.id) ? runHistory.focusedRun : undefined;
  const olderControls = <div className="kb-history-pages">
    {runHistory.nextCursor && <button disabled={runHistory.loadingOlder} onClick={() => void runHistory.loadOlder()}>{runHistory.loadingOlder ? "正在读取旧轮次…" : runHistory.olderError ? "重试加载更早轮次" : "加载更早轮次"}</button>}
    {runHistory.totalRuns !== undefined && <small>已加载 {visibleRuns.length} / {Math.max(visibleRuns.length, runHistory.totalRuns)} 轮</small>}
    {runHistory.olderError && <span className="kb-inline-error" role="alert">{runHistory.olderError}</span>}
    {runHistory.note && <small role="status">{runHistory.note}</small>}
  </div>;
  const displayedRuns = focusedRun ? docked ? [focusedRun, ...history] : [...history, focusedRun] : history;
  const editorTarget = openedFile?.targetId || target;
  const terminalReady = available && optionsFresh && options?.projectTerminal && task.disposition === "active"
    && options.targets.some(item => item.id === target && item.editable);
  const terminalScope = useRef({ ready: terminalReady, target, displayedRuns, preserveReading });
  terminalScope.current = { ready: terminalReady, target, displayedRuns, preserveReading };
  const prepareTerminalCommand = useCallback<PrepareTerminalCode>((code, runId, origin) => {
    const scope = terminalScope.current;
    if (!scope.ready) return "当前终端不可用，未传入。";
    if (!runId || !scope.displayedRuns.some(run => run.id === runId && run.request.targetId === scope.target))
      return "这段代码的原工程与当前终端工程不一致，请先切换到对应工程；未传入。";
    if (!code.trim()) return "代码为空，未传入。";
    if (new TextEncoder().encode(code).length > 32768) return "代码超过终端单次32KB上限，请缩小范围；未截断、未传入。";
    scope.preserveReading?.();
    setTerminalCommand({ targetId: scope.target, command: { id: crypto.randomUUID(), text: code, origin } });
    return undefined;
  }, []);
  // Typing belongs to the composer, not the editor/diff/terminal render trees.
  // Retained tools still act on the latest committed draft and submission state.
  const toolInteractions = useRef<ToolInteractions | undefined>(undefined);
  const toolActions = useMemo<ToolInteractions>(() => ({
    feedback: (...args) => toolInteractions.current?.feedback(...args),
    code: (...args) => toolInteractions.current?.code(...args),
    terminal: (...args) => toolInteractions.current?.terminal(...args),
  }), []);
  useLayoutEffect(() => {
    toolInteractions.current = {
      feedback: value => {
        if (busy || draft.pending || draft.submission) return "消息正在提交或待核验，请处理完成后再加入反馈。";
        if (text.length + value.length + (text ? 2 : 0) > 16000) return "加入后超过 16000 字，请缩小选区或精简草稿；原内容未改变。";
        return recall.reuse(value) ? undefined : "当前无法加入草稿，反馈已保留。";
      },
      code: selection => {
        if (busy || draft.pending || draft.submission) return "消息正在提交或待核验，请处理完成后再加入代码引用。";
        const result = appendCodeQuote(text, selection, options?.targets.find(item => item.id === editorTarget)?.label || editorTarget);
        if ("error" in result) return result.error;
        draft.setText(result.text); setConfirm(false); slashDraft.current = undefined;
        if (blocked && !showNext) chooseComposer(true);
        else (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
        return undefined;
      },
      terminal: selection => {
        if (busy || draft.pending || draft.submission) return "消息正在提交或待核验，请处理完成后再引用终端输出。";
        const result = appendTerminalQuote(text, selection);
        if ("error" in result) return result.error;
        draft.setText(result.text); setConfirm(false); slashDraft.current = undefined;
        if (blocked && !showNext) chooseComposer(true);
        else (composerTarget || root.current)?.querySelector<HTMLTextAreaElement>("[data-kb-composer]")?.focus({ preventScroll: true });
        return undefined;
      },
    };
    return () => { toolInteractions.current = undefined; };
  });
  const openProjectFile = useCallback((path: string, targetId = target, line?: number) => setOpenedFile({ targetId, path, line }), [target]);
  const reviewProject = useCallback(() => {
    const button = form.current?.querySelector<HTMLButtonElement>("[data-kb-review-trigger]");
    if (button?.getAttribute("aria-expanded") === "false") button.click();
    button?.focus({ preventScroll: true }); scrollConversationTarget(button);
  }, []);
  const consumeTerminalCommand = useCallback((id: string) => setTerminalCommand(value => value?.command.id === id ? undefined : value), []);
  return <section ref={root} data-kb-execution-ready className={`kb-execution${docked ? " kb-execution-docked" : ""}`} aria-label="任务执行">
    {task.branchSource && <p className="kb-history-note">来源：{task.branchSource.title}。这是独立分支，原会话不会收到此处消息；
      {branchPosition ? (branchPosition === "before" ? "仅继承选定历史位置之前的上下文。" : "仅继承到选定历史位置的上下文。") + "不回退工程文件，历史预览仍在来源卡片。"
        : "原生上下文在首次启动时继承，历史预览仍在来源卡片。"}</p>}
    {docked ? <details className="kb-task-brief"><summary>任务需求</summary><p>{task.description || "尚未填写详细需求"}</p></details>
      : <div className="kb-task-brief"><h3>任务需求</h3><p>{task.description || "尚未填写详细需求"}</p></div>}
    <Activity mode={visible ? "visible" : "hidden"}>{docked ? composerTarget && createPortal(controls, composerTarget) : controls}</Activity>
    <Activity mode={visible ? "visible" : "hidden"}>
    {optionsFresh && options?.projectChanges && target && task.disposition === "active" && <MemoWorkspaceChanges key={task.id + ":" + target} taskId={task.id} targetId={target} client={client}
      projectLabel={options.targets.find(item => item.id === target)?.label || target}
      historyEnabled={options.projectHistory}
      commitsEnabled={options.projectCommits}
      feedback={native ? toolActions.feedback : undefined}
      indexWritable={verified && !blocked && !busy && !draft.pending && !draft.submission && options.targets.find(item => item.id === target)?.editable === true}
      openFile={options.projectEditor ? openProjectFile : undefined}
      review={canReview ? reviewProject : undefined} />}
    {openedFile && editorTarget !== target && <p className="kb-history-note">正在查看历史工程：{options?.targets.find(item => item.id === editorTarget)?.label || editorTarget}，不改变下一轮执行工程。
      <button type="button" onClick={() => setOpenedFile(undefined)}>返回当前执行工程</button></p>}
    {options?.projectEditor && editorTarget && task.disposition === "active" && <MemoProjectEditor key={task.id + ":" + editorTarget} taskId={task.id} targetId={editorTarget} client={client}
      languageEnabled={options.projectLanguage === true}
      quote={native ? toolActions.code : undefined}
      requestedPath={openedFile} disabled={!available || !optionsFresh || blocked || busy} editable={options.targets.find(item => item.id === editorTarget)?.editable === true} />}
    </Activity>
    {options?.projectTerminal && target && task.disposition === "active" && options.targets.find(item => item.id === target)?.editable &&
      <MemoTaskTerminal key={task.id + ":" + target} taskId={task.id} targetId={target} client={client} visible={visible} available={available && optionsFresh} multiple={options.projectTerminalTabs === true} onFocusComposer={onFocusComposer}
        preparedCommand={terminalCommand?.targetId === target ? terminalCommand.command : undefined}
        commandConsumed={consumeTerminalCommand}
        quote={native ? toolActions.terminal : undefined} />}
    <Activity mode={visible ? "visible" : "hidden"}>
    {docked && olderControls}
    <FileReferenceProvider taskId={task.id} client={client} onNavigate={preserveReading} onReturnNavigate={navigateReading}
      onResolved={optionsFresh && options?.projectEditor && task.disposition === "active" ? (value, focusRequest) => setOpenedFile({ ...value, focusRequest }) : undefined}>
    <PrepareTerminalCommand.Provider value={terminalReady ? prepareTerminalCommand : undefined}>
    <SubtaskContinuation.Provider value={subtaskContinuation}>
    <div className="kb-run-history">{displayedRuns.map(run => <RunRecord key={run.id} run={run} client={client} latest={run.id === (current?.id || runs[0]?.id)} composerTarget={docked && !blocked ? null : composerTarget}
      showComposer={canSteer && !showNext && task.disposition === "active"}
      attachmentsEnabled={optionsFresh && !!options?.attachments && options?.adapters.find(a => a.id === run.request.adapter)?.attachments !== false}
      queueEnabled={options?.adapters.find(a => a.id === run.request.adapter)?.queuedInput === true}
      queueLimit={options?.adapters.find(a => a.id === run.request.adapter)?.queuedInputLimit}
      withdrawEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.cancelQueuedInput === true}
      subtaskStopEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.subtaskStop === true}
      backgroundTaskRefreshEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.backgroundTaskRefresh === true}
      backgroundTerminalsEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.backgroundTerminals === true}
      backgroundTerminalsAfterTurn={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.backgroundTerminalsAfterTurn === true}
      backgroundTerminalOutputEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.backgroundTerminalOutput === true}
      fileCheckpointPreviewEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.fileCheckpointPreview === true}
      fileCheckpointRestoreEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.fileCheckpointRestore === true}
      nativeRevertEnabled={optionsFresh && options?.adapters.find(a => a.id === run.request.adapter)?.nativeRevert === true}
      backgroundAvailable={!stopping && !(stopPending && run.id === current?.id) && run.id !== focusedRun?.id && verified && options?.enabled === true && task.disposition === "active"}
      preview={run.id === focusedRun?.id}
      interactive={!stopping && !((stopPending || stoppedCurrent) && run.id === current?.id) && stoppedRun !== run.id && run.id !== focusedRun?.id && verified && options?.enabled === true && task.disposition === "active" && options.adapters.some(a => a.id === run.request.adapter)}
      onComposerReady={onComposerReady} onEnded={setStoppedRun} navigateReading={navigateReading}
      reveal={revealRun?.runId === run.id ? revealRun : undefined}
      approvalFeedback={addApprovalFeedback}
      reuseInput={canReuseInput ? reuseInput : undefined}
      branchAvailable={verified && options?.enabled === true
        && !blocked && !busy && !draft.pending && !draft.submission && task.disposition === "active"}
      revision={task.revision} changed={changed} openTask={options?.adapters.find(a => a.id === run.request.adapter)?.checkpointBranching ? openTask : undefined}
      label={options?.targets.find(t => t.id === run.request.targetId)?.label || run.request.targetId} />)}</div>
    </SubtaskContinuation.Provider>
    </PrepareTerminalCommand.Provider>
    </FileReferenceProvider>
    {!docked && olderControls}
    </Activity>
  </section>;
}
