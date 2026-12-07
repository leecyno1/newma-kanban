import { Activity, cloneElement, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { Search, Maximize2, Minimize2, X, ChevronLeft, ChevronRight, ArrowDown, ArrowLeft, ArrowRight, ArrowLeftRight, ChevronUp, ChevronDown, Download, Plus, Ellipsis } from "lucide-react";
import { matchesOpenCodeReceipt, type BoardTask, type LocalMessages, type ModelChoices, type SourceLiveView, type SourceLiveReceipt, type ReplyReceipt } from "./local-session-client";
import { TASK_LANES, TOOL_NAMES, latestReply, canOrganize, taskAttention, taskCompletionBlock, canReviewOpenCodeSource, isLegacyOpenCodeCard, isOpenCodeSourceOffline } from "./task-board-model";
import { PortableSessionDraft } from "./PortableSessionDraft";
import { DshMarkReview } from "./DshMarkReview";
import { LegacySourceReview } from "./LegacySourceReview";
import { DshTaskQuote } from "./DshTaskQuote";
import { KanbanHandoff } from "./KanbanHandoff";
import { TaskExecutionSurface } from "./TaskExecutionSurface";
import type { NextTurnActions } from "./TaskExecution";
import { FileReferenceProvider } from "./FileReferences";
import { appendCodeQuote } from "./code-quote";
import { SourceProjectFiles } from "./SourceProjectFiles";
import { StreamingConversationMarkdown } from "./ConversationMessage";
import { createSourceMessageRenderer } from "./SourceConversationMessage";
import { SourceConversationHistory } from "./SourceConversationHistory";
import { ActivityTrace, sourceTraceSteps } from "./ActivityTrace";
import { sourceMessageSearchText } from "./source-message-search";
import { conversationSearchSelection } from "./conversation-search-selection";
import { prepareConversationRenderer } from "./conversation-preload";
import { CopyText } from "./ConversationCopy";
import { TaskHistorySearch } from "./TaskHistorySearch";
import { TaskHistoryJump } from "./TaskHistoryJump";
import { hasEditorDrafts, flushEditorDrafts } from "./project-editor-drafts";
import { SessionBranch } from "./SessionBranch";
import { SessionAdoption } from "./SessionAdoption";
import { AdoptedHistory } from "./AdoptedHistory";
import { TaskQuickSwitcher } from "./TaskQuickSwitcher";
import { rememberTaskVisit } from "./task-switcher";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { useConversationReading } from "./conversation-reading";
import { revealConversationContent } from "./ConversationBody";
import { scrollWithin } from "./conversation-scroll";
import { mergeConversationGap, mergeConversationHistory } from "./conversation-history";
import type { EnsureHistoryRun } from "./task-run-history";
import { useSessionComposer } from "./session-composer";
import { captureSourceBoundary, reconcileSourceReadBack } from "./source-readback";
import { PromptRecallScope, QuoteReply, usePromptRecall, useReplyQuoteShortcut } from "./PromptRecall";
import { ConversationAttentionScope, ConversationAttentionButton, ConversationAttentionReporter, useAttentionNavigator, useAttentionLanding } from "./ConversationAttention";
import { ConversationPlanScope, ConversationPlanButton, useConversationPlanNavigator } from "./ConversationPlan";
import { useConversationOutline } from "./ConversationOutline";
import { CONVERSATION_ACTIONS, ConversationActions, type ConversationAction, type ConversationActionId, type ComposerActionRequest } from "./ConversationActions";
import { ModelPicker } from "./ModelPicker";
import { ConversationComposerFooter } from "./ConversationComposerFooter";
import { ConversationPortal, type ConversationSurfaceControl, type TaskConversationProps } from "./TaskConversation";
import { conversationAttachmentInput, requestConversationAttachments } from "./conversation-attachment-target";
import { isSendShortcut, SendShortcutSelect, useSendShortcut } from "./send-shortcut";
import { useComposerSizing } from "./composer-sizing";
import { ComposerExpandButton, useComposerExpansion } from "./ComposerExpansion";
import { useComposerPosition } from "./composer-position";
import { SourceLiveStatus } from "./SourceLiveStatus";
import { CodexLiveWatch } from "./CodexLiveWatch";
import { dismissFocusedConversationLayer } from "./conversation-layer-dismiss";
import { OriginalReplyReview } from "./OriginalReplyReview";
import { TaskConversationExport } from "./TaskConversationExport";
import { TaskProposalImport } from "./TaskProposalImport";
import { editableProposalTask } from "./task-edit-proposal";
import { TaskNewTask } from "./TaskNewTask";
import { NativeTerminalSurface } from "./NativeTerminalSurface";
import { prefersNativeConversation, setNativeConversationPreference } from "./conversation-view-preference";
import { assertLiveHistoryCursor, initialLiveHistory, mergeLiveWindow, prependLiveHistory, type LiveHistory } from "./source-live-history";
import { matchesSearchTransfer, searchTransfer, type ConversationSearchTarget } from "./conversation-search-transfer";
import { observeConversationHistory, type ConversationHistory } from "./conversation-history-reader";
import { useSearchComposition } from "./search-composition";

const messageRecords = connectionRecords<LocalMessages>();

function liveReceipt(result: SourceLiveReceipt, sid: string, requestId: string): ReplyReceipt {
  if (!matchesOpenCodeReceipt(sid, result)
      || !/^msg_[A-Za-z0-9_-]{1,250}$/.test(result.messageId)
      || !["delivered", "unconfirmed"].includes(result.status)) throw Error("原端回执与当前会话不一致，请核验");
  return { id: requestId, sessionId: sid, status: result.status, answer: "", error: "", sourceMessageId: result.messageId, sourceId: "opencode-live:" + sid };
}

type Props = TaskConversationProps & { surface: ConversationSurfaceControl; initialHistory?: ConversationHistory };
const nativeViewActions = new Set<ConversationActionId>(["new-task", "search", "input", "native-draft", "model", "native", "agent", "attach", "compact", "review", "rewind", "background", "mcp", "mode", "settings", "usage", "files", "project-search", "changes", "expand", "switch", "back", "forward", "workspace", "previous", "next", "shortcuts"]);
const commandPickerSelector = '[data-kb-native-picker-trigger]:not([data-kb-native-picker-kind="角色"]):not([data-kb-native-picker-kind="分支"])';
const nativeActionCommands: Partial<Record<ConversationActionId, readonly string[]>> = {
  compact: ["/compact", "/compress"], mcp: ["/mcp"], mode: ["/permissions"],
  settings: ["/config", "/status"], usage: ["/usage", "/context", "/status"],
  review: ["/review"], rewind: ["/rewind", "/undo"], background: ["/ps", "/tasks"],
  agent: ["/agent", "/agents"],
};

export function TaskConversationContent(props: Props) {
  const database = props.client.draftScope?.();
  const scope = JSON.stringify([database, props.task?.id]);
  return <PromptRecallScope><ConversationAttentionScope owner={props.client} scope={scope}><ConversationPlanScope owner={props.client} scope={scope}><ConversationSurface {...props} /></ConversationPlanScope></ConversationAttentionScope></PromptRecallScope>;
}

function ConversationSurface({ task: incomingTask, client, close, adjacent, changed, organize, edit, notice, writing, available: connected = true, autoFocus = true, openWorkspace, initialSearch, onInitialSearchConsumed, panelExpansion, onAttentionChange, presentation = "dialog", openTask, tasks, historyTarget, surface, initialHistory }: Props) {
  const [proposalTarget, setProposalTarget] = useState<string>();
  const proposalKey = JSON.stringify([client.draftScope?.(), incomingTask?.id]);
  const navigatePlan = useConversationPlanNavigator();
  const active = surface.active, available = connected && active;
  const [resumedSearch] = useState(() => matchesSearchTransfer(client, incomingTask, initialSearch) ? initialSearch : undefined);
  useEffect(() => { if (resumedSearch) onInitialSearchConsumed?.(); }, [resumedSearch]);
  const [acceptedTask, setAcceptedTask] = useState<BoardTask>();
  const task = incomingTask && acceptedTask?.id === incomingTask.id && acceptedTask.revision > incomingTask.revision ? acceptedTask : incomingTask;
  const navigation = surface.navigation;
  const sourceOffline = isOpenCodeSourceOffline(task);
  const preferredNativeTask = !sourceOffline && task?.sessionId && !task.nativeSource && prefersNativeConversation(client, task.id) ? task.id : undefined;
  const [nativeTask, setNativeTask] = useState<string | undefined>(preferredNativeTask);
  const [nativeVisited, setNativeVisited] = useState<string | undefined>(preferredNativeTask);
  const [nativeOwner, setNativeOwner] = useState<string>();
  const [nativeFocus, setNativeFocus] = useState<{ origin: Element | null }>();
  const chatFocus = useRef<Element | null>(undefined);
  const nativeView = !!task?.sessionId && !task.nativeSource && nativeTask === task.id;
  const nativeOwned = !!task && nativeOwner === task.id;
  useLayoutEffect(() => {
    setNativeTask(preferredNativeTask); setNativeVisited(preferredNativeTask);
  }, [client, task?.id]);
  const [adoptionHolds, setAdoptionHolds] = useState<Record<string, boolean>>({});
  const [historyScope, setHistoryScope] = useState<"runs" | "source">(resumedSearch?.scope || "runs");
  const { ime, dialog, panel, dismiss } = surface;
  const [executionComposer, setExecutionComposer] = useState<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const messageContent = useRef<HTMLDivElement>(null);
  useReplyQuoteShortcut(box, active ? task?.id : undefined);
  const composer = useRef<HTMLTextAreaElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [adoptedSearchTarget, setAdoptedSearchTarget] = useState<HTMLDivElement | null>(null);
  const adoptedPromptKey = task?.nativeSource ? JSON.stringify([task.id, task.nativeSource.historyBoundary]) : "";
  const [adoptedPrompts, setAdoptedPrompts] = useState<{ key: string; prompts: string[]; page?: Pick<LocalMessages, "sourceId" | "nextCursor"> }>();
  const rememberAdoptedPrompts = useCallback((prompts: string[], page?: Pick<LocalMessages, "sourceId" | "nextCursor">) =>
    setAdoptedPrompts({ key: adoptedPromptKey, prompts, page }), [adoptedPromptKey]);
  const closeButton = surface.closeButton;
  const cache = messageRecords(client);
  const reading = useConversationReading(client, active ? task?.id : undefined, presentation, box, messageContent);
  const { atBottom, jumpToBottom } = reading;
  const outline = useConversationOutline(client, active ? task?.id : undefined, box, reading.navigate);
  const attention = useAttentionNavigator();
  const landingRun = task?.currentRun;
  useAttentionLanding({ active, root: surface.element, before: reading.navigate, runId: landingRun?.id,
    requested: autoFocus && !nativeView && !historyTarget && !initialSearch
      && !!landingRun && ["submitting", "queued", "running"].includes(landingRun.status)
      && !!(landingRun.pendingApprovals || landingRun.unconfirmedDecisions) });
  const [received, setDetail] = useState<LocalMessages>();
  const [readErrors, setReadErrors] = useState<Record<string, string>>({});
  const [liveState, setLiveState] = useState<{ taskId: string; sessionId: string | null | undefined; view: SourceLiveView; history: LiveHistory; fresh: boolean }>();
  const liveStateRef = useRef<typeof liveState>(undefined);
  function updateLiveState(update: (previous: typeof liveState) => typeof liveState) {
    const next = update(liveStateRef.current);
    liveStateRef.current = next;
    setLiveState(next);
  }
  const [liveReset, setLiveReset] = useState(0);
  const [liveRefresh, setLiveRefresh] = useState<{ taskId: string; count: number }>();
  const [reviewLink, setReviewLink] = useState<{ client: typeof client; taskId: string; sid: string; requestId: string; receiptId?: string }>();
  const [missingReview, setMissingReview] = useState<{ client: typeof client; taskId: string; sid: string; requestId: string }>();
  const sourceComposer = useSessionComposer(client, task?.id, task?.sessionId);
  const sendShortcut = useSendShortcut(client, "enter");
  const [modelChoices, setModelChoices] = useState<{ sid: string; taskId: string; data: ModelChoices }>();
  const [modelError, setModelError] = useState("");
  const [modelAttempt, setModelAttempt] = useState(0);
  const { expanded, setExpanded } = surface;
  const canExpand = presentation === "dialog" || !!panelExpansion;
  const surfaceExpanded = presentation === "dialog" ? expanded : !!panelExpansion?.expanded;
  const { searchOpen, setSearchOpen } = surface;
  const [searchText, setSearchText] = useState<{ taskId?: string; value: string }>(() =>
    resumedSearch ? { taskId: resumedSearch.taskId, value: resumedSearch.query } : { value: "" });
  const query = searchText.taskId === task?.id ? searchText.value : "";
  // Keep the transferred identity until the user chooses another result; cached history can be replaced later.
  const pendingSearchTarget = useRef(resumedSearch?.target?.kind === "message" ? resumedSearch.target : undefined);
  const [childSearchTarget, setChildSearchTarget] = useState(resumedSearch?.target);
  const [searchRestoreNotice, setSearchRestoreNotice] = useState("");
  const resumedSearchValid = !resumedSearch || matchesSearchTransfer(client, task, resumedSearch);
  useLayoutEffect(() => {
    if (resumedSearchValid) return;
    pendingSearchTarget.current = undefined; setChildSearchTarget(undefined); setSearchRestoreNotice("");
    setSearchText({ value: "" }); setHistoryScope("runs"); setSearchOpen(false);
  }, [resumedSearchValid, setSearchOpen]);
  function setQuery(value: string) {
    if (value !== resumedSearch?.query) { pendingSearchTarget.current = undefined; setChildSearchTarget(undefined); setSearchRestoreNotice(""); }
    setSearchText({ taskId: task?.id, value });
  }
  const [matchIndex, setMatchIndex] = useState(0);
  const [searchAttempt, setSearchAttempt] = useState(0);
  const [shortcuts, setShortcuts] = useState(false);
  const [exportScope, setExportScope] = useState<string>();
  const [newTaskScope, setNewTaskScope] = useState<string>();
  const exportButton = useRef<HTMLButtonElement>(null);
  const [actionScope, setActionScope] = useState<string>();
  const [actionInitialQuery, setActionInitialQuery] = useState("");
  const actionOrigin = useRef<HTMLElement | null>(null);
  const composerActions = useRef<(ComposerActionRequest & { taskId: string }) | undefined>(undefined);
  const nextTurnActions = useRef<{ taskId: string; actions: NextTurnActions } | undefined>(undefined);
  const registerNextTurnActions = useCallback((actions: NextTurnActions | undefined) => {
    nextTurnActions.current = actions && task ? { taskId: task.id, actions } : undefined;
  }, [task?.id]);
  const actionsOpen = !!task && actionScope === task.id;
  const [switching, setSwitching] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [searchPages, setSearchPages] = useState(0);
  const [historyError, setHistoryError] = useState("");
  const historyRequest = useRef<AbortController | null>(null);
  const searchHistoryRequest = useRef<AbortController | null>(null);
  const searchHistoryDeadline = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [runHistoryLoader, setRunHistoryLoader] = useState<{ taskId: string; load: EnsureHistoryRun }>();
  const registerHistoryLoader = useCallback((load: EnsureHistoryRun | undefined) => {
    setRunHistoryLoader(load && task ? { taskId: task.id, load } : undefined);
  }, [task?.id]);
  const ensureHistoryRun = runHistoryLoader?.taskId === task?.id ? runHistoryLoader?.load : undefined;
  const selected = useRef(task?.id);
  selected.current = active ? task?.id : undefined;
  useLayoutEffect(() => {
    selected.current = active ? task?.id : undefined;
    return () => { selected.current = undefined; };
  }, [task?.id, active]);
  const sid = task?.nativeSource ? null : task?.sessionId;
  const sourceSearch = useSearchComposition(query, value => { cancelOlderSearch(); setQuery(value); }, active && searchOpen && !nativeView && !!sid);
  const selectedSession = useRef(sid);
  selectedSession.current = sid;
  const localDetail = sourceOffline ? undefined : received?.session.id === sid ? received : sid ? cache.get(sid) : undefined;
  const session = sourceOffline ? undefined : (localDetail?.session.stateObservedAt || 0) > (task?.session?.stateObservedAt || 0) ? localDetail?.session : task?.session;
  const [codexStops, setCodexStops] = useState<Record<string, { phase: "pending" | "requested" | "unknown"; error?: string }>>({});
  const codexStopFlights = useRef(new Set<string>());
  const codexStopKey = task && sid && session?.liveTurnId ? JSON.stringify([client.draftScope?.(), task.id, sid, session.liveTurnId]) : "";
  const codexStop = codexStopKey ? codexStops[codexStopKey] : undefined;
  const liveMode = !sourceOffline && !!task && task.tool === "opencode" && task.source === "session" && !task.nativeSource && !!client.sourceLiveConfigured?.();
  const live = liveMode && liveState?.taskId === task?.id && liveState.sessionId === sid ? liveState.view : undefined;
  const liveHistoryCursor = live && liveState?.history.gap ? liveState.history.bridge?.cursor : live ? liveState?.history.cursor : null;
  const liveFresh = !!live && liveState?.fresh === true;
  const liveReady = !!live && liveFresh && live.pendingDelivery === false && Array.isArray(live.unconfirmedApprovals)
    && live.unconfirmedApprovals.length === 0 && Array.isArray(live.unconfirmedQuestions) && live.unconfirmedQuestions.length === 0
    && live.status === "idle" && live.permissionsAvailable !== false && live.permissions.length === 0 && live.pendingQuestions === 0;
  const detail = useMemo<LocalMessages | undefined>(() => live && session && sid ? {
    session, messages: liveState!.history.messages, sourceId: "opencode-live:" + sid, nextCursor: null,
    historyNote: !liveFresh ? "显示上次原端快照，请刷新查看最新状态。" : liveState?.history.gap ? "原端记录存在未确认的区间。" : live.messagesTruncated && liveState?.history.cursor ? "原端快照；可加载更早对话。" : live.messagesTruncated && !live.historyCursor ? "较早记录暂不可分页，请刷新原端或在原应用中查看。" : "原端快照；点击查看原端可刷新。",
  } : localDetail, [live, liveState, liveFresh, session, sid, localDetail]);
  const ownReceipt = sourceComposer.receipt;
  const nativeReceipt = session?.lastReply;
  const receipt = task?.nativeSource ? undefined : latestReply(ownReceipt, nativeReceipt);
  const completionTask = task && session ? { ...task, session: liveMode || !receipt ? session : { ...session, lastReply: receipt } } : task;
  const completionBlock = completionTask && (taskCompletionBlock(completionTask)
    || (sourceComposer.sending || sourceComposer.request || sourceComposer.recoveryBlocked || (live && !liveReady)
      ? "请先核验原会话状态或投递结果" : undefined));
  const canInterruptCodex = !!task && !!sid && task.source === "session" && task.tool === "codex" && !task.nativeSource
    && task.disposition === "active" && session?.id === sid && session.liveCanInterrupt === true && !!session.liveTurnId
    && !nativeOwned && !nativeView && !adoptionHolds[task.id] && !sourceComposer.sending && receipt?.status !== "running" && typeof client.interruptCodexLive === "function";
  useEffect(() => { if (active && receipt && receipt !== ownReceipt) sourceComposer.observe(receipt); }, [active, receipt, ownReceipt]);
  const draft = sourceComposer.text;
  const choices = modelChoices && modelChoices.sid === sid && modelChoices.taskId === task?.id ? modelChoices.data : undefined;
  const nativeLiveReply = session?.replyMode === "steer";
  const canChoose = !nativeLiveReply && choices?.supported;
  const nextModel = session?.replyMode === "live-start" ? sourceComposer.liveStartModel : sourceComposer.model;
  const modelBlocked = !nativeLiveReply && !!nextModel.trim() && (!canChoose || (liveMode && !choices?.models.some(model => model.id === nextModel.trim())));
  const canSend = !nativeOwned && !nativeView && available && task?.disposition === "active" && !adoptionHolds[task.id] && (liveMode ? liveReady : session?.replySupported) && !!draft.trim() && !sourceComposer.sending && !sourceComposer.stopping
    && !modelBlocked && !sourceComposer.recoveryBlocked && !sourceComposer.request && !codexStop && !["running", "unconfirmed"].includes(receipt?.status || "");
  const reviewCurrentRequest = !!sourceComposer.request && !sourceComposer.sending && sourceComposer.request.transport !== "source-live";
  const missingCurrentRequest = reviewCurrentRequest && missingReview?.client === client && missingReview.taskId === task?.id
    && missingReview.sid === sid && missingReview.requestId === sourceComposer.request?.id;
  const reviewLinkRequest = reviewCurrentRequest && receipt?.status === "unconfirmed" ? sourceComposer.request?.id : undefined;
  const link = reviewLink?.client === client && reviewLink.taskId === task?.id && reviewLink.sid === sid && reviewLink.requestId === reviewLinkRequest ? reviewLink : undefined;
  const reviewSeparateReceipt = !liveMode && receipt?.status === "unconfirmed"
    && (!sourceComposer.request || !!link && link.receiptId !== receipt.id);
  useEffect(() => {
    if (!active || !task || !sid || !reviewLinkRequest) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      if (!controller.signal.aborted) {
        setReviewLink({ client, taskId: task.id, sid, requestId: reviewLinkRequest });
        controller.abort();
      }
    }, 12000);
    void (async () => {
      let receiptId: string | undefined;
      try {
        const result = await client.replyRequest(sid, reviewLinkRequest, controller.signal);
        if (result?.sessionId === sid && typeof result.id === "string" && result.id) receiptId = result.id;
      } catch { /* Without a matching receipt, offer the two identities separately. */ }
      window.clearTimeout(timer);
      if (!controller.signal.aborted) setReviewLink({ client, taskId: task.id, sid, requestId: reviewLinkRequest, receiptId });
    })();
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [client, task?.id, sid, reviewLinkRequest, active]);
  const messages = useMemo(() => detail && detail.session.id === sid ? detail.messages : [], [detail, sid]);
  const sourceTrace = useMemo(() => sourceTraceSteps(messages), [messages]);
  const liveHasTruncatedMessages = useMemo(() => !!live && !!liveState?.history.messages.some(message => message.truncated), [!!live, liveState?.history.messages]);
  const liveHasTools = useMemo(() => !!live && !!liveState?.history.messages.some(message => message.tools?.length), [!!live, liveState?.history.messages]);
  const hasReceipt = !!receipt;
  const replyHistory = useMemo(() => {
    const latest = new Map<string, number>();
    if (!hasReceipt) return latest;
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      const time = Date.parse(message.timestamp || "");
      if (!Number.isFinite(time)) continue;
      const text = message.text.trim();
      if (time > (latest.get(text) ?? -Infinity)) latest.set(text, time);
    }
    return latest;
  }, [messages, hasReceipt]);
  const replyInHistory = !!receipt?.answer && (replyHistory.get(receipt.answer.trim()) ?? -Infinity) >= Date.parse(receipt.startedAt || "");
  const pendingReadBack = useMemo(() => reconcileSourceReadBack(sourceComposer.pendingMessages, messages, detail?.sourceId,
    sourceComposer.consumedSourceMessages), [messages, detail?.sourceId, sourceComposer.pendingMessages, sourceComposer.consumedSourceMessages]);
  useEffect(() => { if (active && pendingReadBack.matched && detail) sourceComposer.readBackMessages(detail.messages, detail.sourceId); }, [pendingReadBack, detail, active]);
  const normalizedMessages = useRef(new WeakMap<LocalMessages["messages"][number], { text: string; tools: LocalMessages["messages"][number]["tools"]; normalized: string }>());
  const searchSnapshot = useMemo(() => ({ scope: JSON.stringify([task?.id, sid, detail?.sourceId]), query: searchOpen ? query : "" }),
    [task?.id, sid, detail?.sourceId, searchOpen, query]);
  const deferredSearch = useDeferredValue(searchSnapshot);
  const searchQuery = searchOpen && deferredSearch.scope === searchSnapshot.scope ? deferredSearch.query : "";
  const searchPending = searchOpen && searchQuery !== query;
  useEffect(() => {
    if (!searchOpen) normalizedMessages.current = new WeakMap();
    return () => { normalizedMessages.current = new WeakMap(); };
  }, [searchOpen, task?.id, sid]);
  const matches = useMemo(() => {
    const needle = searchOpen ? searchQuery.trim().toLocaleLowerCase() : "";
    return needle ? messages.flatMap((message, i) => {
      let cached = normalizedMessages.current.get(message);
      if (!cached || cached.text !== message.text || cached.tools !== message.tools) {
        cached = { text: message.text, tools: message.tools, normalized: sourceMessageSearchText(message) };
        normalizedMessages.current.set(message, cached);
      }
      return cached.normalized.includes(needle) ? [i] : [];
    }) : [];
  }, [messages, searchQuery, searchOpen]);
  const currentMatch = !searchPending && matches.length ? matchIndex % matches.length : -1;
  const agentLabel = task ? TOOL_NAMES[task.tool] || task.tool : "";
  const loadMessageText = useCallback((messageId: string, signal: AbortSignal, cursor?: string) => {
    if (!task?.id || !liveMode) return Promise.reject(new Error("原端正文读取未就绪"));
    return client.sourceLiveMessageText(task.id, messageId, signal, cursor);
  }, [client, task?.id, liveMode]);
  const loadToolDetail = useCallback((messageId: string, partId: string, signal: AbortSignal, window: "head" | "tail", cursor?: string) => {
    if (!task?.id) return Promise.reject(new Error("未选择任务"));
    if (liveMode) return client.sourceLiveToolDetail(task.id, messageId, partId, signal, window, cursor);
    if (sid && detail?.toolHistory) return client.historyToolDetail(sid, messageId, partId, signal, window, cursor);
    return Promise.reject(new Error('当前历史未提供工具详情'));
  }, [client, task?.id, liveMode, sid, detail?.toolHistory]);
  // Native source snapshots grow too. Use the observed session state, not only
  // OpenCode's live endpoint, and keep the streaming renderer through completion.
  const sourceStreaming = liveMode ? !!live && ["busy", "retry"].includes(live.status) : session?.status === "running";
  const sourceStreamingIndex = sourceStreaming && messages.at(-1)?.role === "assistant" ? messages.length - 1 : -1;
  const renderSourceMessage = useMemo(() => createSourceMessageRenderer({ sourceId: detail?.sourceId, agentLabel,
    taskId: task?.id, sid, fileTargetId: live?.fileTargetId, live: !!live, historyTools: detail?.toolHistory, loadToolDetail, loadText: loadMessageText }),
  [detail?.sourceId, agentLabel, task?.id, sid, live?.fileTargetId, !!live, detail?.toolHistory, loadToolDetail, loadMessageText]);
  // Composer edits and status-only updates must not walk the entire history.
  const messageListBase = useMemo(() => {
    const highlighted = new Set(searchOpen ? matches : []);
    return renderSourceMessage(messages, searchQuery, highlighted, sourceStreamingIndex);
  }, [messages, renderSourceMessage, searchOpen, matches, searchQuery, sourceStreamingIndex]);
  const messageList = useMemo(() => {
    const activeIndex = searchOpen && currentMatch >= 0 ? matches[currentMatch] : undefined;
    if (activeIndex === undefined || !messageListBase[activeIndex]) return messageListBase;
    const list = messageListBase.slice();
    // Materialize nearby heights before positioning a far-away search hit.
    for (let i = Math.max(0, activeIndex - 3); i <= Math.min(list.length - 1, activeIndex + 3); i++)
      list[i] = cloneElement(list[i]!, { deferLayout: false, ...(i === activeIndex ? { active: true } : {}) });
    return list;
  }, [messageListBase, searchOpen, matches, currentMatch]);
  const matchedMessage = currentMatch >= 0 ? messages[matches[currentMatch]!] : undefined;
  const matchKey = matchedMessage?.id || (matchedMessage ? String(matches[currentMatch]) + matchedMessage.timestamp : "");
  const searchState = useRef({ query, matchId: matchedMessage?.id });
  searchState.current = { query, matchId: matchedMessage?.id };
  useEffect(() => {
    setHistoryLoading(false); setHistoryError("");
    return () => {
      historyRequest.current?.abort(); historyRequest.current = null; searchHistoryRequest.current = null;
      clearTimeout(searchHistoryDeadline.current); searchHistoryDeadline.current = undefined;
    };
  }, [task?.id, sid, nativeView, active]);
  useEffect(() => { if (active && task && !nativeView) prepareConversationRenderer(task); }, [task?.id, nativeView, active]);
  useEffect(() => { if (active && task) rememberTaskVisit(client, task.id); }, [client, task?.id, active]);
  useEffect(() => {
    if (active) return;
    setSwitching(false); setActionScope(undefined); setExportScope(undefined); setNewTaskScope(undefined);
    composerActions.current?.dismiss(); composerActions.current = undefined;
  }, [active]);
  useEffect(() => { setSwitching(false); setHistoryScope(resumedSearch?.scope || "runs"); setActionScope(undefined); setExportScope(undefined); setNewTaskScope(undefined);
    composerActions.current?.dismiss(); composerActions.current = undefined;
    setSearchText(resumedSearch ? { taskId: resumedSearch.taskId, value: resumedSearch.query } : { value: "" });
  }, [task?.id, client]);
  useEffect(() => {
    const flush = () => flushEditorDrafts(client);
    const leave = (event: BeforeUnloadEvent) => { flush(); if (hasEditorDrafts(client)) { event.preventDefault(); event.returnValue = ""; } };
    window.addEventListener("beforeunload", leave); window.addEventListener("pagehide", flush);
    return () => { flush(); window.removeEventListener("beforeunload", leave); window.removeEventListener("pagehide", flush); };
  }, [client]);

  const focusComposer = useCallback(() => {
    if (!active) return;
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    if (nativeView) { setNativeFocus({ origin: document.activeElement }); return; }
    const focus = () => {
      const input = composer.current || surface?.querySelector<HTMLTextAreaElement>("[data-kb-composer]");
      (input && !input.disabled ? input : closeButton.current)?.focus({ preventScroll: true });
    };
    const readerExit = surface?.querySelector<HTMLButtonElement>("[data-kb-reader-exit]");
    if (!readerExit) { focus(); return; }
    // The reader hides the composer. Reveal it before applying the user's
    // explicit input shortcut; reopening a conversation takes a separate path.
    const origin = document.activeElement;
    readerExit.click();
    requestAnimationFrame(() => {
      if (selected.current !== task?.id || !surface?.isConnected || surface.querySelector("[data-kb-reader-exit]")) return;
      if (document.activeElement === origin || document.activeElement === readerExit || document.activeElement === document.body) focus();
    });
  }, [presentation, nativeView, active, task?.id]);
  useLayoutEffect(() => {
    if (nativeView || !active || chatFocus.current === undefined) return;
    const origin = chatFocus.current; chatFocus.current = undefined;
    if (document.activeElement === origin) focusComposer();
  }, [nativeView, active, focusComposer]);
  const composerReady = useCallback(() => {
    // Async config must not steal focus from a control the user already selected.
    if (autoFocus && (document.activeElement === closeButton.current || document.activeElement === document.body)) focusComposer();
  }, [focusComposer, autoFocus]);
  const promptHistory = useMemo(() => (liveMode ? live ? liveState!.history.messages : [] : messages)
    .filter(message => message.role === "user" && !("truncated" in message && message.truncated)).map(message => message.text).reverse(), [liveMode, !!live, liveState?.history.messages, messages]);
  const earlierPrompts = useMemo(() => {
    if (liveMode) {
      if (!task || !sid || !live || !liveFresh || !liveState || liveState.history.gap || !liveState.history.cursor) return;
      const id = task.id, targetId = live.fileTargetId, history = liveState.history, seen = new Set(history.seen);
      const currentSource = () => {
        const current = liveStateRef.current;
        if (selected.current !== id || selectedSession.current !== sid || current?.taskId !== id || current.sessionId !== sid
          || current.view.fileTargetId !== targetId || current.history.gap) throw Error("原记录已变更，请重新载入对话后搜索");
      };
      return { cursor: history.cursor!, label: "加载更早原端需求", load: async (cursor: string, signal: AbortSignal) => {
        currentSource();
        const page = await client.sourceLiveHistory(id, cursor, signal);
        if (signal.aborted) throw Error("搜索已取消");
        currentSource();
        assertLiveHistoryCursor({ ...history, seen: [...seen] }, cursor, page.nextCursor);
        seen.add(cursor);
        return { history: page.messages.filter(message => message.role === "user" && !message.truncated).map(message => message.text).reverse(), nextCursor: page.nextCursor };
      } };
    }
    return sid && detail?.nextCursor && !detail.historyGap ? { cursor: detail.nextCursor, label: "加载更早原会话需求", load: async (cursor: string, signal: AbortSignal) => {
      const page = await client.messages(sid, signal, cursor);
      if (page.session.id !== sid || page.sourceId !== detail.sourceId) throw Error("原记录已变更，请重新载入对话后搜索");
      return { history: page.messages.filter(message => message.role === "user").map(message => message.text).reverse(), nextCursor: page.nextCursor };
    } } : undefined;
  }, [liveMode, task?.id, sid, live, liveFresh, liveState?.history, detail, client]);
  const recall = usePromptRecall({ scope: JSON.stringify([task?.id || "", sid, liveMode ? ["live", live?.fileTargetId, !!liveState?.history.gap] : "static"]), value: draft, history: promptHistory, searchableHistory: true,
    earlierPrompts,
    enabled: active && !nativeView && !!sid && task?.disposition === "active" && !sourceComposer.request && !sourceComposer.sending,
    setValue: text => sourceComposer.update({ text }), focus: focusComposer });
  function modelPicker() {
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    if (nativeView) {
      const terminal = surface?.querySelector('.kb-agent-terminal [data-kb-terminal-view]');
      return terminal ? !terminal.dispatchEvent(new Event("kb:terminal-model", { cancelable: true })) : false;
    }
    const input = surface?.querySelector<HTMLInputElement>('[aria-label="执行模型"], [aria-label="本次回复模型"]');
    if (!input || input.disabled) return false;
    const settings = input.closest("details"); if (settings) settings.open = true;
    input.focus({ preventScroll: true }); input.select();
    return true;
  }
  function openSearch() {
    if (nativeView) {
      (presentation === "dialog" ? dialog.current : panel.current)?.querySelector('.kb-agent-terminal [data-kb-terminal-view]')?.dispatchEvent(new Event("kb:terminal-search"));
      return;
    }
    const selected = conversationSearchSelection(box.current);
    if (selected) {
      cancelOlderSearch(); setQuery(selected.text); setMatchIndex(0);
      if (task?.nativeSource) setHistoryScope(selected.adopted ? "source" : "runs");
    }
    setSearchOpen(true);
  }
  function openSplit() {
    if (!openWorkspace) return false;
    let target: ConversationSearchTarget | undefined;
    if (task && searchOpen && !nativeView) {
      if (query.trim() && (sid || task.nativeSource && historyScope === "source") && !searchPending) {
        const selected = box.current?.querySelector<HTMLElement>(".kb-search-current[data-kb-message-key]");
        if (selected?.dataset.kbMessageKey) target = { kind: "message", key: selected.dataset.kbMessageKey };
      } else if (query.trim() && !sid && (!task.nativeSource || historyScope === "runs")) {
        const selected = box.current?.querySelector<HTMLElement>(".kb-history-current[data-kb-history-anchor]");
        const runId = selected?.closest<HTMLElement>("[data-kb-run]")?.dataset.kbRun;
        if (runId && selected?.dataset.kbHistoryAnchor) target = { kind: "run", runId, anchor: selected.dataset.kbHistoryAnchor };
      }
      openWorkspace(searchTransfer(client, task, query, historyScope, target));
    } else openWorkspace();
    return true;
  }
  function returnToReading() {
    const restored = reading.returnToReading();
    if (restored) box.current?.focus({ preventScroll: true });
    return restored;
  }
  function stepMatch(delta: number) {
    if (searchPending || !matches.length) return;
    pendingSearchTarget.current = undefined; setSearchRestoreNotice("");
    setMatchIndex(index => (index + delta + matches.length) % matches.length);
    setSearchAttempt(value => value + 1);
  }
  function cancelOlderSearch() {
    const controller = searchHistoryRequest.current;
    if (!controller) return;
    controller.abort(); searchHistoryRequest.current = null;
    clearTimeout(searchHistoryDeadline.current); searchHistoryDeadline.current = undefined;
    if (historyRequest.current === controller) { historyRequest.current = null; setHistoryLoading(false); }
  }
  function closeActions(cancelled = true, restoreFocus = true) {
    if (cancelled) composerActions.current?.dismiss();
    composerActions.current = undefined;
    setActionScope(undefined);
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    if (restoreFocus && actionOrigin.current?.isConnected && surface?.contains(actionOrigin.current)
      && (document.activeElement?.closest(".kb-conversation-actions") || document.activeElement === document.body)) {
      actionOrigin.current.focus({ preventScroll: true });
    }
  }
  function toggleActions() {
    if (actionsOpen) { closeActions(); return; }
    actionOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    reading.pause();
    setActionInitialQuery("");
    setActionScope(task?.id);
  }
  function openComposerActions(request: ComposerActionRequest) {
    if (!task) return;
    composerActions.current = { ...request, taskId: task.id };
    actionOrigin.current = request.input;
    reading.pause(); setActionInitialQuery("/"); setActionScope(task.id);
  }
  function latestCopyButton() {
    const answers = box.current?.querySelectorAll<HTMLElement>(".kb-message.assistant") || [];
    for (let i = answers.length - 1; i >= 0; i--) {
      const answer = answers[i]!;
      if (answer.closest("details:not([open])")) continue;
      const button = answer.querySelector<HTMLButtonElement>('button[aria-label="复制回复"], button[aria-label="复制回复末尾"], button[aria-label="复制消息"]');
      if (button && !button.disabled) return button;
    }
    return null;
  }
  function attachmentInput() {
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    return conversationAttachmentInput(nativeView ? surface?.querySelector(".kb-agent-terminal") || null : executionComposer);
  }
  function nativeActionCommand(id: ConversationActionId) {
    const spellings = nativeActionCommands[id];
    if (!spellings) return undefined;
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    const picker = surface?.querySelector<HTMLSelectElement>('.kb-agent-terminal [data-kb-native-command-picker]');
    const options = Array.from(picker?.options || []);
    const option = spellings.map(text => options.find(item => item.value === text)).find(Boolean);
    return picker && option ? { picker, text: option.value, title: option.text } : undefined;
  }
  function readActions(): ConversationAction[] {
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    const enabled = (root: Element | null, selector: string) => !!root?.querySelector(selector + ":not(:disabled)");
    const hasPrompts = outline.hasEntries();
    const prepared = active && nextTurnActions.current?.taskId === task?.id ? nextTurnActions.current?.actions.available : undefined;
    const ready: Record<ConversationActionId, boolean> = {
      "new-task": !!openTask && available && !writing && typeof client.createTask === "function" && typeof client.task === "function",
      search: true, outline: true, shortcuts: true, latest: true, "return-reading": reading.canReturn,
      "prompt-previous": hasPrompts, "prompt-next": hasPrompts,
      "prompt-search": enabled(surface, "[data-kb-prompt-history-trigger]"),
      attention: !!surface?.querySelector(".kb-attention-jump"),
      progress: !!surface?.querySelector(".kb-plan-jump"),
      model: !!surface?.querySelector('[aria-label="执行模型"]:not(:disabled), [aria-label="本次回复模型"]:not(:disabled)') || !!prepared?.includes("model"),
      attach: !!attachmentInput(),
      native: enabled(executionComposer, commandPickerSelector) || !!prepared?.includes("native"),
      agent: enabled(executionComposer, "[data-kb-native-agent-trigger]") || !!prepared?.includes("agent"),
      compact: enabled(executionComposer, "[data-kb-compact-trigger]"),
      review: enabled(executionComposer, "[data-kb-review-trigger]"),
      rewind: enabled(box.current, "[data-kb-file-checkpoint-trigger], [data-kb-native-revert-trigger]"),
      mcp: !!executionComposer?.querySelector(".kb-mcp-tools") || !!prepared?.includes("mcp"),
      mode: enabled(executionComposer, '[aria-label="执行模式"]') || !!prepared?.includes("mode"),
      usage: !!box.current?.querySelector(".kb-run-usage:not(.kb-run-limits)"),
      limits: !!box.current?.querySelector(".kb-run-limits"),
      handoff: enabled(executionComposer, "[data-kb-handoff-trigger]"),
      export: typeof client.exportTaskHistory === "function",
      settings: !!executionComposer?.querySelector("[data-kb-execution-settings]") || !!prepared?.includes("settings"),
      files: !!box.current?.querySelector("[data-kb-project-editor], [data-kb-source-files]"),
      "project-search": !!box.current?.querySelector("[data-kb-project-editor], [data-kb-source-search]"),
      changes: !!box.current?.querySelector("[data-kb-workspace-changes]"),
      terminal: !!box.current?.querySelector("[data-kb-terminal]"),
      background: enabled(box.current, "[data-kb-background-trigger]"),
      switch: !!openTask, back: !!openTask && !!navigation.back, forward: !!openTask && !!navigation.forward,
      workspace: !!openWorkspace, previous: !!adjacent, next: !!adjacent,
      input: !!surface?.querySelector('textarea[data-kb-composer]:not(:disabled), textarea[aria-label="补充需求"]:not(:disabled)'),
      "native-draft": nativeView && !!surface?.querySelector('.kb-agent-terminal [data-kb-native-draft-trigger]:not(:disabled)'),
      "copy-answer": !!latestCopyButton(),
      expand: canExpand,
    };
    if (nativeView) {
      ready.changes = !!surface?.querySelector('.kb-agent-terminal [data-kb-workspace-changes]');
      ready.files = !!surface?.querySelector('.kb-agent-terminal [data-kb-source-files]');
      ready["project-search"] = !!surface?.querySelector('.kb-agent-terminal [data-kb-source-search]');
      ready.search = !!surface?.querySelector('.kb-agent-terminal [data-kb-terminal-view]');
      ready.input = !!surface?.querySelector('.kb-agent-terminal [data-kb-terminal-view][data-input-ready="true"]');
      ready.native = !!surface?.querySelector('.kb-agent-terminal [data-kb-native-command-picker]:not(:disabled)');
      ready.model = !!surface?.querySelector('.kb-agent-terminal [data-kb-native-command-picker][data-kb-native-model="true"]:not(:disabled)');
    }
    return CONVERSATION_ACTIONS.filter(action => nativeView ? nativeViewActions.has(action.id)
      && (!nativeActionCommands[action.id] || !!nativeActionCommand(action.id)) : action.id !== "native-draft").map(action => {
      const command = nativeView ? nativeActionCommand(action.id) : undefined;
      return { ...action, available: command ? !command.picker.disabled : ready[action.id],
      ...(command ? { title: command.title + " · 填入预览", keys: "", nativeCommand: command.text }
        : action.id === "agent" ? { acceptsNativeQuery: !nativeView }
        : !nativeView && action.id === "rewind" && box.current?.querySelector("[data-kb-native-revert-trigger]")
          ? { title: box.current?.querySelector('[data-kb-native-revert-kind="history"]') ? "撤回此轮上下文 · 不改文件" : "撤销／恢复此轮 · 预览与确认", keys: "/undo" }
        : nativeView && action.id === "new-task" ? { title: "新建独立待办 · 不切换原 CLI", keys: "" }
        : nativeView && action.id === "search" ? { title: "搜索原生终端输出", keys: "⌘F / Ctrl+Shift+F" }
        : nativeView && action.id === "input" ? { title: "返回原生终端输入" }
        : nativeView && action.id === "model" ? { title: "模型与推理 · 原生 CLI 命令预览", keys: "⌘⇧M",
          nativeCommand: Array.from(surface?.querySelector<HTMLSelectElement>('[data-kb-native-command-picker]')?.options || []).find(option => option.value === "/model" || option.value === "/models")?.value }
        : nativeView && action.id === "attach" ? { title: "添加原生 CLI 附件 · 暂存文件", keys: "⌘⇧A" }
        : nativeView && action.id === "files" ? { title: "打开原工程文件 · 只读", keys: "⌘P" }
        : nativeView && action.id === "project-search" ? { title: "搜索原工程内容 · 只读", keys: "⌘⇧F" }
        : nativeView && action.id === "changes" ? { title: "查看原工程改动 · 只读", keys: "⌘⇧D" }
        : nativeView && action.id === "expand" ? { title: "放大或还原原生窗口", keys: "⌘⇧Enter" }
        : nativeView && action.id === "shortcuts" ? { title: "查看原生 CLI 快捷键", keys: "" }
        : nativeView && action.id === "native" ? { title: "查看原生 CLI 功能", keys: "⌘⇧P", acceptsNativeQuery: false,
          nativeCommands: Array.from(surface?.querySelector<HTMLSelectElement>('[data-kb-native-command-picker]')?.options || [])
            .filter(option => option.value).map(option => ({ text: option.value, title: option.text })) } : {}),
      reason: command ? "当前原生终端尚不可输入，请等待连接或核验状态"
        : action.id === "attention" ? "暂无已加载的待处理事项" : action.id === "expand" ? "当前使用宿主右侧面板"
        : action.id === "return-reading" ? "阅读历史后点击回到最新，即可保留返回位置"
        : action.id === "back" || action.id === "forward" ? "暂无此方向的已访问任务"
        : action.id === "workspace" ? "当前视图未提供分屏入口"
        : action.id === "previous" || action.id === "next" ? "当前视图未提供顺序切换"
        : action.id === "agent" ? "当前 Agent 未开放角色，或规划/执行期间暂不可选择" : undefined };
    });
  }
  function performAction(id: ConversationActionId, reveal = false, nativeQuery?: string, prepared = false): boolean {
    const next = nextTurnActions.current;
    if (!nativeView && !prepared && active && next?.taskId === task?.id && next?.actions.available.includes(id)) {
      const taskId = task?.id;
      next.actions.prepare(() => { if (selected.current === taskId) performAction(id, reveal, nativeQuery, true); });
      return true;
    }
    if (!active) return false;
    if (nativeView && !nativeViewActions.has(id)) return false;
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    if (id === "progress") return navigatePlan?.(reading.navigate) || false;
    if (nativeView && nativeActionCommands[id]) {
      const command = nativeActionCommand(id), terminal = command?.picker.closest("[data-kb-terminal-view]");
      return !!command && !command.picker.disabled && !!terminal
        && !terminal.dispatchEvent(new CustomEvent("kb:terminal-command", { detail: command.text, cancelable: true }));
    }
    if (id === "new-task") { if (!readActions().find(action => action.id === id)?.available) return false; setNewTaskScope(task?.id); return true; }
    if (id === "search") { openSearch(); if (!nativeView) searchInput.current?.focus(); return true; }
    if (id === "outline") {
      if (reveal && outline.opened) surface?.querySelector<HTMLInputElement>('[aria-label="筛选提问目录"]')?.focus({ preventScroll: true });
      else outline.toggle();
      return true;
    }
    if (id === "prompt-previous" || id === "prompt-next") return outline.move(id === "prompt-previous" ? -1 : 1);
    if (id === "prompt-search") {
      const trigger = surface?.querySelector<HTMLButtonElement>("[data-kb-prompt-history-trigger]:not(:disabled)");
      if (!trigger) return false;
      trigger.click(); return true;
    }
    if (id === "attention") return !!attention?.(reading.navigate);
    if (id === "input") { focusComposer(); return true; }
    if (id === "native-draft") {
      const terminal = nativeView && surface?.querySelector('.kb-agent-terminal [data-kb-terminal-view]');
      return !!terminal && !terminal.dispatchEvent(new Event("kb:terminal-draft", { cancelable: true }));
    }
    if (id === "export") { setExportScope(task?.id); return true; }
    if (id === "copy-answer") {
      const button = latestCopyButton();
      if (!button) return false;
      reading.pause(); scrollWithin(box.current, button); button.focus({ preventScroll: true }); button.click(); return true;
    }
    if (id === "model") return modelPicker();
    if (id === "agent") {
      const picker = executionComposer?.querySelector<HTMLButtonElement>("[data-kb-native-agent-trigger]:not(:disabled)");
      if (!picker) return false;
      const catalog = picker.closest(".kb-native-picker");
      if (nativeQuery !== undefined) catalog?.dispatchEvent(new CustomEvent("kb:native-agent-search", { detail: nativeQuery }));
      else if (picker.getAttribute("aria-expanded") !== "true") picker.click();
      else catalog?.querySelector<HTMLInputElement>('[role="combobox"]')?.focus({ preventScroll: true });
      return true;
    }
    if (id === "attach") {
      const input = attachmentInput();
      if (!input) return false;
      input.click(); return true;
    }
    if (["compact", "review", "rewind", "handoff", "mode", "mcp", "usage", "limits", "background"].includes(id)) {
      const selectors = { compact: "[data-kb-compact-trigger]", review: "[data-kb-review-trigger]", handoff: "[data-kb-handoff-trigger]",
        mode: '[aria-label="执行模式"]', mcp: ".kb-mcp-tools", usage: ".kb-run-usage:not(.kb-run-limits)", limits: ".kb-run-limits", background: "[data-kb-background-trigger]", rewind: "[data-kb-file-checkpoint-trigger], [data-kb-native-revert-trigger]" };
      const selector = selectors[id as keyof typeof selectors];
      const inHistory = id === "usage" || id === "limits" || id === "background" || id === "rewind";
      const elements = (inHistory ? box.current : executionComposer)?.querySelectorAll<HTMLElement>(selector);
      const element = elements?.[elements.length - 1];
      if (!element || element.matches(":disabled")) return false;
      // Reveal only the existing control; never choose a mode or confirm an operation.
      for (let parent = element.parentElement; parent && surface?.contains(parent); parent = parent.parentElement)
        if (parent instanceof HTMLDetailsElement) parent.open = true;
      reading.pause();
      if (element instanceof HTMLDetailsElement) {
        element.open = true;
        element.querySelector("summary")?.focus({ preventScroll: true });
      } else {
        if (element instanceof HTMLButtonElement && element.getAttribute("aria-expanded") !== "true") element.click();
        element.focus({ preventScroll: true });
      }
      scrollWithin(inHistory ? box.current : executionComposer, element); return true;
    }
    if (id === "latest") { jumpToBottom(); focusComposer(); return true; }
    if (id === "return-reading") return returnToReading();
    if (id === "switch") { if (!openTask) return false; setSwitching(true); return true; }
    if (id === "workspace") return openSplit();
    if (id === "previous" || id === "next") { if (!adjacent) return false; adjacent(id === "previous" ? -1 : 1); return true; }
    if (id === "back" || id === "forward") return navigation.move(id === "back" ? -1 : 1);
    if (id === "expand") {
      if (presentation === "dialog") setExpanded(value => !value);
      else if (panelExpansion) panelExpansion.toggle();
      else return false;
      return true;
    }
    if (id === "shortcuts") { setShortcuts(true); return true; }
    if (id === "native") {
      if (nativeView) {
        const picker = surface?.querySelector<HTMLSelectElement>('.kb-agent-terminal [data-kb-native-command-picker]:not(:disabled)');
        if (!picker) return false;
        if (nativeQuery !== undefined) {
          if (!Array.from(picker.options).some(option => option.value === nativeQuery)) return false;
          const terminal = picker.closest("[data-kb-terminal-view]");
          return !!terminal && !terminal.dispatchEvent(new CustomEvent("kb:terminal-command", { detail: nativeQuery, cancelable: true }));
        }
        if (!actionsOpen) actionOrigin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        reading.pause(); setActionInitialQuery("/"); setActionScope(task?.id); return true;
      }
      const picker = executionComposer?.querySelector<HTMLButtonElement>(commandPickerSelector + ":not(:disabled)");
      if (!picker || picker.disabled) return false;
      if (nativeQuery !== undefined) picker.closest(".kb-native-picker")?.dispatchEvent(new CustomEvent("kb:native-picker-search", { detail: nativeQuery }));
      else if (picker.getAttribute("aria-expanded") !== "true") picker.click();
      else picker.closest(".kb-native-picker")?.querySelector<HTMLInputElement>('[role="combobox"]')?.focus({ preventScroll: true });
      return true;
    }
    if (id === "files" || id === "project-search") {
      const root = nativeView ? surface?.querySelector<HTMLElement>(".kb-agent-terminal") : box.current;
      const editor = root?.querySelector<HTMLElement>(id === "files" ? "[data-kb-project-editor], [data-kb-source-files]" : "[data-kb-project-editor], [data-kb-source-search]");
      if (!editor) return false;
      reading.pause(); editor.dispatchEvent(new Event(id === "files" ? "kb:project-files" : "kb:project-search"));
      scrollWithin(root || null, editor); return true;
    }
    const changesRoot = nativeView ? surface?.querySelector<HTMLElement>(".kb-agent-terminal") : box.current;
    const details = id === "settings" ? executionComposer?.querySelector<HTMLDetailsElement>("[data-kb-execution-settings]")
      : changesRoot?.querySelector<HTMLDetailsElement>(id === "terminal" ? "[data-kb-terminal]" : "[data-kb-workspace-changes]");
    if (!details) return false;
    reading.pause();
    if (nativeView && id === "changes") {
      if (details.dispatchEvent(new CustomEvent("kb:project-changes", { detail: { reveal }, cancelable: true }))) return false;
    } else details.open = reveal || !details.open;
    scrollWithin(changesRoot || null, details.querySelector<HTMLElement>("summary") || details);
    details.querySelector("summary")?.focus({ preventScroll: true }); return true;
  }
  function chooseAction(id: ConversationActionId, nativeQuery?: string) {
    if (!readActions().find(action => action.id === id)?.available) return false;
    const previousFocus = document.activeElement;
    if (nativeView && (nativeQuery !== undefined || nativeActionCommands[id] || id === "model" || id === "native-draft" || id === "input" || id === "search")) {
      // Native previews, drafts and search return to the initiating control,
      // not a palette field that is about to be removed.
      if (actionOrigin.current?.isConnected) actionOrigin.current.focus({ preventScroll: true });
    }
    if (!performAction(id, true, nativeQuery)) {
      if (nativeView && previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true });
      return false;
    }
    // The native-functions entry narrows this same palette; do not close it
    // or replace the original terminal/editor return-focus target.
    if (nativeView && id === "native" && nativeQuery === undefined) return true;
    composerActions.current?.select(id, nativeQuery);
    closeActions(false, !["prompt-previous", "prompt-next", "attention", "progress", "return-reading"].includes(id)); return true;
  }
  function dismissLayer() {
    if (!task) return;
    const surface = presentation === "dialog" ? dialog.current : panel.current;
    // Browser close requests do not necessarily arrive as a bubbling Escape key.
    const switcherClose = surface?.querySelector<HTMLButtonElement>('[aria-label="关闭快速切换"]');
    const nativeClose = surface?.querySelector<HTMLButtonElement>("[data-kb-native-picker-close]");
    const modelClose = surface?.querySelector<HTMLButtonElement>("[data-kb-model-picker-close]");
    const fileClose = surface?.querySelector<HTMLButtonElement>("[data-kb-file-picker-close]");
    const mcpClose = surface?.querySelector<HTMLButtonElement>("[data-kb-mcp-close]");
    const focusedChildLayer = surface?.contains(document.activeElement) ? document.activeElement?.closest("[data-kb-child-layer]") : null;
    const childLayerClose = focusedChildLayer?.querySelector<HTMLButtonElement>("[data-kb-child-layer-close]")
      || (!actionsOpen && !outline.opened && !searchOpen && !shortcuts
        ? Array.from(surface?.querySelectorAll<HTMLButtonElement>("[data-kb-child-layer-close]") || []).at(-1) : undefined);
    const operationClose = surface?.contains(document.activeElement)
      ? document.activeElement?.closest(".kb-context-control")?.querySelector<HTMLButtonElement>("[data-kb-operation-close]:not(:disabled)") : null;
    const diffClose = surface?.contains(document.activeElement)
      ? document.activeElement?.closest(".kb-code-diff")?.querySelector<HTMLButtonElement>("[data-kb-diff-feedback-close]") : null;
    const referenceClose = surface?.contains(document.activeElement)
      ? document.activeElement?.closest(".kb-reference-preview")?.querySelector<HTMLButtonElement>("[data-kb-reference-preview-close]") : null;
    if (switcherClose) switcherClose.click();
    else if (nativeClose) nativeClose.click();
    else if (modelClose) modelClose.click();
    else if (fileClose) fileClose.click();
    else if (dismissFocusedConversationLayer(surface)) { /* The focused child owns this close request. */ }
    else if (referenceClose) referenceClose.click();
    else if (diffClose) diffClose.click();
    else if (operationClose) operationClose.click();
    else if (childLayerClose) childLayerClose.click();
    else if (actionsOpen) closeActions();
    else if (outline.opened) outline.close();
    else if (searchOpen) { cancelOlderSearch(); setSearchOpen(false); setQuery(""); focusComposer(); }
    else if (shortcuts) { setShortcuts(false); focusComposer(); }
    else if (mcpClose) mcpClose.click();
    else if (surface?.querySelector<HTMLButtonElement>('[data-kb-source-settings-toggle="open"]')) {
      surface.querySelector<HTMLButtonElement>('[data-kb-source-settings-toggle="open"]')!.click();
    }
    else if (executionComposer?.querySelector<HTMLDetailsElement>("[data-kb-execution-settings][open]")) {
      executionComposer.querySelector<HTMLDetailsElement>("[data-kb-execution-settings]")!.open = false; focusComposer();
    }
    else if (panelExpansion?.expanded) panelExpansion.toggle();
    else dismiss();
  }
  function keyDown(event: KeyboardEvent) {
    if (!active) return;
    if (event.defaultPrevented || ime.isComposingKey(event)) return;
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey && composer.current === event.target
      && !composer.current.disabled && composer.current.value === "") {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) {
        let text = "/";
        sourceComposer.update({ text });
        openComposerActions({ input: composer.current, changeQuery: query => {
          if (sourceComposer.currentText() !== text) return;
          text = "/" + query.replace(/^\//, ""); sourceComposer.update({ text });
        }, select: () => { sourceComposer.clearDraft(text); }, dismiss: () => {} });
      }
      return;
    }
    const editing = event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], .kb-code-editor, .kb-terminal-screen');
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ["ArrowUp", "ArrowDown"].includes(event.key)
      && !editing && !actionsOpen && !outline.opened && !switching) {
      if (event.repeat ? outline.hasEntries() : outline.move(event.key === "ArrowUp" ? -1 : 1)) { event.preventDefault(); event.stopPropagation(); }
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && ["ArrowLeft", "ArrowRight"].includes(event.key) && !editing) {
      const destination = event.key === "ArrowLeft" ? navigation.back : navigation.forward;
      if (openTask && (destination || event.repeat)) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) navigation.move(event.key === "ArrowLeft" ? -1 : 1);
      }
      return;
    }
    // Alt/AltGraph and combined platform modifiers belong to the OS or editor.
    if (event.altKey || (event.ctrlKey && event.metaKey)) return;
    const command = event.metaKey || event.ctrlKey;
    if (command && !event.shiftKey && event.key === "."
      && !(event.target instanceof Element && event.target.closest(".kb-code-editor, .kb-terminal-screen"))) {
      const surface = presentation === "dialog" ? dialog.current : panel.current;
      const stop = surface?.querySelector<HTMLButtonElement>("button[data-kb-stop-current]:not(:disabled)");
      if (stop) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) stop.click();
      }
      return;
    }
    const escape = event.key === "Escape" && !command && !event.shiftKey;
    if (command && event.shiftKey && event.key.toLowerCase() === "a"
      && (!editing || event.target instanceof HTMLTextAreaElement && event.target.hasAttribute("data-kb-composer"))
      && attachmentInput()) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) performAction("attach");
      return;
    }
    if (event.repeat) {
      if (escape) { event.preventDefault(); event.stopPropagation(); }
      if (command && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p" && box.current?.querySelector("[data-kb-project-editor], [data-kb-source-files]")) event.preventDefault();
      return;
    }
    if (command && event.shiftKey && !event.altKey && event.key.toLowerCase() === "k") { event.preventDefault(); toggleActions(); }
    else if (command && !event.shiftKey && event.key.toLowerCase() === "k" && openTask) { event.preventDefault(); performAction("switch"); }
    else if (command && event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") { event.preventDefault(); performAction("outline"); }
    else if (command && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "p") {
      if (performAction("files")) event.preventDefault();
    }
    else if (command && !event.shiftKey && event.key.toLowerCase() === "f") { event.preventDefault(); performAction("search"); }
    else if (command && event.shiftKey && event.key.toLowerCase() === "f") {
      if (performAction("project-search")) event.preventDefault();
    }
    else if (searchOpen && ((command && event.key.toLowerCase() === "g") || (!command && event.key === "F3"))) {
      event.preventDefault();
      (presentation === "dialog" ? dialog.current : panel.current)?.querySelector<HTMLButtonElement>(`[aria-label="${event.shiftKey ? "上一个匹配" : "下一个匹配"}"]`)?.click();
    }
    else if (command && !event.shiftKey && event.key.toLowerCase() === "j") { event.preventDefault(); performAction("input"); }
    else if (command && event.shiftKey && !event.altKey && event.key.toLowerCase() === "y") {
      if (performAction("attention")) event.preventDefault();
    }
    else if (command && !event.shiftKey && event.key === "`") {
      if (performAction("terminal")) event.preventDefault();
    }
    else if (command && event.shiftKey && event.key.toLowerCase() === "m") { event.preventDefault(); performAction("model"); }
    else if (nativeView && event.metaKey && event.shiftKey && event.key.toLowerCase() === "e") {
      if (performAction("native-draft")) { event.preventDefault(); event.stopPropagation(); }
    }
    else if (command && event.shiftKey && event.key.toLowerCase() === "l"
      && (!editing || event.target instanceof HTMLTextAreaElement && event.target.hasAttribute("data-kb-composer"))) {
      if (performAction("mode")) event.preventDefault();
    }
    else if (command && event.shiftKey && event.key.toLowerCase() === "p") {
      if (performAction("native")) event.preventDefault();
    }
    else if (command && !event.shiftKey && event.key === ",") {
      if (performAction("settings")) event.preventDefault();
    }
    else if (command && event.shiftKey && event.key === "Enter" && canExpand
      && !(event.target instanceof Element && event.target.closest(".kb-code-editor"))
      && (event.metaKey || !(event.target instanceof Element && event.target.closest(".kb-terminal-screen")))) { event.preventDefault(); performAction("expand"); }
    else if (command && event.shiftKey && event.key.toLowerCase() === "d") {
      if (performAction("changes")) event.preventDefault();
    }
    else if (event.ctrlKey && event.shiftKey && !event.metaKey && !event.altKey && ["ArrowUp", "ArrowDown"].includes(event.key) && adjacent
      && !editing) {
      event.preventDefault(); adjacent(event.key === "ArrowUp" ? -1 : 1);
    }
    else if (escape) {
      event.preventDefault(); event.stopPropagation();
      dismissLayer();
    }
  }

  useEffect(() => {
    if (!active || nativeView) return;
    setModelChoices(undefined); setModelError("");
    if (!sid || !session || !task || nativeLiveReply) return;
    const controller = new AbortController();
    const deadline = setTimeout(() => {
      if (controller.signal.aborted) return;
      controller.abort();
      setModelError("模型列表读取超时，仍可沿用原配置发送。");
    }, 10000);
    const read = liveMode ? client.sourceLiveModels?.(task.id, controller.signal) : client.models(sid, controller.signal);
    if (!read) { clearTimeout(deadline); setModelError("模型目录暂不可用，仍可沿用原配置发送。"); return () => controller.abort(); }
    void read.then(data => {
      if (!controller.signal.aborted) setModelChoices({ sid, taskId: task.id, data });
    }).catch(() => {
      if (!controller.signal.aborted) setModelError("模型列表暂不可用，仍可沿用原配置发送。");
    }).finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [sid, task?.id, session?.replySupported, session?.replyMode, client, modelAttempt, liveMode, nativeView, active]);

  const opened = () => {
    if (!active) return;
    if (presentation === "dialog") reading.restorePosition();
    if (surface.restoreFocus()) return;
    const element = presentation === "dialog" ? dialog.current : panel.current;
    // Workspace selection parks focus on its pane while this lazy view loads.
    // Only that exact placeholder may hand focus on; sibling controls keep it.
    if (task && autoFocus && (document.activeElement === document.body || element?.contains(document.activeElement)
      || presentation === "panel" && document.activeElement === element?.closest(".kb-workspace-pane")
      || presentation === "dialog" && document.activeElement === surface.origin.current)) {
      const reader = element?.querySelector<HTMLElement>('[data-reader-expanded="true"] .kb-pdf-page')
        || element?.querySelector<HTMLElement>("[data-kb-reader-exit]");
      if (reader) reader.focus({ preventScroll: true });
      else focusComposer();
    }
  };
  const drop = (event: DragEvent) => {
    if (event.target instanceof Element && event.target.closest(".kb-code-editor, .kb-terminal-screen"))
      return "请将附件拖到对话正文或输入区；编辑器和终端不接收对话附件。";
    const files = Array.from(event.dataTransfer.files);
    if (!files.length) return "未读取到可添加的文件，请直接拖入文件；文件夹暂不支持。";
    const input = attachmentInput();
    if (!input || !requestConversationAttachments(input, files)) return "当前没有可添加附件的输入区，请检查 Agent 支持情况或等待当前操作完成。";
    return undefined;
  };
  useLayoutEffect(() => {
    if (!active) return;
    surface.handlers.current = { keyDown, cancel: dismissLayer, opened, drop,
      retain: () => !!sid || !!box.current?.querySelector("[data-kb-execution-ready]") };
    return () => { surface.handlers.current = undefined; };
  });
  useLayoutEffect(() => {
    if (active && task && (presentation === "panel" || dialog.current?.open)) opened();
  }, [task?.id, presentation, active]);
  useEffect(() => {
    if (active && searchOpen && !nativeView) { searchInput.current?.focus({ preventScroll: true }); searchInput.current?.select(); }
  }, [searchOpen, task?.id, historyScope, nativeView, active]);
  useEffect(() => { setMatchIndex(0); }, [query, task?.id]);
  useEffect(() => {
    const target = pendingSearchTarget.current;
    if (!target || !sid || !searchOpen || searchPending || !detail || detail.session.id !== sid) return;
    if (query !== resumedSearch?.query) { pendingSearchTarget.current = undefined; setSearchRestoreNotice(""); return; }
    const positions = matches.flatMap((index, at) => {
      const message = messages[index]!;
      const key = message.id ? `${detail.sourceId}:${message.id}`
        : message.timestamp ? JSON.stringify([message.role, message.timestamp]) : undefined;
      return key === target.key ? [at] : [];
    });
    if (positions.length === 1) {
      setSearchRestoreNotice(""); setMatchIndex(positions[0]!);
    } else setSearchRestoreNotice("先前的搜索位置不在当前已加载记录中，请重新定位或读取更早记录。");
  }, [sid, searchOpen, searchPending, query, detail, matches, messages, resumedSearch]);
  useEffect(() => {
    if (active && !nativeView && searchOpen && !searchPending && currentMatch >= 0) {
      reading.navigate();
      const viewport = box.current;
      const target = viewport?.querySelector<HTMLElement>(`[data-message-index="${matches[currentMatch]}"]`);
      if (!viewport || !target) return;
      let cancelled = false;
      const locate = () => {
        if (cancelled) return false;
        if (!revealConversationContent(target)) return false;
        reading.navigate();
        scrollWithin(viewport, target, "center"); return true;
      };
      // A newly mounted group can shrink as surrounding Markdown becomes
      // ready. Keep the selected hit anchored until the user starts reading.
      const observer = new MutationObserver(locate);
      const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(locate);
      function stop() {
        cancelled = true; observer.disconnect(); resize?.disconnect();
        for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) viewport!.removeEventListener(type, interrupt);
      }
      function interrupt(event: Event) {
        if (event.type === "pointerdown" && event.target !== viewport) return;
        if (event instanceof globalThis.KeyboardEvent && (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)
          || (event.target instanceof Element && event.target.closest("input, textarea, button, select, summary, [contenteditable=true]")))) return;
        stop();
      }
      locate();
      observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-kb-deferred"] });
      resize?.observe(viewport);
      if (messageContent.current) resize?.observe(messageContent.current);
      for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) viewport.addEventListener(type, interrupt, { passive: true });
      return stop;
    }
  }, [searchOpen, searchQuery, searchPending, matchKey, searchAttempt, nativeView, active]);
  const composerExpansion = useComposerExpansion(composer, task?.id, active && !nativeView);
  useComposerSizing(composer, draft, active ? task?.id : undefined, !composerExpansion.expanded);
  useComposerPosition(composer, active && task && sid ? { owner: client, key: JSON.stringify(["source", task.id, sid]) } : undefined);
  useEffect(() => {
    if (!active || nativeView) return;
    if (sid && sourceOffline) { cache.delete(sid); setDetail(undefined); return; }
    setDetail(sid ? cache.get(sid) : undefined);
    if (!task || !sid) return;
    const id = task.id;
    function receive(result: LocalMessages) {
      const content = mergeConversationHistory(cache.get(sid!), result);
      rememberConversation(cache, sid!, content);
      if (selected.current === id) {
        setDetail(content); setReadErrors(old => old[id] ? { ...old, [id]: "" } : old);
        sourceComposer.readBackMessages(result.messages, result.sourceId);
      }
    }
    const fail = (message: string) => setReadErrors(old => ({ ...old, [id]: message }));
    return initialHistory ? initialHistory.claim(receive, fail) : observeConversationHistory(client, sid, receive, fail);
  }, [task?.id, sid, client, receipt?.id, receipt?.status, nativeView, active, initialHistory, sourceOffline]);

  async function loadHistory(reload = false) {
    if (!active || !task || !sid || sourceOffline || historyRequest.current || (!reload && !detail?.nextCursor && !detail?.historyGap)) return;
    const id = task.id, gap = reload ? undefined : detail?.historyGap, before = reload ? undefined : gap?.cursor || detail?.nextCursor || undefined;
    const sourceId = detail?.sourceId;
    const controller = new AbortController(); historyRequest.current = controller;
    setHistoryLoading(true); setHistoryError("");
    const deadline = setTimeout(() => {
      if (historyRequest.current !== controller) return;
      controller.abort(); historyRequest.current = null;
      setHistoryLoading(false); setHistoryError("历史读取超时，请重试");
    }, 15000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const page = await client.messages(sid, controller.signal, before);
      if (controller.signal.aborted || selected.current !== id || page.session.id !== sid) return;
      const previous = cache.get(sid);
      if (!reload && (previous?.sourceId !== sourceId || (gap ? previous?.historyGap?.cursor !== before : previous?.historyGap || previous?.nextCursor !== before))) return;
      const content = reload ? page : gap && previous ? mergeConversationGap(previous, page) : mergeConversationHistory(previous, page, true);
      if (!reload && page.sourceId !== sourceId) throw new Error("原记录已变更，请重新载入最近对话");
      // Capture at commit time: the user may have scrolled during this request.
      reading.pause();
      const search = searchState.current;
      if (search.matchId) {
        const filtered = content.messages.filter(m => sourceMessageSearchText(m).includes(search.query.trim().toLocaleLowerCase()));
        const index = filtered.findIndex(m => m.id === search.matchId);
        if (index >= 0) setMatchIndex(index);
      }
      rememberConversation(cache, sid, content); setDetail(content);
    } catch (error) {
      if (!controller.signal.aborted && selected.current === id) setHistoryError(error instanceof Error ? error.message : "历史读取失败，请重试");
    } finally {
      clearTimeout(deadline);
      if (historyRequest.current === controller) { historyRequest.current = null; setHistoryLoading(false); }
    }
  }
  async function loadLiveHistory() {
    const cursor = liveState?.history.gap ? liveState.history.bridge?.cursor : liveState?.history.cursor;
    if (!active || !task || !sid || !live || !liveState || !cursor || historyRequest.current) return;
    const id = task.id, targetId = live.fileTargetId, controller = new AbortController();
    historyRequest.current = controller; setHistoryLoading(true); setHistoryError("");
    const deadline = setTimeout(() => {
      if (historyRequest.current !== controller) return;
      controller.abort(); historyRequest.current = null; setHistoryLoading(false); setHistoryError("历史读取超时，请重试");
    }, 15000);
    try {
      const page = await client.sourceLiveHistory(id, cursor, controller.signal);
      if (controller.signal.aborted || selected.current !== id || selectedSession.current !== sid) return;
      assertLiveHistoryCursor(liveState.history, cursor, page.nextCursor);
      reading.pause();
      updateLiveState(previous => previous?.taskId === id && previous.sessionId === sid && previous.view.fileTargetId === targetId
        ? { ...previous, history: prependLiveHistory(previous.history, cursor, page.messages, page.nextCursor) } : previous);
    } catch (error) {
      if (!controller.signal.aborted && selected.current === id && selectedSession.current === sid)
        setHistoryError(error instanceof Error ? error.message : "历史读取失败，请重试");
    } finally {
      clearTimeout(deadline);
      if (historyRequest.current === controller) { historyRequest.current = null; setHistoryLoading(false); }
    }
  }
  async function searchOlderLiveHistory(continuous = false) {
    if (!active || !task || !sid || !live || !query.trim() || historyRequest.current || !liveHistoryCursor) return;
    pendingSearchTarget.current = undefined; setSearchRestoreNotice("");
    const id = task.id, needle = query.trim().toLocaleLowerCase(), controller = new AbortController();
    const visited = new Set<string>();
    historyRequest.current = controller; searchHistoryRequest.current = controller;
    setHistoryLoading(true); setHistoryError(""); setSearchPages(0);
    try {
      for (let scanned = 0; continuous || scanned < 5; scanned++) {
        if (controller.signal.aborted || selected.current !== id || selectedSession.current !== sid) return;
        const current = liveStateRef.current;
        if (!current || current.taskId !== id || current.sessionId !== sid) return;
        const gap = current.history.gap, cursor = gap ? current.history.bridge?.cursor : current.history.cursor;
        if (!cursor) {
          if (gap) throw new Error("无法确认历史连续性，请重新载入或在原端核验");
          break;
        }
        if (visited.has(cursor)) throw new Error("历史位置重复，请重新搜索");
        visited.add(cursor);
        const deadline = setTimeout(() => {
          if (historyRequest.current !== controller) return;
          controller.abort(); historyRequest.current = null; searchHistoryRequest.current = null;
          searchHistoryDeadline.current = undefined; setHistoryLoading(false); setHistoryError("搜索更早记录超时，请重试");
        }, 15000);
        searchHistoryDeadline.current = deadline;
        let page: Awaited<ReturnType<typeof client.sourceLiveHistory>>;
        try { page = await client.sourceLiveHistory(id, cursor, controller.signal); }
        finally { clearTimeout(deadline); if (searchHistoryDeadline.current === deadline) searchHistoryDeadline.current = undefined; }
        if (controller.signal.aborted || selected.current !== id || selectedSession.current !== sid) return;
        const previous = liveStateRef.current;
        const currentCursor = previous?.history.gap ? previous.history.bridge?.cursor : previous?.history.cursor;
        if (!previous || previous.taskId !== id || previous.sessionId !== sid || previous.view.fileTargetId !== current.view.fileTargetId || previous.history.gap !== gap || currentCursor !== cursor)
          throw new Error("原记录已变化，请重新搜索");
        assertLiveHistoryCursor(previous.history, cursor, page.nextCursor);
        const seen = new Set(previous.history.messages.map(message => message.id));
        const content = prependLiveHistory(previous.history, cursor, page.messages, page.nextCursor);
        const found = content.messages.find(message => !seen.has(message.id) && sourceMessageSearchText(message).includes(needle));
        reading.pause();
        updateLiveState(value => value === previous ? { ...value, history: content } : value);
        setSearchPages(scanned + 1);
        if (found) {
          const index = content.messages.filter(message => sourceMessageSearchText(message).includes(needle)).findIndex(message => message.id === found.id);
          if (index >= 0) setMatchIndex(index);
          break;
        }
        if (content.gap && !content.bridge?.cursor) throw new Error("无法确认历史连续性，请重新载入或在原端核验");
        if (continuous) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    } catch (error) {
      if (!controller.signal.aborted && selected.current === id && selectedSession.current === sid)
        setHistoryError(error instanceof Error ? error.message : "搜索更早记录失败");
    } finally {
      if (searchHistoryRequest.current === controller) searchHistoryRequest.current = null;
      if (historyRequest.current === controller) { historyRequest.current = null; setHistoryLoading(false); }
    }
  }
  async function searchOlderHistory(continuous = false) {
    if (!active || !task || !sid || !query.trim() || historyRequest.current || (!detail?.nextCursor && !detail?.historyGap)) return;
    pendingSearchTarget.current = undefined; setSearchRestoreNotice("");
    const id = task.id, needle = query.trim().toLocaleLowerCase(), controller = new AbortController();
    const visited = new Set<string>();
    historyRequest.current = controller; searchHistoryRequest.current = controller;
    setHistoryLoading(true); setHistoryError(""); setSearchPages(0);
    try {
      for (let scanned = 0; continuous || scanned < 5; scanned++) {
        if (controller.signal.aborted || selected.current !== id) return;
        const current = cache.get(sid);
        const gap = current?.historyGap, before = gap?.cursor || current?.nextCursor;
        if (!current || !before) break;
        if (visited.has(before)) throw new Error("历史位置重复，请重新搜索");
        visited.add(before);
        const deadline = setTimeout(() => {
          if (historyRequest.current !== controller) return;
          controller.abort(); historyRequest.current = null; searchHistoryRequest.current = null;
          searchHistoryDeadline.current = undefined;
          setHistoryLoading(false); setHistoryError("搜索更早记录超时，请重试");
        }, 15000);
        searchHistoryDeadline.current = deadline;
        let page: LocalMessages;
        try { page = await client.messages(sid, controller.signal, before); }
        finally { clearTimeout(deadline); if (searchHistoryDeadline.current === deadline) searchHistoryDeadline.current = undefined; }
        if (controller.signal.aborted || selected.current !== id || page.session.id !== sid) return;
        const previous = cache.get(sid);
        if (!previous || previous.sourceId !== current.sourceId || page.sourceId !== current.sourceId
          || (gap ? previous.historyGap?.cursor !== before : previous.historyGap || previous.nextCursor !== before)) {
          throw new Error("原记录已变化，请重新搜索");
        }
        const seen = new Set(previous.messages.map(message => message.id));
        const found = page.messages.find(message => message.id && !seen.has(message.id) && sourceMessageSearchText(message).includes(needle));
        const content = gap ? mergeConversationGap(previous, page) : mergeConversationHistory(previous, page, true);
        if ((content.historyGap?.cursor || content.nextCursor) === before) throw new Error("历史位置没有推进，请重试");
        reading.pause(); rememberConversation(cache, sid, content); setDetail(content); setSearchPages(scanned + 1);
        if (found) {
          const index = content.messages.filter(message => sourceMessageSearchText(message).includes(needle)).findIndex(message => message.id === found.id);
          if (index >= 0) setMatchIndex(index);
          break;
        }
        // Yield between pages so the user can interact with and stop long searches.
        if (continuous) await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    } catch (error) {
      if (!controller.signal.aborted && selected.current === id) setHistoryError(error instanceof Error ? error.message : "搜索更早记录失败");
    } finally {
      if (searchHistoryRequest.current === controller) searchHistoryRequest.current = null;
      if (historyRequest.current === controller) { historyRequest.current = null; setHistoryLoading(false); }
    }
  }
  useEffect(() => {
    if (!active || !task || !receipt) return;
    let controller: AbortController;
    let timer: ReturnType<typeof setInterval> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let pending: AbortSignal | undefined;
    let lastStatus = receipt.status;
    function receive(next: typeof receipt) {
      if (!next || stopped || controller.signal.aborted || next.id !== receipt!.id || next.sessionId !== sid) return;
      lastStatus = next.status;
      sourceComposer.observe(next);
      if (next.status !== receipt!.status) void changed().catch(() => {});
    }
    async function read() {
      if (document.hidden || stopped || lastStatus !== "running") return;
      const owner = controller.signal;
      if (pending && !pending.aborted) return;
      const request = new AbortController(), signal = request.signal;
      pending = signal;
      const stopRead = () => { request.abort(); clearTimeout(deadline); owner.removeEventListener("abort", stopRead); if (pending === signal) pending = undefined; };
      const deadline = setTimeout(stopRead, 15000);
      owner.addEventListener("abort", stopRead, { once: true });
      try {
        const next = await client.receipt(receipt!.id, signal);
        if (!signal.aborted) receive(next);
      } catch { /* Native history remains the source; no automatic resend. */ }
      finally { clearTimeout(deadline); owner.removeEventListener("abort", stopRead); if (pending === signal) pending = undefined; }
    }
    function fallback() {
      if (lastStatus !== "running") return;
      void read();
      timer = setInterval(() => void read(), 2000);
    }
    function start() {
      if (stopped || document.hidden) return;
      controller = new AbortController();
      const signal = controller.signal;
      const activity = () => {
        if (signal.aborted || stopped) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          if (signal.aborted || stopped) return;
          controller.abort(); controller = new AbortController(); fallback();
        }, 30000);
      };
      if (client.watchReceipt) {
        activity();
        void client.watchReceipt(receipt!.id, next => { if (!signal.aborted) receive(next); }, signal, activity)
          .then(() => {
            if (!signal.aborted && !stopped) {
              clearTimeout(watchdog);
              if (lastStatus === "running") fallback();
            }
          })
          .catch(() => { if (!signal.aborted && !stopped) { clearTimeout(watchdog); fallback(); } });
      }
      else fallback();
    }
    const pause = () => { controller?.abort(); clearInterval(timer); clearTimeout(watchdog); };
    const visible = () => { pause(); if (!document.hidden) start(); };
    start(); document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; pause(); document.removeEventListener("visibilitychange", visible); };
  }, [task?.id, receipt?.id, receipt?.status, client, changed, active]);

  async function send() {
    if (!task || !session || !sid || !canSend) return;
    const text = draft.trim();
    const model = canChoose ? nextModel.trim() : "";
    const request = { text, model, id: crypto.randomUUID(), boundary: captureSourceBoundary(detail),
      ...(session.replyMode === "live-start" ? { modelSlot: "live-start" as const } : {}), ...(liveMode ? { transport: "source-live" as const } : {}) };
    if (!sourceComposer.begin(request)) return;
    if (request.transport === "source-live") { updateLiveState(previous => previous?.taskId === task.id ? { ...previous, fresh: false } : previous); setLiveReset(value => value + 1); }
    try {
      const result = request.transport === "source-live"
        ? liveReceipt(await client.sourceLiveSend(task.id, task.revision, request.id, text, model), sid, request.id)
        : await client.reply(sid, text, request.id, { mode: session.replyMode || "resume", expectedTurnId: session.liveTurnId, ...(model ? { model } : {}) });
      if (request.transport === "source-live" && result.status === "unconfirmed") {
        sourceComposer.fail(request, "投递结果待核验。草稿保留，不自动重发。");
        return;
      }
      sourceComposer.accept(request, result);
    } catch (error) {
      const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
      const rejected = typeof status === "number" && [400, 401, 403, 404, 409, 422].includes(status);
      sourceComposer.fail(request, (error instanceof Error ? error.message : "发送结果未确认") + "。草稿保留，不自动重发。", rejected);
      if (request.transport === "source-live" && status === 409 && selected.current === task.id) setModelAttempt(value => value + 1);
    } finally {
      if (request.transport === "source-live" && selected.current === task.id) setLiveRefresh(previous => ({ taskId: task.id, count: previous?.taskId === task.id ? previous.count + 1 : 1 }));
    }
    await changed().catch(() => {});
  }

  async function verifyReply() {
    if (!active || !sid || sourceComposer.sending || sourceComposer.checking) return;
    const request = sourceComposer.request;
    if (request) setMissingReview(undefined);
    sourceComposer.update({ checking: true });
    try {
      if (request) {
        const result = request.transport === "source-live"
          ? liveReceipt(await client.sourceLiveReconcile(task!.id, request.id), sid, request.id)
          : await client.replyRequest(sid, request.id);
        if (!sourceComposer.isCurrentRequest(request.id)) return;
        if (request.transport === "source-live" && result.status === "unconfirmed") {
          sourceComposer.fail(request, "原端尚未确认投递；草稿保留，不自动重发。");
          return;
        }
        sourceComposer.accept(request, result);
      }
      else if (receipt) sourceComposer.observe(await client.receipt(receipt.id));
      sourceComposer.update({ stopError: "" });
      await changed();
    } catch (error) {
      if (request && request.transport !== "source-live" && sourceComposer.isCurrentRequest(request.id)
        && error && typeof error === "object" && "status" in error && error.status === 404 && task && selected.current === task.id && selectedSession.current === sid)
        setMissingReview({ client, taskId: task.id, sid, requestId: request.id });
      if (!request || sourceComposer.isCurrentRequest(request.id)) sourceComposer.update({ error: (error instanceof Error ? error.message : "核验暂不可用") + "。不会重新发送。" });
    } finally { if (!request || sourceComposer.isCurrentRequest(request.id)) sourceComposer.update({ checking: false }); }
  }

  async function stopReply() {
    if (!active || !task || !receipt?.canStop || receipt.status !== "running" || !sourceComposer.beginStop()) return;
    const taskId = task.id, receiptId = receipt.id;
    try {
      const result = await client.cancelReply(receiptId);
      if (result.id !== receiptId || result.sessionId !== sid) throw Error("停止回执与当前轮次不一致，请核验");
      sourceComposer.observe(result);
      if (selected.current === taskId) await changed().catch(() => {});
    } catch (error) {
      sourceComposer.update({ stopError: (error instanceof Error ? error.message : "停止结果未确认") + "；请核验本轮状态，不会自动重试。" });
    } finally { sourceComposer.update({ stopping: false }); }
  }

  async function stopCodexLive() {
    if (!available || !canInterruptCodex || !task || !sid || !session?.liveTurnId || !codexStopKey
        || codexStop?.phase === "pending" || codexStop?.phase === "requested" || codexStopFlights.current.has(codexStopKey)) return;
    const taskId = task.id, sessionId = sid, turnId = session.liveTurnId, key = codexStopKey;
    const controller = new AbortController();
    codexStopFlights.current.add(key);
    setCodexStops(previous => ({ ...previous, [key]: { phase: "pending" } }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        client.interruptCodexLive(taskId, task.revision, turnId, controller.signal),
        new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(Error("等待停止回执超时")); }, 15000); }),
      ]);
      if (result.taskId !== taskId || result.sessionId !== sessionId || result.turnId !== turnId || result.status !== "requested")
        throw Error("停止回执与原会话不一致");
      setCodexStops(previous => ({ ...previous, [key]: { phase: "requested" } }));
    } catch (error) {
      setCodexStops(previous => ({ ...previous, [key]: { phase: "unknown", error: error instanceof Error ? error.message : "连接暂不可用" } }));
    } finally {
      clearTimeout(timer); codexStopFlights.current.delete(key);
      if (selected.current === taskId && selectedSession.current === sessionId) void changed().catch(() => {});
    }
  }

  const content = task && <>
      {active && <ConversationAttentionReporter taskId={task.id} before={reading.navigate} report={onAttentionChange} />}
      <header className="kb-chat-head"><div><small>{TOOL_NAMES[task.tool] || task.tool} · 任务对话</small><h2>{task.title}</h2></div><div className="kb-dialog-controls">
        {!nativeView && <ConversationAttentionButton before={reading.navigate} />}
        {!nativeView && <ConversationPlanButton before={reading.navigate} />}
        {openWorkspace && <button type="button" data-kb-toolbar-secondary onClick={() => openSplit()} aria-label="打开分屏工作台" title="在多个窗格中同时管理对话">分屏</button>}
        {openTask && typeof client.createTask === "function" && typeof client.task === "function" && <button type="button" data-kb-toolbar-secondary disabled={!available || writing} aria-label="新建独立任务" title={nativeView ? "新建独立待办，不切换原 CLI" : "新建独立任务 · /new"} aria-expanded={newTaskScope === task.id}
          onClick={() => setNewTaskScope(value => value === task.id ? undefined : task.id)}><Plus size={15} /></button>}
        {!nativeView && <button type="button" data-kb-toolbar-secondary onClick={outline.toggle} aria-label="对话目录" aria-expanded={outline.opened} title="提问目录 · ⌘/Ctrl+Shift+O">目录</button>}
        {openTask && <button onClick={() => setSwitching(true)} aria-label="快速切换任务" title="快速切换 · ⌘/Ctrl+K"><ArrowLeftRight size={15} /></button>}
        {adjacent && <><button data-kb-toolbar-secondary onClick={() => adjacent(-1)} aria-label="上一条任务" title="上一条 · Ctrl+Shift+↑（输入区外）"><ChevronLeft size={16} /></button><button data-kb-toolbar-secondary onClick={() => adjacent(1)} aria-label="下一条任务" title="下一条 · Ctrl+Shift+↓（输入区外）"><ChevronRight size={16} /></button></>}
        <button data-kb-toolbar-compact onClick={openSearch} aria-label={nativeView ? "搜索原生输出" : "搜索对话"} title={nativeView ? "搜索终端输出" : "搜索对话 · ⌘/Ctrl+F"}><Search size={15} /></button>
        {!nativeView && <button ref={exportButton} data-kb-toolbar-secondary disabled={typeof client.exportTaskHistory !== "function"} aria-label="导出对话" title="导出任务对话" aria-expanded={exportScope === task.id}
          onClick={() => setExportScope(value => value === task.id ? undefined : task.id)}><Download size={15} /></button>}
        {canExpand && <button data-kb-toolbar-compact onClick={() => performAction("expand")} aria-label={surfaceExpanded ? "还原窗口" : "放大窗口"} title="放大/还原 · ⌘/Ctrl+Shift+Enter">{surfaceExpanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}
        <button onClick={toggleActions} aria-label="快捷操作" aria-haspopup="listbox" aria-expanded={actionsOpen} title="更多操作 · ⌘/Ctrl+Shift+K"><Ellipsis size={16} /></button>
        <button ref={closeButton} onClick={event => dismiss(event.detail > 0)} aria-label="关闭对话" title="关闭 · Esc"><X size={17} /></button>
      </div></header>
      <div className="kb-chat-context"><span>{task.project || "未分组"}</span><span>{TASK_LANES.find(l => l.id === task.lane)?.title}</span>
        {openTask && (navigation.back || navigation.forward) && <span className="kb-task-navigation" role="group" aria-label="对话访问历史">
          <button type="button" disabled={!navigation.back} aria-label="返回上一个访问任务" title="返回刚才的任务 · Alt+←（输入区外）" onClick={() => navigation.move(-1)}><ArrowLeft size={14} /></button>
          <button type="button" disabled={!navigation.forward} aria-label="前进到下一个访问任务" title="前进到下一访问任务 · Alt+→（输入区外）" onClick={() => navigation.move(1)}><ArrowRight size={14} /></button>
        </span>}
        {task.nativeSource && <span>原会话 · 看板接续</span>}
        {task.branchSource && <><span>{task.branchSource.tool === "opencode" ? "OpenCode" : task.branchSource.tool === "claude" ? "Claude" : "Codex"} 分支</span>{openTask && <button onClick={() => openTask(task.branchSource!.taskId)} title={task.branchSource.title}>查看来源会话</button>}</>}
        {task.lane === "done"
          ? <button disabled={!available || writing || !canOrganize(task) || task.disposition !== "active"} onClick={() => void organize([task], "incomplete")}>退回补充</button>
          : <button title={completionBlock} disabled={!available || writing || !!completionBlock} onClick={() => void organize([completionTask ?? task], "done")}>确认完成</button>}
        {taskAttention(completionTask ?? task) === "result" && <button disabled={!available || writing || !canOrganize(task)} onClick={() => void organize([task], "incomplete")}>退回未完成</button>}
        {task.source === "manual" && typeof client.editTask === "function" && <button disabled={!available || writing || !client.draftScope?.() || !editableProposalTask(task)}
          aria-expanded={proposalTarget === proposalKey} onClick={() => setProposalTarget(proposalKey)}>导入 Agent 提案</button>}
        {!task.sessionId && edit && <button disabled={!available || writing || !canOrganize(task) || task.disposition !== "active"} onClick={() => edit(task)}>编辑需求</button>}
      </div>
      {proposalTarget === proposalKey && active && <TaskProposalImport key={proposalKey} task={task} client={client} available={available && !writing}
        close={() => setProposalTarget(undefined)} verified={row => { setAcceptedTask(row); void changed().catch(() => {}); }} />}
      {available && <DshTaskQuote key={JSON.stringify([task.id, task.revision])} task={task} />}
      {available && <KanbanHandoff key={JSON.stringify([task.id, task.session?.handoffScope])} task={task} />}
      {sid && !sourceOffline && typeof client.agentTerminal === "function" && <div className="kb-agent-view-tabs" role="group" aria-label="会话视图">
        <button aria-pressed={!nativeView} onClick={() => { if (nativeView) { closeActions(true, false); chatFocus.current = document.activeElement; } else focusComposer(); setNativeConversationPreference(client, task.id, false); setNativeTask(undefined); }}>对话</button>
        <button aria-pressed={nativeView} onClick={() => { if (!nativeView) closeActions(true, false); setNativeConversationPreference(client, task.id, true); setNativeTask(task.id); setNativeVisited(task.id); setNativeFocus({ origin: document.activeElement }); }}>原生 CLI</button>
        {nativeOwned && <small>原生 CLI 占用 · 对话只读</small>}
      </div>}
      {active && actionsOpen && <ConversationActions key={"actions:" + task.id + ":" + nativeView + ":" + actionInitialQuery} read={readActions} choose={chooseAction} close={closeActions} scope={presentation === "dialog" ? dialog : panel}
        initialQuery={actionInitialQuery} onQueryChange={query => composerActions.current?.changeQuery(query)} />}
      {nativeView && shortcuts && <div className="kb-shortcuts" role="region" aria-label="原生 CLI 快捷键" data-kb-child-layer>
        <span>⌘⇧K 快捷操作 · ⌘K 切换任务 · ⌘J 返回输入 · ⌘⇧Enter 放大/还原 · ⌘F 搜索输出 · ⌘G/⌘⇧G 下/上处匹配（搜索已打开） · ⌘⇧E 多行草稿 · ⌘⇧M 模型 · ⌘⇧P CLI 功能 · ⌘P 工程文件 · ⌘⇧F 工程内容 · ⌘⇧D 工程改动。Ctrl 组合键仍交给 CLI；Esc 在终端内交给 CLI，在搜索/草稿内返回。非 Mac 可使用工具栏按钮。</span>
        <button type="button" aria-label="关闭原生快捷键" data-kb-child-layer-close onClick={() => { setShortcuts(false); focusComposer(); }}>收起</button>
      </div>}
      {newTaskScope === task.id && openTask && <TaskNewTask key={"new:" + task.id} source={task} client={client} available={available && !writing} changed={changed} openTask={openTask}
        close={() => { setNewTaskScope(undefined); focusComposer(); }} />}
      {sid && nativeVisited === task.id && <NativeTerminalSurface key={JSON.stringify([task.id, sid])} taskId={task.id} client={client} visible={active && nativeView} observeWhileHidden={active} focusRequest={nativeFocus}
        promptHistory={promptHistory}
        returnToConversation={() => { closeActions(true, false); chatFocus.current = document.activeElement; setNativeConversationPreference(client, task.id, false); setNativeTask(undefined); }}
        accessChanged={() => { void changed().catch(() => {}); }}
        followed={openTask ? result => {
          if (selected.current !== task.id || selectedSession.current !== sid) return;
          setNativeConversationPreference(client, result.task.id, true);
          void changed().catch(() => {}); openTask(result.task.id);
        } : undefined}
        available={available && task.disposition === "active"} ownership={running => setNativeOwner(current => running ? task.id : current === task.id ? undefined : current)} />}
      <Activity mode={active || !sid ? "visible" : "hidden"}><div className="kb-conversation-view" hidden={nativeView}>
      {notice && <div className="kb-notice" role="status">{notice}</div>}
      {liveMode && <SourceLiveStatus key={JSON.stringify([task.id, sid])} taskId={task.id} sessionId={sid || ""} revision={task.revision} client={client} resetKey={liveReset} refreshKey={liveRefresh?.taskId === task.id ? liveRefresh.count : 0} disabled={sourceComposer.sending} active={!nativeView} autoLoad
        onView={view => { if (selected.current === task.id && selectedSession.current === sid) updateLiveState(previous => view ? { taskId: task.id, sessionId: sid, view, fresh: true,
          history: previous?.taskId === task.id && previous.sessionId === sid && previous.view.fileTargetId === view.fileTargetId ? mergeLiveWindow(previous.history, view.messages, view.historyCursor ?? null) : initialLiveHistory(view.messages, view.historyCursor ?? null, view.messagesTruncated && !view.historyCursor) } : previous?.taskId === task.id && previous.sessionId === sid ? { ...previous, fresh: false } : previous); }} />}
      {!available && <div className="kb-notice" role="status">任务状态待刷新，历史和草稿已保留；暂不发送或修改。<button onClick={() => void changed().catch(() => {})}>刷新任务状态</button></div>}
      {shortcuts && <div className="kb-shortcuts">⌘/Ctrl+Shift+K 快捷操作 · {openTask && "⌘/Ctrl+K 切换任务 · Alt+←/→ 对话后退/前进（输入区外） · "}⌘/Ctrl+F 搜索 · ⌘/Ctrl+Shift+O 提问目录 · Alt+↑↓ 上下提问（输入区外） · ⌘/Ctrl+Shift+Y 待处理 · ⌘/Ctrl+J 输入 · ⌘/Ctrl+. 停止当前轮次（编辑器/终端除外） · ⌘/Ctrl+P 打开文件 · ⌘/Ctrl+Shift+M 模型 · ⌘/Ctrl+Shift+A 附件（输入区或正文） · ⌘/Ctrl+Shift+L 执行模式（输入区或正文） · ⌘/Ctrl+Shift+Enter 放大 · Ctrl+Shift+↑↓ 切换任务（输入区外）{!sid && " · ⌘/Ctrl+Shift+P 技能/命令 · ⌘/Ctrl+, 运行设置 · ⌘/Ctrl+Shift+F 工程全文搜索 · ⌘/Ctrl+Shift+D 工程改动 · ⌘/Ctrl+` 终端"} · Ctrl+R 搜索已加载需求（输入区） · 空输入 ↑ 浏览历史需求 · 文末 ↓ 返回较新需求 · Alt+Enter 引用选中的回复 · Esc 返回</div>}
      {exportScope === task.id && <TaskConversationExport key={"export:" + task.id} task={task} client={client}
        close={() => {
          setExportScope(undefined);
          if (exportButton.current && getComputedStyle(exportButton.current).display !== "none") exportButton.current.focus({ preventScroll: true });
          else focusComposer();
        }} />}
      {sid && searchOpen && <div className="kb-conversation-search"><Search size={14} /><input ref={searchInput} aria-label="搜索当前对话" aria-busy={searchPending || undefined} placeholder="正文、工具名、文件路径" title="仅搜索已加载正文及工具摘要；详细参数和输出需展开后查找" value={sourceSearch.value} {...sourceSearch.bind}
        onCompositionStart={event => { cancelOlderSearch(); sourceSearch.bind.onCompositionStart(event); }} onKeyDown={event => {
        if (event.key === "Enter" && !sourceSearch.isComposingKey(event) && !event.repeat && !event.ctrlKey && !event.metaKey && !event.altKey && matches.length) { event.preventDefault(); stepMatch(event.shiftKey ? -1 : 1); }
      }} /><small role="status">{searchPending ? "正在更新搜索结果…" : historyLoading && searchHistoryRequest.current ? `正在搜索更早记录… ${searchPages} 页` : query.trim() ? matches.length ? `${currentMatch + 1} / ${matches.length} 条消息` : "已加载记录中未找到" : `已加载 ${messages.length} 条`}</small>
        <button aria-label="上一个匹配" disabled={searchPending || !matches.length} onClick={() => stepMatch(-1)}><ChevronUp size={14} /></button><button aria-label="下一个匹配" disabled={searchPending || !matches.length} onClick={() => stepMatch(1)}><ChevronDown size={14} /></button>
        {query.trim() && (live ? liveHistoryCursor : detail?.nextCursor || detail?.historyGap) && <button disabled={historyLoading || searchPending} onClick={() => void (live ? searchOlderLiveHistory() : searchOlderHistory())}>搜索更早记录</button>}
        {query.trim() && (live ? liveHistoryCursor : detail?.nextCursor || detail?.historyGap) && <button disabled={historyLoading || searchPending} title="持续读取更早记录，直到找到匹配或到达最早记录；可以随时停止" onClick={() => void (live ? searchOlderLiveHistory(true) : searchOlderHistory(true))}>持续查找</button>}
        {historyLoading && searchHistoryRequest.current && <button onClick={cancelOlderSearch}>停止搜索</button>}
        <button aria-label="关闭搜索" onClick={() => { cancelOlderSearch(); setSearchOpen(false); setQuery(""); focusComposer(); }}><X size={14} /></button></div>}
      {sid && searchOpen && liveHasTruncatedMessages && <small className="kb-history-note" role="status">部分长消息已截断，搜索仅覆盖可见内容。</small>}
      {sid && searchOpen && searchRestoreNotice && <small className="kb-history-note kb-search-restore-note" role="status">{searchRestoreNotice}</small>}
      {task.nativeSource && searchOpen && <div className="kb-conversation-search" aria-label="历史搜索范围"><button aria-pressed={historyScope === "runs"} onClick={() => setHistoryScope("runs")}>看板轮次</button><button aria-pressed={historyScope === "source"} onClick={() => setHistoryScope("source")}>接入前对话</button></div>}
      <Activity mode={active ? "visible" : "hidden"}>
      {!sid && historyTarget && ensureHistoryRun && <TaskHistoryJump key={JSON.stringify([task.id, historyTarget.runId, historyTarget.anchor, historyTarget.requestId])}
        taskId={task.id} target={historyTarget} messagesRef={box} ensureRun={ensureHistoryRun} navigate={reading.navigate} suppress={searchOpen} />}
      {!sid && searchOpen && (!task.nativeSource || historyScope === "runs") && <TaskHistorySearch key={"history-search:" + task.id} task={task} client={client} inputRef={searchInput} messagesRef={box}
        initialTarget={childSearchTarget?.kind === "run" ? childSearchTarget : undefined} onInitialTargetConsumed={() => setChildSearchTarget(undefined)}
        queryState={{ value: query, change: setQuery }} close={() => { setSearchOpen(false); setQuery(""); focusComposer(); }} navigate={reading.navigate} ensureRun={ensureHistoryRun} />}
      {task.nativeSource && <div ref={setAdoptedSearchTarget} className="kb-history-search" hidden={!searchOpen || historyScope !== "source"} />}
      </Activity>
      <div className="kb-chat-body">
      {outline.view}
      <div ref={box} className="kb-messages" tabIndex={-1} aria-label="对话记录" onScroll={reading.onScroll} onWheel={reading.userScroll} onTouchStart={reading.userScroll} onTouchMove={reading.userScroll}
        onPointerDown={reading.userScroll} onKeyDown={reading.userScroll} onClickCapture={event => {
          if ((event.target as HTMLElement).closest("summary, [data-kb-reading-action]")) reading.pause();
        }}>
        <div ref={messageContent}>
        <Activity mode={active ? "visible" : "hidden"}>{task.nativeSource && <AdoptedHistory key={task.id + task.nativeSource.historyBoundary} task={task} client={client} preserveReading={reading.pause} navigateReading={reading.navigate}
          initialTarget={historyScope === "source" && childSearchTarget?.kind === "message" && resumedSearch ? { key: childSearchTarget.key, query: resumedSearch.query } : undefined}
          onInitialTargetConsumed={() => setChildSearchTarget(undefined)} onPromptsLoaded={rememberAdoptedPrompts}
          available={available} changed={changed} openTask={openTask}
          search={searchOpen && historyScope === "source"} inputRef={searchInput} searchTarget={adoptedSearchTarget} queryState={{ value: query, change: setQuery }} closeSearch={() => { setSearchOpen(false); setQuery(""); focusComposer(); }} />}</Activity>
        {!sid ? <TaskExecutionSurface key={task.id} task={task} client={client} visible={active} available={connected} changed={changed} composerTarget={executionComposer} onComposerReady={composerReady} onFocusComposer={focusComposer} onOpenActions={openComposerActions}
          onHistoryLoader={registerHistoryLoader} onNextTurnActions={registerNextTurnActions} preserveReading={reading.pause} navigateReading={reading.navigate} openTask={openTask}
          sourcePrompts={adoptedPrompts?.key === adoptedPromptKey ? adoptedPrompts.prompts : undefined}
          sourcePromptPage={adoptedPrompts?.key === adoptedPromptKey ? adoptedPrompts.page : undefined} />
          : <>
            {live && liveState?.history.gap && <div className="kb-history-pages"><span role="status">历史记录有未读取的区间，已保留现有内容。{liveState.history.bridge?.cursor ? "可逐页补齐并核验连续性。" : "无法确认连续性，请重新载入或在原端核验。"}</span>
              {liveState.history.bridge?.cursor && <button disabled={historyLoading} onClick={() => void loadLiveHistory()}>{historyLoading ? "正在读取…" : historyError ? "重试补齐缺失记录" : "补齐缺失记录"}</button>}
              <button disabled={historyLoading} onClick={() => { updateLiveState(previous => previous?.taskId === task.id && previous.sessionId === sid ? { ...previous, history: initialLiveHistory(previous.view.messages, previous.view.historyCursor ?? null, previous.view.messagesTruncated && !previous.view.historyCursor) } : previous); setHistoryError(""); }}>重新载入最近对话</button>
              {historyError && <span className="kb-inline-error" role="alert">{historyError}</span>}
            </div>}
            {live && !liveState?.history.gap && <div className="kb-history-pages">
              {liveState?.history.cursor && <button disabled={historyLoading} onClick={() => void loadLiveHistory()}>{historyLoading ? "正在读取…" : historyError ? "重试加载更早对话" : "加载更早对话"}</button>}
              <small className="kb-muted">已加载 {messages.length} 条</small>
              {historyError && <><span className="kb-inline-error" role="alert">{historyError}；如位置已失效，请先重新查看原端再重新载入。</span><button onClick={() => { updateLiveState(previous => previous?.taskId === task.id && previous.sessionId === sid ? { ...previous, history: initialLiveHistory(previous.view.messages, previous.view.historyCursor ?? null, previous.view.messagesTruncated && !previous.view.historyCursor) } : previous); setHistoryError(""); }}>重新载入最近对话</button></>}
            </div>}
            {!live && detail?.session.id === sid && <div className="kb-history-pages">
              {detail.historyGap || detail.nextCursor ? <button disabled={historyLoading} onClick={() => void loadHistory()}>{historyLoading ? "正在读取…" : detail.historyGap ? "补齐最近记录" : historyError ? "重试加载更早对话" : "加载更早对话"}</button>
                : detail.sourceId && <small className="kb-muted">已到当前可读取记录的开头</small>}
              <small className="kb-muted">已加载 {messages.length} 条</small>
              {historyError && <><span className="kb-inline-error" role="alert">{historyError}</span><button disabled={historyLoading} onClick={() => void loadHistory(true)}>重新载入最近对话</button></>}
              {detail.resetNote && <small role="status">{detail.resetNote}</small>}
              {!historyError && detail.resetNote?.startsWith("无法确认历史连续性") && <button disabled={historyLoading} onClick={() => void loadHistory(true)}>重新载入最近对话</button>}
            </div>}
            <FileReferenceProvider key={JSON.stringify([task.id, sid, live?.fileTargetId])} taskId={task.id} client={client} onNavigate={reading.pause} onReturnNavigate={reading.navigate}
              onQuote={task.disposition === "active" ? (selection, reference) => {
                if (sourceComposer.sending || sourceComposer.request) return "消息正在提交或待核验，请处理完成后再加入代码引用。";
                const next = appendCodeQuote(draft, selection, reference.targetLabel || reference.targetId);
                if ("error" in next) return next.error;
                sourceComposer.update({ text: next.text }); focusComposer(); return undefined;
              } : undefined}>
              <SourceProjectFiles taskId={task.id} client={client} active={!nativeView} />
              {/* Pause read-only history effects without suspending reply receipts or source approval state. */}
              <Activity mode={active && !nativeView ? "visible" : "hidden"}>
                {/* One host boundary: Activity must not hide/show every historical article separately. */}
                <div className="kb-source-messages">
                  {detail?.session.id === sid ? <SourceConversationHistory key={detail.sourceId || sid} items={messageList} /> : <p className="kb-muted">{sourceOffline ? (isLegacyOpenCodeCard(task) ? "旧卡未记录数据库，当前无法读取历史。可在下方核对来源。" : "此卡的 OpenCode 数据库未连接。请连接对应数据库后查看历史。") : readErrors[task.id] || "正在读取原会话…"}</p>}
                  {detail?.session.id === sid && <ActivityTrace key={JSON.stringify([client.draftScope?.(), task.id, sid, detail.sourceId])} steps={sourceTrace}
                    live={active && available && (liveMode ? liveFresh && (live?.status === "busy" || live?.status === "retry") : session?.status === "running")} />}
                </div>
              </Activity>
            </FileReferenceProvider>
            {detail?.session.id === sid && <>{!messages.length && <p className="kb-muted">原会话暂未提供可展示的消息。</p>}<small className="kb-history-note">{detail.historyNote}{liveHasTools && " 工具按消息分组；可按需查看文本输出与错误。附件及未提供的内容请在原端查看。"}</small></>}</>}
        {sid && task.source === "session" && task.tool === "codex" && !task.nativeSource && client.codexWatchConfigured?.() &&
          <CodexLiveWatch key={JSON.stringify([task.id, sid])} taskId={task.id} sessionId={sid} client={client}
            active={active && !nativeView && !nativeOwned && available && task.disposition === "active"}
            historyReady={detail?.session.id === sid} messages={messages} />}
        {sid && pendingReadBack.remaining.map(item => <article key={"pending:" + item.requestId} className="kb-message user" data-kb-user-prompt="true" tabIndex={-1}><small>你 · 已提交，等待原会话回读</small><p>{item.text}</p></article>)}
        {sid && receipt?.answer && !replyInHistory && <article key={JSON.stringify([task.id, sid, receipt.id])} className="kb-message assistant" data-kb-message-key={"reply:" + receipt.id} aria-label="本轮回复">
          <header><small>{agentLabel} · {receipt.status === "running" ? "正在回复" : receipt.status === "completed" ? "本轮回复" : receipt.status === "cancelled" ? "已停止 · 部分回复" : "部分回复 · 结果待核验"}</small><CopyText text={receipt.answer} label={receipt.answerTruncated ? "复制回复末尾" : "复制回复"} /><QuoteReply text={receipt.answer} label={receipt.answerTruncated ? "引用回复末尾" : "引用回复"} /></header>
          {receipt.answerTruncated && <small role="status" className="kb-history-note">回复过长，当前仅显示回复末尾；复制也只包含这部分，请查阅原会话完整记录。</small>}
          <StreamingConversationMarkdown text={receipt.answer} streaming={receipt.status === "running"} immediate active={!nativeView} />
        </article>}
        </div>
      </div>
      {!atBottom && <button className="kb-jump-bottom" onClick={() => { jumpToBottom(); focusComposer(); }}><ArrowDown size={13} />回到最新</button>}
      {atBottom && reading.canReturn && <button className="kb-jump-bottom" onClick={returnToReading} title="返回刚才的历史阅读位置；不会加载或执行任务"><ArrowLeft size={13} />返回阅读处</button>}
      </div>
      {!sid && <div className="kb-execution-dock" aria-label="任务输入区" ref={setExecutionComposer} />}
      {sid && <div className="kb-composer">
        {available && !writing && !nativeView && canReviewOpenCodeSource(task) && client.draftScope?.() &&
          <LegacySourceReview key={JSON.stringify([client.draftScope(), task.id, task.revision])} client={client} original={task}
            sourceDraft={sourceComposer} organize={organize} />}
        <div className="kb-model-line"><strong>{TOOL_NAMES[task.tool] || task.tool}</strong><span title="最近一次原会话记录的模型，不代表下次发送模型">历史模型：{session?.model || task.model || "未提供"}</span>
          {session && !nativeLiveReply && <div className="kb-model-picker"><span>下次发送模型</span><ModelPicker key={JSON.stringify([sid, session.replyMode || "resume"])} label="本次回复模型" maxLength={160} value={nextModel} allowCustom={!liveMode}
            selectionNote={session.replyMode === "live-start" ? "选择会影响原线程本轮及后续轮次" : undefined}
            models={choices?.models || []} loading={!choices && !modelError} unavailable={modelError || (choices && !choices.supported ? choices.note || "当前连接只支持沿用 CLI 模型配置。" : "")}
            change={model => sourceComposer.update(session.replyMode === "live-start" ? { liveStartModel: model } : { model })} /></div>}
        </div>
        {(liveMode || session?.replySupported) && (nativeLiveReply || session?.replyMode === "live-start" || modelError) && <p className="kb-model-note">{session?.replyMode === "steer" ? "补充当前轮次，保持原模型；不能中途切换。" : session?.replyMode === "live-start" ? "新一轮继承原窗口的工具权限，可能执行工具或修改文件；审批及提问仍需在原窗口处理。模型选择会影响原线程本轮及后续轮次；留空沿用原配置。" : modelError}</p>}
        {session?.replyMode === "live-start" && (modelError || choices?.note) && <p className="kb-model-note">{modelError || choices?.note}</p>}
        {!nativeLiveReply && modelBlocked && <div className="kb-composer-bottom"><small>已选模型：{nextModel}；请恢复模型选项或清除选择后发送。</small><button onClick={() => sourceComposer.update(session?.replyMode === "live-start" ? { liveStartModel: "" } : { model: "" })}>清除已选模型</button></div>}
        {(liveMode || session?.replySupported) && !nativeLiveReply && modelError && <button onClick={() => setModelAttempt(value => value + 1)}>重试读取模型</button>}
        {(nativeOwned || !session?.replySupported) && <p className="kb-model-note">{nativeOwned ? "原生 CLI 已连接，请切换到原生 CLI 输入；此处草稿保留。" : liveMode ? "先查看原端状态；空闲且无待处理事项时可发送，模型选择仅用于下一轮。" : session?.replyReason || "原会话暂不可访问"}</p>}
        {receipt && <div className="kb-receipt" role="status">{receipt.status === "running" ? receipt.stopRequested ? "正在停止本轮，已返回内容保留" : "消息已提交，等待原工具" : receipt.status === "delivered" ? "已投递到原轮次，尚非完成结果" : receipt.status === "completed" ? "原会话已返回" : receipt.status === "cancelled" ? "本轮已停止；不会撤销已执行的操作" : receipt.status === "reviewed" ? "已人工核验，系统未确认投递结果" : "投递结果待核验"}{receipt.status === "reviewed" && receipt.reviewNote ? " · " + receipt.reviewNote : receipt.error && " · " + receipt.error}</div>}
        {receipt?.source === "local-unreserved" && <small className="kb-history-note">客户端核验记录，服务端原无预留回执。</small>}
        {sourceComposer.recoveryBlocked && <div className="kb-inline-error" role="alert">本标签页的投递记录无法恢复，可能存在未确认的消息。请先到原会话核验；确认后将替换无法读取的本地记录。核验前新草稿仅保存在页面内，刷新会丢失。<button onClick={() => sourceComposer.acknowledgeRecovery()}>已核验，继续</button></div>}
        {sourceComposer.error && !sourceComposer.recoveryBlocked && <p className="kb-inline-error" role="alert">{sourceComposer.error}</p>}
        {sourceComposer.stopError && <div className="kb-inline-error" role="alert">{sourceComposer.stopError}<button disabled={sourceComposer.checking} onClick={() => void verifyReply()}>{sourceComposer.checking ? "核验中…" : "核验本轮状态"}</button></div>}
        {codexStop?.phase === "requested" && <p className="kb-model-note" role="status">已请求原端停止，等待原会话状态确认；已执行的操作不会撤销。 <button type="button" onClick={() => void changed().catch(() => {})}>刷新状态</button></p>}
        {codexStop?.phase === "unknown" && <p className="kb-inline-error" role="alert">停止结果未确认：{codexStop.error}；请刷新状态或在原应用核验，不会自动重试。</p>}
        {sourceComposer.storageNote && <small className="kb-history-note" role="status">{sourceComposer.storageNote}</small>}
        {sourceComposer.sending && sourceComposer.request && <div className="kb-composer-bottom"><small>正在等待回执；停止等待不会取消原任务。</small><button type="button" onClick={sourceComposer.stopWaiting}>停止等待回执</button></div>}
        {(sourceComposer.request && !sourceComposer.sending || receipt?.status === "unconfirmed") && <div className="kb-composer-bottom"><small>上次投递待核验，暂不发送新消息。</small><button disabled={sourceComposer.checking} onClick={() => void verifyReply()}>{sourceComposer.checking ? "核验中…" : "核验投递"}</button></div>}
        {sid && typeof client.reviewMissingReply === "function" && missingCurrentRequest && sourceComposer.request &&
          <OriginalReplyReview key={JSON.stringify([task.id, sid, "missing", sourceComposer.request.id])} client={client} sessionId={sid}
            label="人工核验未记录请求" identity={{ requestId: sourceComposer.request.id }} missing={{ requestId: sourceComposer.request.id, text: sourceComposer.request.text, model: sourceComposer.request.model }}
            reviewed={result => { if (sourceComposer.request) sourceComposer.accept(sourceComposer.request, result); void changed().catch(() => {}); }} />}
        {sid && typeof client.reviewReply === "function" && reviewCurrentRequest && !missingCurrentRequest && sourceComposer.request &&
          <OriginalReplyReview key={JSON.stringify([task.id, sid, "request", sourceComposer.request.id])} client={client} sessionId={sid}
            label={reviewSeparateReceipt ? "人工核验当前请求" : undefined} identity={{ requestId: sourceComposer.request.id }} reviewed={result => {
              if (sourceComposer.request) sourceComposer.accept(sourceComposer.request, result);
              void changed().catch(() => {});
            }} />}
        {sid && typeof client.reviewReply === "function" && reviewSeparateReceipt && receipt &&
          <OriginalReplyReview key={JSON.stringify([task.id, sid, "receipt", receipt.id])} client={client} sessionId={sid}
            label={reviewCurrentRequest ? "人工核验已有回执" : undefined} identity={{ receiptId: receipt.id }} reviewed={result => {
              sourceComposer.acceptReviewed(result); void changed().catch(() => {});
            }} />}
        {(sourceComposer.request && !sourceComposer.sending || receipt?.status === "unconfirmed") && <small className="kb-history-note">原任务可能仍在执行，请先核对原会话和文件变更。也可在看板新建独立任务，但不会继承原会话，可能重复执行。</small>}
        {readErrors[task.id] && <p className="kb-inline-error" role="alert">{readErrors[task.id]} · 已显示的历史可能不是最新</p>}
        <div className="kb-mention-input kb-compose-input">
          <ComposerExpandButton {...composerExpansion} disabled={task.disposition !== "active"} />
          <textarea ref={composer} aria-label="补充需求" data-kb-compose-expanded={composerExpansion.expanded || undefined} placeholder={(liveMode ? liveReady : session?.replySupported) ? "向当前会话补充需求…" : "可先写草稿，原会话可回复后由你发送…"} value={draft} maxLength={16000} onChange={e => sourceComposer.update({ text: e.target.value })} onKeyDown={e => { if (ime.isComposingKey(e)) return; recall.keyDown(e); composerExpansion.keyDown(e); if (!e.defaultPrevented && isSendShortcut(e, sendShortcut.mode)) { e.preventDefault(); if (!e.repeat) void send(); } }} disabled={task.disposition !== "active"} />
        </div>
        {recall.search}
        {recall.notice}
        <ConversationComposerFooter key={task.id} active={active && !nativeView}
          expandedChildren={task.source === "session" && client.draftScope?.() && <>
            {!isLegacyOpenCodeCard(task) && <DshMarkReview key={JSON.stringify([client.draftScope(), task.id, sid])} client={client} task={task} organize={organize}
              disabled={!available || writing || !!sourceComposer.request || sourceComposer.recoveryBlocked} />}
            {available && !writing && <PortableSessionDraft key={JSON.stringify([client.draftScope(), task.id, sid, task.revision])}
              task={task} client={client} composer={sourceComposer} />}
          </>}
          hint={<>{!(liveMode ? liveReady : session?.replySupported) || receipt?.status === "running" ? "可先写草稿，不会自动发送" : sendShortcut.mode === "enter" ? "Enter 发送 · Shift+Enter 换行" : "⌘/Ctrl+Enter 发送 · Enter 换行"} · / 操作</>}
          actions={<>
          {recall.searchButton}
          {receipt?.status === "running" && (receipt.canStop || receipt.stopRequested || sourceComposer.stopping) && <button data-kb-stop-current disabled={sourceComposer.stopping || receipt.stopRequested} title="停止当前轮次 · ⌘/Ctrl+.；仅停止看板发起的本轮续聊，不撤销已完成操作" onClick={() => void stopReply()}>{sourceComposer.stopping || receipt.stopRequested ? "停止中…" : "停止回复"}</button>}
          {canInterruptCodex && <button type="button" data-kb-stop-current disabled={!available || codexStop?.phase === "pending" || codexStop?.phase === "requested"} title="停止原 Codex 会话的当前轮次 · ⌘/Ctrl+.；已执行操作不会撤销" onClick={() => void stopCodexLive()}>{codexStop?.phase === "pending" ? "停止中…" : codexStop?.phase === "requested" ? "等待原端停止…" : codexStop?.phase === "unknown" ? "再次请求停止" : "停止原会话"}</button>}
          <button className="kb-primary" disabled={!canSend} onClick={() => void send()}>{sourceComposer.sending ? "提交中…" : session?.replyMode === "steer" ? "补充当前轮次 ↑" : "发送 ↑"}</button></>}>
        <SendShortcutSelect value={sendShortcut} />
        {(liveMode || session?.replySupported) && !nativeLiveReply && session?.replyMode !== "live-start" && !modelError && <p className="kb-model-note">{choices?.note || "正在读取模型选项…"}</p>}
        {receipt?.requestedModel && <p className="kb-model-note">已请求模型：{receipt.requestedModel} · 实际使用以原会话记录为准</p>}
        <details className="kb-native"><summary>原会话入口与连接说明</summary><p>{session?.statusReason}</p><code>{session?.cwd}</code>{session?.url && <a href={session.url}>打开原应用</a>}{session?.resumeCommand && <><code>{session.resumeCommand}</code><CopyText key={session.resumeCommand} text={session.resumeCommand} label="复制原生续聊命令" /><small>请在相同工程和原配置中使用；若原会话仍在运行，请回原窗口处理，避免并发。</small></>}</details>
        {["codex", "claude", "qoder"].includes(task.tool) && task.disposition === "active" && <SessionAdoption key={"adoption:" + task.id} task={task} client={client}
          available={available && !nativeOwned && !sourceComposer.recoveryBlocked && !sourceComposer.sending && !sourceComposer.request && !["running", "unconfirmed", "delivered"].includes(receipt?.status || "")}
          held={adoptionHolds[task.id]} hold={value => setAdoptionHolds(old => ({ ...old, [task.id]: value }))}
          adopted={value => { setAcceptedTask(value); void changed().catch(() => {}); }} />}
        {["codex", "claude", "opencode"].includes(task.tool) && task.disposition === "active" && openTask && <SessionBranch key={"branch:" + task.id} task={task} client={client} available={available} changed={changed} openTask={openTask} />}
        </ConversationComposerFooter>
      </div>}
      </div></Activity>
      {active && switching && openTask && <TaskQuickSwitcher key={"switcher:" + task.id} client={client} tasks={tasks} currentId={task.id} close={() => setSwitching(false)} select={openTask} />}
    </>;
  return <ConversationPortal surface={surface}>{content}</ConversationPortal>;
}
