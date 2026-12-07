import { version as boardVersion } from "../package.json";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createLocalSessionClient, type BoardTask, type BoardSnapshot, type TaskAction, type TaskPriority, type TaskWrite } from "./local-session-client";
import { TASK_CARD_BATCH, TASK_LANES, TOOL_NAMES, BOARD_SOURCE_NAMES, duplicateTaskLabels, projectPathKey, taskProjectKey, selectTasks, taskFilterFacets, isStale, mergeBoardSnapshot, taskAttentionPriority, taskPrimaryAction, taskCompletionBlock, taskTime, type BoardView } from "./task-board-model";
import { Search, RefreshCw, Plus, Ellipsis, Columns3, FolderClosed, Grid2X2 } from "lucide-react";
import { TaskConversation } from "./TaskConversation";
import type { ConversationSearchTransfer } from "./conversation-search-transfer";
import { TaskWorkspace } from "./TaskWorkspace";
import { TaskCard } from "./TaskCard";
import { TaskQuadrant } from "./TaskQuadrant";
import { TaskPriorityDialog } from "./TaskPriorityDialog";
import { EMPTY_PRIORITY, PRIORITY_QUADRANTS, UNASSESSED, localPriorityDate, taskPriorityReview, taskQuadrant } from "./task-priority";
import { BoardLaneMotion } from "./BoardLaneMotion";
import { createCardStreamSlots } from "./TaskCardStream";
import { useBoardNavigation } from "./board-navigation";
import { connectLocalBoardHost } from "./local-board-host";
import { TaskQuickSwitcher } from "./TaskQuickSwitcher";
import { TaskBoardHistory } from "./TaskBoardHistory";
import type { HistoryLocation } from "./task-conversation-route";
import { rememberTaskVisit } from "./task-switcher";
import { useImeKeyboardGuard } from "./conversation-keyboard";
import { temporaryReadFailure } from "./local-read-failure";
import { confirmedRunInTask } from "./run-sync";
import { useTaskResultNotices } from "./use-task-result-notices";
import { useSearchComposition } from "./search-composition";
import "./task-board.css";
import { connectDshBoardSessions, type BoardCard, type DshBoardSnapshot } from "./dsh-board-sessions";
import { connectKanbanAppearance, kanbanHost } from "./kanban-host";
import "./kanban-host.css";
import "./dsh-board.css";

const VIEWS: {id: BoardView; label: string}[] = [{id:"active",label:"全部任务"},{id:"attention",label:"需我处理"},{id:"stale",label:"长期未动"},{id:"archive",label:"已归档"},{id:"trash",label:"回收站"}];
type Draft = TaskWrite & { edit?: boolean };
type BoardGroup = "project" | "lane" | "priority";
type BoardColumn = { key: string; tasks: BoardCard[] };
type BoardFilters = { project: string; tool: string };
function saveBoardFilters(key: string, value: BoardFilters) {
  try {
    if (value.project || value.tool) window.sessionStorage.setItem(key, JSON.stringify(value));
    else window.sessionStorage.removeItem(key);
  } catch { /* Filtering remains available when tab storage is full or disabled. */ }
}
const EMPTY_FILTERS: BoardFilters = { project: "", tool: "" };
const BOARD_GROUP_KEY = "newma.kanban.group.v1";
const BOARD_STREAM_KEY = "newma.kanban.card-output.v1";
const EMPTY_TASKS: BoardTask[] = [];
const projectColors = ["#2563eb", "#9333ea", "#059669", "#d97706", "#db2777", "#7c3aed", "#0d9488", "#ea580c"];
function projectColor(name: string) {
  let hash = 0;
  for (const character of name) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return projectColors[hash % projectColors.length];
}
function TaskSearch({ value, change }: { value: string; change: (value: string) => void }) {
  // Keep uncommitted IME edits local, without rerendering or filtering the matrix.
  const search = useSearchComposition(value, change, true);
  return <label className="kb-search"><Search size={15} aria-hidden="true" /><input aria-label="搜索任务" placeholder="搜索任务…"
    value={search.value} {...search.bind} /></label>;
}
export function TaskBoard() {
  const appearanceHost = useMemo(() => kanbanHost(window.location.href), []);
  const hostRead = !!appearanceHost && ["dsh", "desk"].includes(appearanceHost.host) && window.parent !== window;
  const client = useMemo(createLocalSessionClient, []);
  const [snapshot, setSnapshot] = useState<BoardSnapshot>();
  const [dshSnapshot, setDshSnapshot] = useState<DshBoardSnapshot>();
  const dshBridge = useRef<ReturnType<typeof connectDshBoardSessions>>(undefined);
  const [snapshotFresh, setSnapshotFresh] = useState(false);
  const [connected, setConnected] = useState(false);
  const streamSlots = useMemo(createCardStreamSlots, []);
  const [previewOutput, setPreviewOutput] = useState(() => {
    try { return window.localStorage.getItem(BOARD_STREAM_KEY) !== "off"; }
    catch { return true; }
  });
  function togglePreviewOutput() {
    const next = !previewOutput;
    setPreviewOutput(next);
    try { window.localStorage.setItem(BOARD_STREAM_KEY, next ? "on" : "off"); } catch { /* Use the page preference. */ }
  }
  const [syncMode, setSyncMode] = useState<"live" | "polling" | "paused">("polling");
  const [busy, setBusy] = useState(false);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [view, setView] = useState<BoardView>("active");
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [resultsOnly, setResultsOnly] = useState(false);
  const resultFilter = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [chosenFilters, setChosenFilters] = useState<{ scope: string; value: BoardFilters; pending: boolean; databaseId?: string; hostScope?: string }>();
  const [preferredGroup, setPreferredGroup] = useState<BoardGroup | undefined>(() => {
    try {
      const saved = window.localStorage.getItem(BOARD_GROUP_KEY);
      return saved === "project" || saved === "lane" || saved === "priority" ? saved : undefined;
    } catch { return undefined; }
  });
  const [sort, setSort] = useState("recent");
  const [batch, setBatch] = useState(false);
  const [selected, setSelected] = useState(new Set<string>());
  const [current, setCurrent] = useState("");
  const [workspace, setWorkspace] = useState<{ taskId: string; search?: ConversationSearchTransfer }>();
  const workspaceOrigin = useRef<HTMLElement | null>(null);
  const ime = useImeKeyboardGuard(current);
  const [switching, setSwitching] = useState(false);
  const [historySearch, setHistorySearch] = useState(false);
  const [historyTarget, setHistoryTarget] = useState<{ taskId: string; location: HistoryLocation & { requestId: string } }>();
  const [conversationMotion, setConversationMotion] = useState<"pointer" | "instant">("instant");
  const [hostAvailable, setHostAvailable] = useState(false);
  const [hostSelected, setHostSelected] = useState("");
  const host = useRef<ReturnType<typeof connectLocalBoardHost>>(undefined);
  const openSequence = useRef(0);
  const [expanded, setExpanded] = useState(new Set<string>());
  const [renderLimits, setRenderLimits] = useState<Record<string, number>>({});
  const [draft, setDraft] = useState<Draft>();
  const [formError, setFormError] = useState("");
  const [undo, setUndo] = useState<BoardTask[]>([]);
  const [dragIds, setDragIds] = useState<string[]>([]);
  const [dragTarget, setDragTarget] = useState("");
  const [menu, setMenu] = useState<string>();
  const [unassessedChoice, setUnassessedChoice] = useState<{ context: string; open: boolean }>();
  const [showCompleted, setShowCompleted] = useState(false);
  const [reviewOnly, setReviewOnly] = useState(false);
  const [priorityDate, setPriorityDate] = useState(() => localPriorityDate(new Date()));
  const [priorityTask, setPriorityTask] = useState<BoardTask>();
  const formDialog = useRef<HTMLDialogElement>(null);
  const boardRoot = useRef<HTMLElement>(null);
  const toolsMenu = useRef<HTMLDetailsElement>(null);
  const returnConversationFocus = useCallback((id: string, origin: HTMLElement | null) => {
    const card = [...(boardRoot.current?.querySelectorAll<HTMLElement>(".kb-card[data-kb-task-id]") || [])].find(node => node.dataset.kbTaskId === id);
    if (origin?.isConnected && origin.matches(".kb-completed-hit") && origin.dataset.kbTaskId === id) return origin;
    if (card) return origin?.isConnected && !origin.matches(":disabled") && card.contains(origin) ? origin : card;
    // Archived, filtered or not-yet-rendered cards must not reset the user's filters.
    return boardRoot.current?.querySelector<HTMLInputElement>('[aria-label="搜索任务"]') || null;
  }, []);
  const ghost = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  const pending = useRef(false);
  const boardRead = useRef<AbortController | null>(null);
  const connectionRead = useRef<AbortController | null>(null);
  const openRead = useRef<AbortController | null>(null);
  const cancelOpen = useCallback(() => {
    openRead.current?.abort(); openRead.current = null;
    return ++openSequence.current;
  }, []);
  const closeConversation = useCallback(() => { cancelOpen(); setCurrent(""); }, [cancelOpen]);
  const receiptReads = useRef(new Set<AbortController>());
  const refreshAgain = useRef(false);
  const mutation = useRef(false);
  const generation = useRef(0);
  const boardScope = useRef(client.draftScope?.());
  const formScope = useRef<string | undefined>(undefined);
  const [scopeVersion, setScopeVersion] = useState(0);
  const press = useRef<{task:BoardTask;x:number;y:number;startX:number;startY:number;type:string;timer?:ReturnType<typeof setTimeout>} | undefined>(undefined);
  const drag = useRef<string[]>([]);
  const suppressClick = useRef(0);
  const lastSelection = useRef<string | undefined>(undefined);
  const databaseId = snapshot && boardScope.current;
  const dshHost = appearanceHost?.host === "dsh";
  const hostScope = dshHost ? dshSnapshot?.filterScope : appearanceHost?.host || "local";
  const filterKey = databaseId && hostScope
    ? "newma.kanban.filters.v1:" + JSON.stringify([databaseId, appearanceHost?.parentOrigin, hostScope]) : undefined;
  const filterScope = filterKey ?? JSON.stringify([scopeVersion, databaseId, dshHost && !!dshSnapshot]);
  const savedFilters = useMemo(() => {
    if (!filterKey) return EMPTY_FILTERS;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(filterKey) || "null");
      return typeof saved?.project === "string" && saved.project.length <= 4096
        && (saved.tool === "" || typeof saved.tool === "string" && Object.hasOwn(BOARD_SOURCE_NAMES, saved.tool))
        ? { project: projectPathKey(saved.project), tool: saved.tool as string } : EMPTY_FILTERS;
    } catch { return EMPTY_FILTERS; }
  }, [filterKey]);
  // A user can select a host project before the local database finishes opening.
  const bindPending = !!filterKey && !!chosenFilters?.pending
    && (!chosenFilters.databaseId || chosenFilters.databaseId === databaseId)
    && chosenFilters.hostScope === hostScope;
  const { project, tool } = chosenFilters && (chosenFilters.scope === filterScope || bindPending) ? chosenFilters.value : savedFilters;
  useEffect(() => {
    if (!bindPending || !filterKey || !chosenFilters) return;
    saveBoardFilters(filterKey, chosenFilters.value);
    setChosenFilters({ ...chosenFilters, scope: filterKey, pending: false });
  }, [bindPending, filterKey, chosenFilters]);
  const changeFilters = (value: BoardFilters) => {
    setChosenFilters({ scope: filterScope, value, pending: !filterKey, databaseId, hostScope });
    if (filterKey) saveBoardFilters(filterKey, value);
  };
  const tasks = snapshot?.tasks || EMPTY_TASKS;
  const boardCards = useMemo(() => {
    if (!dshSnapshot) return tasks;
    const dshCards = new Map(dshSnapshot.cards.map(card => [card.id, card]));
    for (const card of dshSnapshot.history?.cards ?? []) {
      if (!dshCards.has(card.id)) dshCards.set(card.id, card);
    }
    return [...tasks, ...dshCards.values()];
  }, [tasks, dshSnapshot]);
  const duplicateLabels = useMemo(() => duplicateTaskLabels(boardCards), [boardCards]);
  const hasCatalog = !!(snapshot || dshSnapshot);
  const emptyBoard = !!snapshot && boardCards.length === 0;
  const group = preferredGroup ?? (emptyBoard ? "lane" : "project");
  const { pending: resultUpdates, markRead: markResultRead } = useTaskResultNotices(client, tasks);
  const readResult = useCallback((id: string) => {
    if (resultsOnly) resultFilter.current?.focus({ preventScroll: true });
    markResultRead(id);
  }, [resultsOnly, markResultRead]);
  // Staleness changes with time, but an unchanged live snapshot need not re-filter
  // every card several times a second. Recheck it at most once per minute.
  const freshnessMinute = Math.floor(Date.now() / 60000);
  const staleAsOf = freshnessMinute * 60000;
  const filteredRows = useMemo(() => selectTasks(boardCards, { view, query, tool, project }, staleAsOf), [boardCards, staleAsOf, view, query, tool, project]);
  const resultCount = useMemo(() => filteredRows.filter(task => resultUpdates.has(task.id)).length, [filteredRows, resultUpdates]);
  const activeQuadrants = group === "priority" && view === "active";
  const reviewFiltered = group === "priority" && reviewOnly;
  const hideCompleted = activeQuadrants && !showCompleted;
  const completedMatches = useMemo(() => activeQuadrants
    ? filteredRows.filter(task => task.lane === "done" && (!resultsOnly || resultUpdates.has(task.id)))
    : [], [activeQuadrants, filteredRows, resultsOnly, resultUpdates]);
  const completedCount = completedMatches.length;
  const visibleRows = useMemo(() => filteredRows.filter(task =>
    (!hideCompleted || task.lane !== "done") && (!resultsOnly || resultUpdates.has(task.id))),
  [hideCompleted, filteredRows, resultsOnly, resultUpdates]);
  const reviewDates = useMemo(() => {
    const dates = new Map<string, string>();
    if (group === "priority") for (const task of visibleRows) {
      if (task.source !== "dsh" && taskPriorityReview(task, priorityDate)) {
        const date = task.priority?.reviewOn;
        dates.set(task.id, date && date <= priorityDate ? date : "9999-12-31");
      }
    }
    return dates;
  }, [group, priorityDate, visibleRows]);
  const rows = useMemo(() => {
    const filtered = reviewFiltered ? visibleRows.filter(task => reviewDates.has(task.id)) : [...visibleRows];
    const priority = view === "attention" ? new Map(filtered.map(task => [task.id, taskAttentionPriority(task)])) : undefined;
    return filtered.sort((a, b) => (reviewFiltered ? reviewDates.get(a.id)!.localeCompare(reviewDates.get(b.id)!) : 0)
      || (activeQuadrants ? Number(a.lane === "done") - Number(b.lane === "done") : 0)
      || (priority ? priority.get(a.id)! - priority.get(b.id)! : 0)
      || (sort === "title" ? a.title.localeCompare(b.title, "zh-CN")
        : (Date.parse(taskTime(b)) || 0) - (Date.parse(taskTime(a)) || 0)));
  }, [activeQuadrants, reviewDates, reviewFiltered, sort, view, visibleRows]);
  const localRows = useMemo(() => rows.filter((row): row is BoardTask => row.source !== "dsh"), [rows]);
  const sections = useMemo(() => {
    if (group === "priority") return [];
    const projects = new Map<string, { id: string; title: string; tasks: BoardCard[] }>();
    if (group === "lane") projects.set("", { id: "", title: "", tasks: rows });
    else for (const task of rows) {
      const id = taskProjectKey(task), found = projects.get(id);
      if (found) found.tasks.push(task);
      else projects.set(id, { id, title: task.project || "未分组", tasks: [task] });
    }
    return [...projects.values()].sort((a, b) => (view === "attention" ? taskAttentionPriority(a.tasks[0]!) - taskAttentionPriority(b.tasks[0]!) : 0)
      || a.title.localeCompare(b.title, "zh-CN") || a.id.localeCompare(b.id)).map(section => {
      const lanes = new Map<string, BoardCard[]>();
      for (const task of section.tasks) {
        const lane = lanes.get(task.lane);
        if (lane) lane.push(task); else lanes.set(task.lane, [task]);
      }
      return { ...section, columns: TASK_LANES.map(lane => ({ ...lane,
        key: group === "lane" ? lane.id : JSON.stringify([section.id, lane.id]), tasks: lanes.get(lane.id) || EMPTY_TASKS })) };
    });
  }, [rows, group, view]);
  const priorityColumns = useMemo(() => {
    if (group !== "priority") return [];
    const groups = new Map<string, BoardCard[]>();
    for (const task of rows) {
      const key = taskQuadrant(task);
      const bucket = groups.get(key);
      if (bucket) bucket.push(task); else groups.set(key, [task]);
    }
    return [...PRIORITY_QUADRANTS.map(cell => ({ key: cell.id, tasks: groups.get(cell.id) ?? EMPTY_TASKS })),
      { key: UNASSESSED, tasks: groups.get(UNASSESSED) ?? EMPTY_TASKS }];
  }, [group, rows]);
  const unassessed = priorityColumns.find(column => column.key === UNASSESSED);
  const quadrantColumns = priorityColumns.slice(0, PRIORITY_QUADRANTS.length);
  const unassessedCount = unassessed?.tasks.length ?? 0;
  const readOnlyCount = unassessed?.tasks.filter(task => task.source === "dsh").length ?? 0;
  const unassessedContext = JSON.stringify([filterScope, view, query.trim(), project, tool, resultsOnly, showCompleted, reviewFiltered]);
  const unassessedOpen = unassessedChoice?.context === unassessedContext
    ? unassessedChoice.open : unassessedCount > 0 && (reviewFiltered || rows.length === unassessedCount);
  const remainingAssessments = priorityTask && unassessed?.tasks.some(task => task.id === priorityTask.id)
    ? unassessed.tasks.filter((task): task is BoardTask => task.source !== "dsh") : [];
  const assessedIndex = remainingAssessments.findIndex(task => task.id === priorityTask?.id);
  const nextAssessment = assessedIndex >= 0 && remainingAssessments.length > 1
    ? remainingAssessments[(assessedIndex + 1) % remainingAssessments.length] : undefined;
  const navigationSections = group === "priority" ? [
    { id: "priority", columns: quadrantColumns, matrixColumns: 2 },
    ...(unassessedOpen && unassessed ? [{ id: UNASSESSED, columns: [unassessed] }] : []),
  ] : sections;
  const columns = useMemo(() => group === "priority"
    ? (unassessedOpen ? priorityColumns : priorityColumns.slice(0, PRIORITY_QUADRANTS.length))
    : sections.flatMap(section => section.columns), [sections, group, priorityColumns, unassessedOpen]);
  // Batch actions include the full contents of open columns, including later pages.
  const selectableRows = useMemo(() => group === "priority" && !unassessedOpen
    ? localRows.filter(task => taskQuadrant(task) !== UNASSESSED)
    : localRows, [group, localRows, unassessedOpen]);
  const selectedRows = useMemo(() => selected.size ? selectableRows.filter(task => selected.has(task.id)) : [],
    [selectableRows, selected]);
  const selectableRowsRef = useRef(selectableRows); selectableRowsRef.current = selectableRows;
  const laneRows = useMemo(() => new Map(columns.map(column => [column.key, column.tasks])), [columns]);
  const navigateCards = useBoardNavigation(boardRoot, rows, renderLimits, setRenderLimits, navigationSections);
  const facetTasks = useMemo(() => resultsOnly ? boardCards.filter(task => resultUpdates.has(task.id)) : boardCards, [boardCards, resultsOnly, resultUpdates]);
  const facets = useMemo(() => taskFilterFacets(facetTasks, { view, query, tool, project }, staleAsOf), [facetTasks, staleAsOf, view, query, tool, project]);
  const task = tasks.find(t => t.id === current);
  const tasksRef = useRef(tasks); tasksRef.current = tasks;
  const selectedRef = useRef(selected); selectedRef.current = selected;
  const columnsRef = useRef(columns); columnsRef.current = columns;
  const renderLimitsRef = useRef(renderLimits); renderLimitsRef.current = renderLimits;
  const currentRef = useRef(current); currentRef.current = current;
  const projects = useMemo(() => [...new Map(boardCards.map(t => [taskProjectKey(t), t.project || "未分组"])).entries()], [boardCards]);
  const projectOptions = useMemo(() => {
    const options = new Map(facets.projects);
    if (project && !options.has(project)) options.set(project, { name: projects.find(([id]) => id === project)?.[1] || project, count: 0 });
    const duplicates = new Map<string, number>();
    for (const option of options.values()) duplicates.set(option.name, (duplicates.get(option.name) || 0) + 1);
    const suffixes = new Map<string, number>();
    for (const [id, option] of options) {
      const key = option.name + " · " + id.split("/").slice(-2).join("/");
      suffixes.set(key, (suffixes.get(key) || 0) + 1);
    }
    return [...options].sort((a, b) => a[1].name.localeCompare(b[1].name, "zh-CN") || a[0].localeCompare(b[0])).map(([id, value]) => ({
      id, ...value, label: (duplicates.get(value.name) || 0) > 1
        ? value.name + " · " + (suffixes.get(value.name + " · " + id.split("/").slice(-2).join("/")) === 1 ? id.split("/").slice(-2).join("/") : id)
        : value.name,
    }));
  }, [facets.projects, project, projects]);
  const hasFilters = !!(query || tool || project || resultsOnly || reviewFiltered || view !== "active");
  const resetFilters = () => { setQuery(""); changeFilters(EMPTY_FILTERS); setView("active"); setResultsOnly(false); setReviewOnly(false); };
  const changeGroup = (next: BoardGroup) => {
    if (group !== next) {
      clearTimeout(press.current?.timer);
      press.current = undefined;
      drag.current = [];
      setDragIds([]); setDragTarget(""); setMenu(undefined);
      if (next !== "priority") setReviewOnly(false);
    }
    setPreferredGroup(next);
    try { window.localStorage.setItem(BOARD_GROUP_KEY, next); } catch { /* The current grouping still applies. */ }
  };

  const syncScope = useCallback(() => {
    const scope = client.draftScope?.();
    if (boardScope.current === scope) return false;
    if (boardScope.current) setChosenFilters(undefined);
    boardScope.current = scope; generation.current++; cancelOpen();
    clearTimeout(press.current?.timer); press.current = undefined; drag.current = []; setDragIds([]); setDragTarget("");
    for (const controller of receiptReads.current) controller.abort();
    receiptReads.current.clear();
    setSnapshot(undefined); setSnapshotFresh(false); setCurrent(""); setHostSelected(""); setWorkspace(undefined);
    setSelected(new Set()); setExpanded(new Set()); setRenderLimits({}); setUndo([]); setSwitching(false); setHistorySearch(false); setMenu(undefined); setResultsOnly(false);
    setPriorityTask(undefined); setUnassessedChoice(undefined); setShowCompleted(false); setReviewOnly(false);
    if (formScope.current !== scope) setFormError("任务库已切换，草稿保留；请复制后在新任务库重新创建。");
    setScopeVersion(version => version + 1);
    return true;
  }, [client, cancelOpen]);
  const refresh = useCallback(async () => {
    if (pending.current) { refreshAgain.current = true; return undefined; }
    if (mutation.current) return undefined;
    refreshAgain.current = false;
    syncScope();
    pending.current = true; setBusy(true);
    const revision = generation.current;
    const scope = client.draftScope?.();
    const controller = new AbortController();
    boardRead.current = controller;
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
    try {
      const data = await client.board(controller.signal);
      if (controller.signal.aborted) return undefined;
      if (scope !== client.draftScope?.()) { if (alive.current) syncScope(); return undefined; }
      if (alive.current && generation.current === revision) { setSnapshot(old => mergeBoardSnapshot(old, data)); setSnapshotFresh(true); setError(""); return data; }
    } catch (e) {
      if (scope !== client.draftScope?.()) { if (alive.current) syncScope(); return; }
      if (alive.current && generation.current === revision) {
        setSnapshotFresh(false); setError(timedOut ? "任务列表读取超时，请重试刷新。" : e instanceof Error ? e.message : "读取失败");
        if (!temporaryReadFailure(e)) { setConnected(false); closeConversation(); setSnapshot(undefined); }
      }
    } finally {
      clearTimeout(deadline);
      if (boardRead.current === controller) boardRead.current = null;
      pending.current = false;
      if (alive.current) {
        setBusy(false);
        if (refreshAgain.current && !mutation.current) void refresh();
      }
    }
  }, [client, syncScope, closeConversation]);
  const refreshTask = useCallback(async (taskId: string, expectedRunId?: string) => {
    if (!expectedRunId && !snapshotFresh) {
      if (!(await refresh())) throw Error("本卡状态尚未同步");
      return;
    }
    // Conversation changes belong to one card, not the whole catalog.
    if (syncScope() || mutation.current) throw Error("本卡状态尚未同步");
    const scope = client.draftScope?.();
    const controller = new AbortController(); receiptReads.current.add(controller);
    const deadline = setTimeout(() => controller.abort(), 15000);
    const valid = () => alive.current && !controller.signal.aborted && scope === client.draftScope?.() && !mutation.current;
    try {
      const row = await client.task(taskId, controller.signal);
      if (!valid() || row.id !== taskId) throw Error("本卡状态尚未同步");
      if (expectedRunId && !(await confirmedRunInTask(client, row, expectedRunId)) || !valid())
        throw Error("本卡状态尚未同步");
      setSnapshot(old => old ? mergeBoardSnapshot(old, { ...old, tasks: old.tasks.some(task => task.id === taskId)
        ? old.tasks.map(task => task.id === taskId ? row : task) : [...old.tasks, row] }) : old);
    } finally {
      clearTimeout(deadline); receiptReads.current.delete(controller);
    }
  }, [client, refresh, syncScope, snapshotFresh]);
  const refreshConversation = useCallback(async (expectedRunId?: string) => {
    const id = currentRef.current;
    await refreshTask(id, expectedRunId);
    if (id !== currentRef.current) throw Error("本卡状态尚未同步");
  }, [refreshTask]);
  const connect = useCallback(async () => {
    if (connectionRead.current) return;
    const controller = new AbortController();
    connectionRead.current = controller;
    const deadline = setTimeout(() => controller.abort(), 15000);
    setBusy(true);
    try {
      await client.connect(controller.signal);
      if (!alive.current || controller.signal.aborted) return;
      syncScope(); setConnected(true); await refresh();
    } catch (e) {
      if (alive.current && connectionRead.current === controller) {
        setError(controller.signal.aborted ? "看板读取超时，请重试。" : e instanceof Error ? e.message : "看板读取失败");
      }
    } finally {
      clearTimeout(deadline);
      if (connectionRead.current === controller) {
        connectionRead.current = null;
        if (alive.current) setBusy(false);
      }
    }
  }, [client, syncScope, refresh]);
  useEffect(() => { alive.current = true; return () => {
    alive.current = false; connectionRead.current?.abort(); connectionRead.current = null; boardRead.current?.abort(); cancelOpen();
    for (const controller of receiptReads.current) controller.abort();
    receiptReads.current.clear();
  }; }, [cancelOpen]);
  // A bound host opens the catalog, not a CLI, reply, or handoff operation.
  useEffect(() => {
    const bridge = appearanceHost && connectDshBoardSessions(appearanceHost, next => {
      if (!next) setChosenFilters(undefined);
      setDshSnapshot(next);
    });
    dshBridge.current = bridge;
    const disconnect = connectKanbanAppearance(hostRead ? () => { bridge?.bind(); void connect(); } : undefined, bridge?.requestSnapshot);
    return () => { bridge?.close(); dshBridge.current = undefined; disconnect?.(); };
  }, [appearanceHost, hostRead, connect]);
  const showDshHistory = (!tool || tool === "dsh") && !resultsOnly && view !== "trash";
  useEffect(() => {
    dshBridge.current?.setHistoryFilter(showDshHistory ? { query: query.trim(), project, view } : undefined);
  }, [appearanceHost, connect, project, query, showDshHistory, view]);
  const dshHistory = dshSnapshot?.history;
  const dshResultsKnown = !dshHost || !showDshHistory || (dshSnapshot && (!dshSnapshot.hasMore ||
    (dshHistory?.status === "ready" && !dshHistory.hasMore && dshHistory.filter.query === query.trim() &&
      dshHistory.filter.project === project && dshHistory.filter.view === view)));
  const emptyFilteredView = group === "priority" && hasFilters && snapshotFresh && !error && !rows.length && dshResultsKnown;
  const onlyCompleted = emptyFilteredView && hideCompleted && !reviewFiltered && completedCount > 0;
  const noMatches = emptyFilteredView && !onlyCompleted;
  const completedToggle = !onlyCompleted && !reviewFiltered && (completedCount > 0 || activeQuadrants && showCompleted);
  const activeSelects = Number(!!project) + Number(!!tool) + Number(view !== "active");
  const includesDsh = (!tool || tool === "dsh") && !resultsOnly;
  const catalogAttention = dshHistory?.filter.query === query.trim() && dshHistory.filter.project === project
    ? dshHistory.attentionCount : undefined;
  let attentionLabel = hasCatalog ? String(facets.views.attention) : "—";
  if (includesDsh && dshSnapshot?.attentionAvailable === false) {
    attentionLabel = "本机 " + (facets.views.attention - facets.dshAttention) + " · DSH 待核验";
  } else if (includesDsh && dshSnapshot?.hasMore) {
    attentionLabel = catalogAttention === undefined ? "已载入 " + facets.views.attention
      : String(facets.views.attention - facets.dshAttention + catalogAttention);
  } else if (includesDsh && hasCatalog && appearanceHost?.host === "dsh" && !dshSnapshot) {
    attentionLabel = "本机 " + facets.views.attention;
  }
  function reloadBoard() {
    dshBridge.current?.requestSnapshot();
    void (connected ? refresh() : connect());
  }
  const openDsh = useCallback(async (nativeId: string) => {
    const bridge = dshBridge.current;
    if (!bridge) return;
    try { await bridge.open(nativeId); }
    catch (reason) {
      if (dshBridge.current === bridge) setNotice(reason instanceof Error ? reason.message : "DSH 打开结果待核验");
    }
  }, []);
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!toolsMenu.current?.contains(event.target as Node)) toolsMenu.current?.removeAttribute("open"); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !toolsMenu.current?.open) return;
      event.preventDefault(); event.stopPropagation();
      toolsMenu.current.open = false;
      toolsMenu.current.querySelector("summary")?.focus();
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape, true);
    return () => { window.removeEventListener("pointerdown", outside); window.removeEventListener("keydown", escape, true); };
  }, []);
  useEffect(() => {
    const connection = connectLocalBoardHost(setHostAvailable); host.current = connection;
    return () => { cancelOpen(); host.current = undefined; connection?.close(); };
  }, [cancelOpen]);
  useEffect(() => { if (hostAvailable) setWorkspace(undefined); }, [hostAvailable]);
  useEffect(() => {
    if (!connected) return;
    const scope = client.draftScope?.();
    let controller: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined, watchdog: ReturnType<typeof setTimeout> | undefined;
    let live = false, stopped = false;
    function start() {
      clearTimeout(retry); clearTimeout(watchdog); controller?.abort(); live = false;
      if (document.hidden) { setSyncMode("paused"); return; }
      setSyncMode("polling");
      controller = new AbortController();
      const signal = controller.signal;
      const offline = () => {
        if (stopped) return;
        clearTimeout(watchdog); live = false; setSyncMode("polling"); setSnapshotFresh(false);
        void refresh();
        retry = setTimeout(start, 30000);
      };
      const activity = () => {
        if (stopped || signal.aborted) return;
        clearTimeout(watchdog);
        watchdog = setTimeout(() => { if (!stopped && !signal.aborted) { controller?.abort(); offline(); } }, 30000);
      };
      activity();
      void client.watchBoard(data => {
        if (stopped || signal.aborted) return;
        if (scope !== client.draftScope?.()) { syncScope(); return; }
        live = true; setSyncMode("live");
        if (!mutation.current) {
          generation.current++;
          setSnapshot(old => mergeBoardSnapshot(old, data));
          setSnapshotFresh(true); setError("");
        }
      }, signal, activity).catch(() => {
        if (stopped || signal.aborted) return;
        if (scope !== client.draftScope?.()) { syncScope(); return; }
        // Read-only fallback; never replay a task mutation or reply.
        offline();
      });
    }
    start();
    const timer = setInterval(() => { if (!live && !document.hidden) void refresh(); }, 10000);
    const visible = () => { start(); if (!document.hidden) void refresh(); };
    document.addEventListener("visibilitychange", visible);
    return () => { stopped = true; controller?.abort(); clearTimeout(retry); clearTimeout(watchdog); clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [connected, refresh, client, syncScope, scopeVersion]);
  useEffect(() => {
    const counts = Object.fromEntries([...laneRows].map(([key, tasks]) => [key, tasks.length]));
    if (![...expanded].some(id => (renderLimits[id] ?? TASK_CARD_BATCH) < (counts[id] ?? 0))) return;
    const frame = window.requestAnimationFrame(() => setRenderLimits(old => {
      const next = { ...old };
      for (const id of expanded) if (counts[id]) next[id] = Math.min((old[id] ?? TASK_CARD_BATCH) + TASK_CARD_BATCH, counts[id]);
      return next;
    }));
    return () => window.cancelAnimationFrame(frame);
  }, [expanded, renderLimits, laneRows]);
  useEffect(() => { setSelected(new Set()); lastSelection.current = undefined; setExpanded(new Set()); setRenderLimits({}); }, [view, query, tool, project]);
  useEffect(() => {
    setSelected(previous => {
      if (!previous.size) return previous;
      const visible = new Set(selectableRows.filter(task => previous.has(task.id)).map(task => task.id));
      return visible.size === previous.size ? previous : visible;
    });
  }, [selectableRows]);
  useEffect(() => {
    if (group !== "priority" && !priorityTask) return;
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const now = new Date();
      setPriorityDate(localPriorityDate(now));
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(update, midnight.getTime() - now.getTime());
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", update); };
  }, [group, priorityTask]);
  useEffect(() => {
    if (!connected) { setSwitching(false); return; }
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat || event.altKey
        || (event.ctrlKey && event.metaKey) || current || draft || priorityTask || workspace) return;
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault(); setSwitching(true);
      }
    };
    window.addEventListener("keydown", shortcut); return () => window.removeEventListener("keydown", shortcut);
  }, [connected, current, draft, priorityTask, workspace]);
  useEffect(() => {
    if (draft && !formDialog.current?.open) formDialog.current?.showModal();
    if (!draft && formDialog.current?.open) formDialog.current.close();
  }, [!!draft]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 8000);
    return () => clearTimeout(timer);
  }, [notice]);

  const organize = useCallback(async (targets: BoardTask[], action: TaskAction) => {
    if (!targets.length || mutation.current || !snapshotFresh) return;
    if (boardScope.current !== client.draftScope?.()) { syncScope(); return; }
    const skippedLocally: { id: string; reason: string }[] = [];
    if (action === "done") {
      targets = targets.filter(task => {
        const reason = taskCompletionBlock(task, snapshot?.processError);
        if (reason) skippedLocally.push({ id: task.id, reason });
        return !reason;
      });
      if (!targets.length) {
        setUndo([]);
        setNotice("未修改任务；跳过 " + skippedLocally.length + " 项：" + [...new Set(skippedLocally.map(task => task.reason))].join("；"));
        return;
      }
    }
    const scope = boardScope.current;
    mutation.current = true; generation.current++; setWriting(true); setMenu(undefined);
    try {
      const result = await client.changeTasks(targets.map(t => ({ id:t.id, revision:t.revision })), action);
      if (!alive.current) return;
      if (scope !== client.draftScope?.()) { syncScope(); return; }
      const changedById = new Map(result.changed.map(task => [task.id, task]));
      setSnapshot(old => old ? { ...old, tasks: old.tasks.map(t => {
        const next = changedById.get(t.id);
        return next ? { ...t, ...next } : t;
      }) } : old);
      setUndo(action === "archive" || action === "trash" ? result.changed : []);
      setSelected(new Set());
      const labels:Record<TaskAction,string>={archive:"已归档",trash:"已移入回收站",restore:"已恢复",todo:"已移到待办",incomplete:"已退回未完成",review:"已移到待确认",done:"已确认完成"};
      const skipped = [...skippedLocally, ...result.skipped];
      setNotice((result.changed.length ? labels[action] + " " + result.changed.length + " 项" : "未修改任务") +
        (skipped.length ? "；跳过 " + skipped.length + " 项：" + [...new Set(skipped.map(s=>s.reason))].join("；") : ""));
    } catch(e) { if(alive.current){ if (scope !== client.draftScope?.()) syncScope(); setNotice((e instanceof Error?e.message:"操作结果未确认")+"；请刷新核验，不自动重试"); } }
    finally { mutation.current=false;if(alive.current){setWriting(false);void refresh();} }
  },[client,refresh,snapshot?.processError,snapshotFresh,syncScope]);
  const organizeRef = useRef(organize); organizeRef.current = organize;
  const assessPriority = useCallback((task: BoardTask) => {
    if (syncScope()) return;
    setMenu(undefined);
    setPriorityTask(task);
  }, [syncScope]);
  const closePriority = useCallback(() => {
    const id = priorityTask?.id;
    setPriorityTask(undefined);
    if (id) requestAnimationFrame(() => returnConversationFocus(id, null)?.focus({ preventScroll: true }));
  }, [priorityTask?.id, returnConversationFocus]);
  const savePriority = useCallback(async (target: BoardTask, priority: TaskPriority) => {
    if (mutation.current || !snapshotFresh) throw new Error("看板正在更新，请刷新后重新评估");
    if (syncScope()) throw new Error("任务库已切换，请重新选择卡片");
    const scope = boardScope.current;
    mutation.current = true; generation.current++; setWriting(true); setMenu(undefined);
    try {
      const changed = await client.setTaskPriority(target, priority);
      if (!alive.current) return;
      if (scope !== client.draftScope?.()) { syncScope(); throw new Error("任务库已切换，请重新选择卡片"); }
      setSnapshot(old => old ? mergeBoardSnapshot(old, {
        ...old, tasks: old.tasks.map(task => {
          if (task.id !== changed.id || (task.priorityRevision ?? 0) > (changed.priorityRevision ?? 0)) return task;
          // This receipt only contains priority fields. Keep the full-row version
          // if progress also changed, so a later board read can reconcile it.
          const revision = changed.revision === task.revision + 1 ? changed.revision : task.revision;
          return { ...task, ...changed, revision };
        }),
      }) : old);
      setNotice("已保存优先级");
    } catch (reason) {
      if (alive.current && scope !== client.draftScope?.()) syncScope();
      throw reason;
    } finally {
      mutation.current = false;
      if (alive.current) { setWriting(false); void refresh(); }
    }
  }, [client, refresh, snapshotFresh, syncScope]);
  const savePriorityRef = useRef(savePriority); savePriorityRef.current = savePriority;
  const groupRef = useRef(group); groupRef.current = group;
  const choose = useCallback((id:string,shift=false) => {
    const next = new Set(selectedRef.current);
    const visible = columnsRef.current.flatMap(column => column.tasks.slice(0, renderLimitsRef.current[column.key] ?? TASK_CARD_BATCH));
    const a = visible.findIndex(t=>t.id===lastSelection.current), b=visible.findIndex(t=>t.id===id);
    if (visible[b]?.source === "dsh") return;
    if (shift && a>=0 && b>=0) visible.slice(Math.min(a,b),Math.max(a,b)+1).forEach(t=>{ if (t.source !== "dsh") next.add(t.id); });
    else if(next.has(id))next.delete(id);else next.add(id);
    lastSelection.current=id;setBatch(true);setSelected(next);
  }, []);
  function openNew() { syncScope(); formScope.current = client.draftScope?.(); setFormError("");setDraft({id:crypto.randomUUID(),title:"",description:"",project:"",tool:"codex",model:""}); }
  function edit(t:BoardTask) { if (syncScope()) return; formScope.current = client.draftScope?.(); setFormError("");closeConversation();setDraft({id:t.id,title:t.title,description:t.description,project:t.project,tool:t.tool,model:t.model,revision:t.revision,edit:true}); }
  async function save() {
    if(!draft?.title.trim()||mutation.current||!snapshotFresh)return;
    if (formScope.current !== client.draftScope?.() || boardScope.current !== client.draftScope?.()) { syncScope(); setFormError("任务库已切换，草稿保留；请复制后在新任务库重新创建。"); return; }
    const scope = boardScope.current;
    mutation.current=true;generation.current++;setWriting(true);setFormError("");
    try {
      const {edit:editing,...payload}=draft;
      const saved=editing?await client.editTask(payload):await client.createTask(payload);
      if(!alive.current)return;
      if (scope !== client.draftScope?.()) { syncScope(); setFormError("任务库已切换，保存结果待核验；草稿保留，不自动重试。"); return; }
      setSnapshot(old=>old?{...old,tasks:[{...saved,session:null,running:false},...old.tasks.filter(t=>t.id!==saved.id)]}:old);
      setDraft(undefined);setView("active");setQuery("");changeFilters(EMPTY_FILTERS);setNotice("需求已保存；尚未启动 CLI");
    }catch(e){if(alive.current)setFormError(e instanceof Error?e.message:"保存失败，内容保留");}
    finally{mutation.current=false;if(alive.current){setWriting(false);void refresh();}}
  }
  const openConversation = useCallback(async (id: string, pointer = false, history?: HistoryLocation) => {
    if (boardScope.current !== client.draftScope?.()) { syncScope(); return; }
    const sequence = cancelOpen();
    if ((!hostAvailable || !host.current) && !tasksRef.current.some(task => task.id === id)) {
      const scope = client.draftScope?.();
      const controller = new AbortController(); openRead.current = controller;
      const deadline = setTimeout(() => controller.abort(), 15000);
      try {
        const row = await client.task(id, controller.signal);
        if (!alive.current || controller.signal.aborted || sequence !== openSequence.current || scope !== client.draftScope?.()) return;
        if (row.id !== id) throw Error("返回的任务与所选卡片不一致");
        setSnapshot(old => old ? mergeBoardSnapshot(old, { ...old, tasks: [...old.tasks.filter(task => task.id !== id), row] }) : old);
      } catch (reason) {
        if (alive.current && sequence === openSequence.current && scope === client.draftScope?.())
          setNotice(controller.signal.aborted ? "所选任务读取超时，原对话已保留；可重试打开。" : reason instanceof Error ? reason.message : "所选任务读取失败，原对话已保留。");
        return;
      } finally {
        clearTimeout(deadline); if (openRead.current === controller) openRead.current = null;
      }
    }
    setHistoryTarget(history ? { taskId: id, location: { ...history, requestId: crypto.randomUUID() } } : undefined);
    if (!hostAvailable || !host.current) { setConversationMotion(!currentRef.current && pointer ? "pointer" : "instant"); setCurrent(id); return; }
    try {
      const positioned = await host.current.open(id, history);
      if (alive.current && sequence === openSequence.current) { rememberTaskVisit(client, id); setHostSelected(id); setCurrent(""); setNotice(history && !positioned ? "已在右侧打开任务；当前宿主尚不支持原文定位，需要配套更新。" : ""); }
    } catch (reason) {
      if (alive.current && sequence === openSequence.current) setNotice(reason instanceof Error ? reason.message : "右侧打开未确认");
    }
  }, [hostAvailable, client, syncScope, cancelOpen]);
  function openWorkspace(taskId = "", search?: ConversationSearchTransfer) {
    if (syncScope() || hostAvailable || !connected) return;
    workspaceOrigin.current = document.activeElement as HTMLElement | null;
    closeConversation(); setSwitching(false); setMenu(undefined); setWorkspace({ taskId, search });
  }
  const primary = useCallback((t: BoardTask, pointer = false) => {
    const { action } = taskPrimaryAction(t);
    if (action === "open") void openConversation(t.id, pointer);
    else void organize([t], action);
  }, [organize, openConversation]);
  const openDetails = useCallback((id: string, pointer: boolean) => {
    if (syncScope()) return;
    cancelOpen();
    setConversationMotion(!currentRef.current && pointer ? "pointer" : "instant"); setCurrent(id); setMenu(undefined);
  }, [syncScope, cancelOpen]);

  function viewCompletedMatches() {
    const match = completedMatches[0];
    if (!onlyCompleted || !match || syncScope()) return;
    if (completedCount === 1) {
      if (match.source === "dsh") void openDsh(match.nativeId);
      else void openConversation(match.id);
    } else {
      setShowCompleted(true);
      boardRoot.current?.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')?.focus({ preventScroll: true });
    }
  }
  function adjacent(step:number) {
    if (syncScope()) return;
    const index=localRows.findIndex(t=>t.id===current);
    if(localRows.length){cancelOpen();setConversationMotion("instant");setCurrent(localRows[(Math.max(index,0)+step+localRows.length)%localRows.length]!.id);}
  }

  const beginDrag = useCallback(() => {
    const p=press.current;if(!p||mutation.current)return;
    if(p.timer)clearTimeout(p.timer);
    const id = p.task.id;
    drag.current=groupRef.current !== "priority" && selectedRef.current.has(id)?[...selectedRef.current]:[id];setDragIds(drag.current);
  }, []);
  useEffect(() => {
    function move(e:PointerEvent) {
      const p=press.current;if(!p)return;
      p.x=e.clientX;p.y=e.clientY;
      if(!drag.current.length&&Math.hypot(p.x-p.startX,p.y-p.startY)>6){
        if(p.type==="mouse")beginDrag();else{clearTimeout(p.timer);press.current=undefined;return;}
      }
      if(drag.current.length){
        e.preventDefault();
        if(ghost.current)ghost.current.style.transform="translate("+(e.clientX+12)+"px,"+(e.clientY+12)+"px)";
        const target=document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("[data-kb-drop]");
        setDragTarget(target?.dataset.kbDrop || "");
      }
    }
    function finish(e:PointerEvent, cancelled=false) {
      if(press.current?.timer)clearTimeout(press.current.timer);
      if(drag.current.length){
        const ids=drag.current;
        const target=cancelled?undefined:document.elementFromPoint(e.clientX,e.clientY)?.closest<HTMLElement>("[data-kb-drop]");
        const action=target && boardRoot.current?.contains(target) ? target.dataset.kbDrop : undefined;
        if (groupRef.current === "priority") {
          const cell = PRIORITY_QUADRANTS.find(cell => cell.id === action);
          const task = press.current?.task;
          if (cell && task && taskQuadrant(task) !== cell.id && selectableRowsRef.current.some(row => row.id === task.id)) {
            void savePriorityRef.current(task, { ...EMPTY_PRIORITY, ...task.priority, important: cell.important, urgent: cell.urgent })
              .catch(reason => { if (alive.current) setNotice(reason instanceof Error ? reason.message : "保存结果待核验，请刷新"); });
          }
        }
        else if(action==="running")setNotice("进行中状态由真实 Agent 更新；不能通过拖动伪造启动");
        else if(action)void organizeRef.current(selectableRowsRef.current.filter(t=>ids.includes(t.id)),action as TaskAction);
        suppressClick.current=performance.now()+350;
      }
      drag.current=[];press.current=undefined;setDragIds([]);setDragTarget("");
    }
    const cancel=(e:PointerEvent)=>finish(e,true);
    const escape=(e:KeyboardEvent)=>{if(e.key==="Escape"){clearTimeout(press.current?.timer);press.current=undefined;drag.current=[];setDragIds([]);setDragTarget("");setMenu(undefined);}};
    window.addEventListener("pointermove",move,{passive:false});window.addEventListener("pointerup",finish);window.addEventListener("pointercancel",cancel);window.addEventListener("keydown",escape);
    return()=>{window.removeEventListener("pointermove",move);window.removeEventListener("pointerup",finish);window.removeEventListener("pointercancel",cancel);window.removeEventListener("keydown",escape);clearTimeout(press.current?.timer);};
  },[]);
  const pointerDown = useCallback((e:React.PointerEvent,t:BoardTask) => {
    if(e.button!==0||writing||!snapshotFresh||(e.target as HTMLElement).closest("input,.kb-card-action,.kb-more,.kb-card-menu,.kb-priority-review"))return;
    press.current={task:t,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,type:e.pointerType};
    if((e.target as HTMLElement).closest(".kb-grip")){e.preventDefault();beginDrag();}
    else press.current.timer=setTimeout(beginDrag,300);
  }, [writing, snapshotFresh, beginDrag]);

  function renderCards(column: BoardColumn, empty?: string) {
    const { key, tasks: cards } = column;
    const visible = cards.slice(0, renderLimits[key] ?? TASK_CARD_BATCH);
    return <div className="kb-cards" onScroll={event => {
      const list = event.currentTarget;
      if (event.target !== list || expanded.has(key) || visible.length >= cards.length
        || list.scrollHeight - list.scrollTop - list.clientHeight > 300) return;
      setRenderLimits(old => {
        const limit = old[key] ?? TASK_CARD_BATCH;
        return limit !== visible.length ? old : { ...old, [key]: Math.min(limit + TASK_CARD_BATCH, cards.length) };
      });
    }}>{visible.map(t=><TaskCard key={t.id} task={t} identityLabel={duplicateLabels.get(t.id)} client={client} selected={selected.has(t.id)} dragging={dragIds.includes(t.id)}
      active={hostSelected===t.id} menu={menu===t.id} batch={batch} writing={writing} stale={isStale(t, staleAsOf)}
      streamSlots={t.running && t.source !== "dsh" && previewOutput && snapshotFresh && !current && !workspace ? streamSlots : undefined}
      resultUpdated={t.source !== "dsh" && resultUpdates.has(t.id)} markResultRead={readResult}
      suppressClick={suppressClick} pointerDown={pointerDown} choose={choose} open={openConversation} openDsh={openDsh} primary={primary}
      details={openDetails} showMenu={setMenu} organize={organize} assessPriority={assessPriority} priorityDate={group === "priority" ? priorityDate : undefined} />)}
      {!cards.length && empty && <div className="kb-empty">{empty}</div>}
      {cards.length>visible.length&&(expanded.has(key)?<span className="kb-expand">正在显示 {visible.length} / {cards.length} 项</span>:<button className="kb-expand" onClick={()=>setExpanded(old=>new Set(old).add(key))}>显示全部 {cards.length} 项</button>)}
    </div>;
  }
  return <main {...ime.bind} ref={boardRoot} className={"kb kb-dsh"+(batch?" kb-batch":"")}>
    <header className="kb-hero"><div className="kb-header">
      <div className="kb-brand" data-mod-page-title><h1>newma看板</h1><span className="kb-overview">{hasCatalog ? boardCards.length : "—"} 任务<span>·</span>{hasCatalog ? projects.length : "—"} 项目</span></div>
      <div className="kb-header-actions">
        <button className="kb-header-filter" type="button" aria-pressed={view === "attention"} onClick={() => setView(value => value === "attention" ? "active" : "attention")}>需我处理 <span aria-live="polite">{attentionLabel}</span></button>
        <button ref={resultFilter} className="kb-header-filter" type="button" aria-pressed={resultsOnly} title="仅看本页观察到的新结果" onClick={() => setResultsOnly(value => !value)}>结果更新 <span aria-live="polite">{resultCount}</span></button>
        <button className="kb-icon-button" aria-label={busy?"读取中…":connected?"刷新":hostRead?"重试读取":"连接本机"} title={connected?"刷新":hostRead?"重试读取":"连接本机"} onClick={reloadBoard} disabled={busy||writing}><RefreshCw size={15} className={busy ? "kb-refreshing" : ""} aria-hidden="true" /></button>
        <button className="kb-primary" disabled={!connected||writing} onClick={openNew}><Plus size={15} aria-hidden="true" />新建任务</button>
      </div>
    </div></header>
    <div className="kb-toolbar" data-priority={group === "priority" || undefined} role="region" aria-label="看板筛选">
      <div className="kb-search-field"><TaskSearch value={query} change={setQuery} />
        {noMatches && <span className="kb-no-matches" role="status">无匹配</span>}
        {hasFilters && <button className="kb-reset" aria-label="清除筛选" onClick={resetFilters}>{noMatches ? "清除筛选" : "重置"}</button>}
        {onlyCompleted && <button type="button" className="kb-completed-hit" data-kb-task-id={completedCount === 1 ? completedMatches[0]?.id : undefined}
          title={completedCount === 1 ? completedMatches[0]?.title : undefined}
          onClick={viewCompletedMatches}>查看 {completedCount} 个已完成结果</button>}
      </div>
      {group === "priority" && <button type="button" className="kb-select-toggle" aria-expanded={filtersOpen}
        aria-controls="kb-select-filters" onClick={() => setFiltersOpen(value => !value)}>筛选{activeSelects ? " · " + activeSelects : ""}</button>}
      <div className="kb-select-filters" id="kb-select-filters" data-open={filtersOpen}>
      <select aria-label="筛选项目" title={project || "全部项目"} value={project} onChange={e=>changeFilters({ project: e.target.value, tool })}><option value="">全部项目</option>{projectOptions.map(option=><option key={option.id} value={option.id} title={option.id}>{option.label} · {option.count}</option>)}</select>
      <select aria-label="筛选Agent" value={tool} onChange={e=>changeFilters({ project, tool: e.target.value })}><option value="">全部来源</option>{Object.entries(BOARD_SOURCE_NAMES).filter(([id]) => facets.tools.has(id) || tool === id).map(([id,name])=><option key={id} value={id}>{name} · {facets.tools.get(id) || 0}</option>)}</select>
      <select aria-label="任务范围" value={view} onChange={event => setView(event.target.value as BoardView)}>{VIEWS.map(v=><option key={v.id} value={v.id}>{v.label} · {v.id === "attention" ? attentionLabel : hasCatalog ? facets.views[v.id] : "—"}</option>)}</select>
      </div>
      <div className="kb-group" role="tablist" aria-label="分组方式">
        <button role="tab" aria-selected={group === "project"} onClick={() => changeGroup("project")}><FolderClosed size={14} aria-hidden="true" />按项目</button>
        <button role="tab" aria-selected={group === "lane"} onClick={() => changeGroup("lane")}><Columns3 size={14} aria-hidden="true" />按进度</button>
        <button role="tab" aria-selected={group === "priority"} onClick={() => changeGroup("priority")}><Grid2X2 size={14} aria-hidden="true" />四象限</button>
      </div>
      {(unassessedCount > 0 || reviewDates.size > 0 || reviewFiltered || completedToggle) && <div className="kb-priority-tools">
        {unassessedCount > 0 && <button className="kb-unassessed-toggle" type="button" aria-expanded={unassessedOpen}
          aria-controls="kb-unassessed" onClick={() => { setMenu(undefined); setUnassessedChoice({ context: unassessedContext, open: !unassessedOpen }); }}>
          未评估 {unassessedCount}{readOnlyCount ? " · 只读 " + readOnlyCount : ""}
        </button>}
        {(reviewDates.size > 0 || reviewFiltered) && <button type="button" aria-pressed={reviewFiltered}
          onClick={() => { setMenu(undefined); setSelected(new Set()); setReviewOnly(value => !value); }}>待复核 {reviewDates.size}</button>}
        {completedToggle && <button className="kb-completed-toggle" type="button" aria-pressed={showCompleted}
          onClick={() => { setMenu(undefined); setShowCompleted(value => !value); }}>显示已完成 {completedCount}</button>}
      </div>}
      <details ref={toolsMenu} className="kb-board-tools"><summary aria-label="看板工具" title="排序与工具"><Ellipsis size={18} aria-hidden="true" /></summary>
        <div className="kb-tool-popover">
          {appearanceHost?.host === "dsh" && <small>看板组件 {boardVersion} · DSH 插件 {dshSnapshot?.pluginVersion || "版本未报告"}<br />
            {!dshSnapshot ? "等待 DSH 会话目录" : dshSnapshot.attentionAvailable === false ? "宿主审批或归档状态待核验" : dshSnapshot.supportsAttentionSummary ? "支持完整历史和待办计数" : "升级 DSH 插件可使用完整目录待办计数"}</small>}
          <label>排序<select aria-label="排序" value={sort} onChange={event => setSort(event.target.value)}><option value="recent">最近活跃</option><option value="title">标题</option></select></label>
          <div onClick={event => { if ((event.target as HTMLElement).closest("button")) event.currentTarget.closest("details")?.removeAttribute("open"); }}>
            <button aria-pressed={previewOutput} onClick={togglePreviewOutput}>卡片实时输出</button>
            <button disabled={!connected} onClick={() => setSwitching(true)}>快速切换 <kbd>⌘ K</kbd></button>
            <button disabled={!connected} aria-pressed={historySearch} onClick={() => setHistorySearch(value => !value)}>搜索对话内容</button>
            {!hostAvailable && <button disabled={!connected} onClick={() => openWorkspace()}>分屏工作台</button>}
            <button disabled={!connected} aria-pressed={batch} onClick={()=>{setBatch(!batch);setSelected(new Set());}}>多选管理</button>
          </div>
        </div>
      </details>
    </div>
    {connected && historySearch && <TaskBoardHistory client={client} open={(id, location) => void openConversation(id, false, location)} close={() => setHistorySearch(false)} />}
    {error&&<div className="kb-notice" role="alert">{error}{snapshot && " · 已保留上次显示，状态待刷新；暂不执行操作。"} <button disabled={busy} onClick={reloadBoard}>{connected?"重试刷新":hostRead?"重新读取":"重新连接"}</button></div>}
    {showDshHistory && dshSnapshot?.hasMore && !dshSnapshot.supportsHistory && <div className="kb-notice">当前 DSH 插件只提供最近更新的 500 条会话，完整列表可在 DSH 查看。</div>}
    {showDshHistory && dshHistory?.status === "loading" && <div className="kb-notice" role="status">正在读取 DSH 历史会话…</div>}
    {showDshHistory && dshHistory?.status === "error" && <div className="kb-notice" role="status">DSH 历史会话暂不可用。 <button onClick={() => dshBridge.current?.loadHistory()}>重试读取历史</button></div>}
    {!noMatches && showDshHistory && dshHistory?.status === "ready" && !dshHistory.cards.length && <div className="kb-notice" role="status">没有匹配的 DSH 会话。</div>}
    {snapshot?.processError&&<div className="kb-notice">运行状态探测不可用，原会话整理操作暂时受限。</div>}
    {batch&&<div className="kb-selection"><strong>已选 {selectedRows.length} 项</strong><button onClick={()=>setSelected(selectedRows.length===selectableRows.length?new Set():new Set(selectableRows.map(t=>t.id)))}>全选当前筛选结果</button><span className="kb-push"/>
      {view!=="archive"&&view!=="trash"&&<button disabled={!snapshotFresh||writing||!selectedRows.length} onClick={()=>void organize(selectedRows,"done")}>批量确认完成</button>}
      {view==="archive"||view==="trash"?<button disabled={!snapshotFresh||writing||!selectedRows.length} onClick={()=>void organize(selectedRows,"restore")}>恢复</button>:<button disabled={!snapshotFresh||writing||!selectedRows.length} onClick={()=>void organize(selectedRows,"archive")}>归档</button>}
      {view!=="trash"&&<button className="kb-danger" disabled={!snapshotFresh||writing||!selectedRows.length} onClick={()=>void organize(selectedRows,"trash")}>删除</button>}<button onClick={()=>{setBatch(false);setSelected(new Set());}}>取消</button>
    </div>}
    <BoardLaneMotion className={"kb-board " + (group === "priority" ? "kb-priority-board" : group === "project" ? "kb-projects" : emptyBoard ? "kb-progress kb-progress-empty" : "kb-progress")}
      cards={rows} scope={JSON.stringify([filterScope, group, view, query, project, tool, resultsOnly, reviewFiltered, sort])}
      label={group === "priority" ? "任务优先级四象限" : undefined} groupOf={group === "priority" ? taskQuadrant : undefined}
      tabIndex={group === "project" ? undefined : 0} onKeyDown={navigateCards}>
      {group === "priority" && <>
        <div className="kb-quadrants">
          <div className="kb-quadrant-x"><span>紧急性</span></div>
          <div className="kb-quadrant-y"><span>重要性</span></div>
          {PRIORITY_QUADRANTS.map((cell, index) => {
            const column = quadrantColumns[index]!;
            return <TaskQuadrant key={cell.id} id={cell.id} title={cell.title}
              active={dragTarget === cell.id} count={hasCatalog ? column.tasks.length : undefined}>
              {renderCards(column)}
            </TaskQuadrant>;
          })}
        </div>
        {unassessed && <section id="kb-unassessed" className="kb-unassessed" aria-label="未评估"
          hidden={!unassessedOpen || !unassessed.tasks.length}>
          {unassessedOpen && renderCards(unassessed)}
        </section>}
      </>}
      {sections.map(section => <section key={section.id} className={group === "project" ? "kb-project" : "kb-progress-columns"}
        aria-label={group === "project" ? section.title : "按进度"} style={{ "--kb-project": projectColor(section.title) } as CSSProperties}>
        {group === "project" && <header className="kb-project-head"><FolderClosed size={16} aria-hidden="true" /><h2>{section.title}</h2><small title={section.id}>{section.id !== section.title ? section.id : ""}</small><span>{section.tasks.length}</span></header>}
        <div className="kb-project-columns">{section.columns.map(lane=>{
      return <section key={lane.key} className={"kb-lane lane-"+lane.id+(dragTarget===lane.id?" drop-active":"")} data-kb-drop={lane.id}><header><i/><h2>{lane.title}</h2><span>{hasCatalog ? lane.tasks.length : "—"}</span></header>
        {renderCards(lane, !hasCatalog ? (hostRead ? "正在读取宿主看板…" : "连接本机后显示真实任务") : resultsOnly ? "本列暂无结果更新" : group === "project" && !dragIds.length ? undefined : "拖拽会话到此列")}
        {group==="lane"&&lane.id==="todo"&&view==="active"&&<button className="kb-add" disabled={!connected} onClick={openNew}>＋ 添加待办</button>}
      </section>;
    })}</div></section>)}
      {group !== "priority" && !sections.length && <div className="kb-empty">{hasCatalog ? (resultsOnly ? "暂无结果更新" : "没有匹配的会话") : hostRead ? (error ? "看板暂不可用，请重试读取" : "正在读取宿主看板…") : "连接本机后显示真实任务"}</div>}
    </BoardLaneMotion>
    {showDshHistory && dshHistory?.hasMore && <div className="kb-notice"><button disabled={dshHistory.status !== "ready"} onClick={() => dshBridge.current?.loadHistory()}>加载更早的 DSH 会话</button></div>}
    <footer className="kb-footer"><span>{onlyCompleted ? completedCount + " 项已完成" : (hasCatalog ? rows.length : "—") + " 项"}{hasFilters ? " · 已筛选" : ""}</span><span title="方向键浏览 · Enter 对话 · 长按拖动">{connected?(syncMode==="live"?"状态自动同步":syncMode==="paused"?"后台已暂停同步":"状态每 10 秒核验"):"本机任务"}</span></footer>
    {dragIds.length>0&&<><div ref={ghost} className="kb-drag-ghost" style={{transform:"translate("+(press.current?.x||0)+"px,"+(press.current?.y||0)+"px)"}}>{group === "priority" ? "调整优先级" : "移动 " + dragIds.length + " 项任务"}</div>{group !== "priority" &&
      <div className="kb-drop-dock">{(["archive","trash"] as const).map(action=><div key={action} data-kb-drop={action} className={dragTarget===action?"drop-active":""}><strong>{action==="archive"?"↓ 归档":"× 删除"}</strong><small>{action==="archive"?"保留记录，稍后找回":"移入回收站，可恢复"}</small></div>)}</div>}</>}
    {notice&&<div className="kb-toast" role="status"><span>{notice}</span>{undo.length>0&&<button disabled={writing} onClick={()=>void organize(undo,"restore")}>撤销</button>}<button aria-label="关闭提示" onClick={()=>setNotice("")}>×</button></div>}
    <TaskConversation task={task} client={client} tasks={tasks} available={snapshotFresh} close={closeConversation} adjacent={adjacent} changed={refreshConversation} organize={organize} edit={edit} notice={notice} writing={writing} motion={conversationMotion} openTask={id => void openConversation(id)} returnFocusTarget={returnConversationFocus}
      historyTarget={historyTarget?.taskId === task?.id ? historyTarget?.location : undefined} openWorkspace={!hostAvailable && task ? search => openWorkspace(task.id, search) : undefined}/>
    {workspace && <TaskWorkspace key={scopeVersion} client={client} tasks={tasks} initialTaskId={workspace.taskId} initialSearch={workspace.search} available={snapshotFresh}
      onInitialSearchConsumed={() => setWorkspace(previous => previous?.search ? { ...previous, search: undefined } : previous)}
      close={() => setWorkspace(undefined)} changed={refreshTask} organize={organize} notice={notice} writing={writing}
      returnFocus={() => returnConversationFocus(workspace.taskId, workspaceOrigin.current)} />}
    {switching && !current && <TaskQuickSwitcher client={client} tasks={boardCards} selectDsh={openDsh} currentId={hostSelected} close={() => setSwitching(false)} select={id => void openConversation(id)} />}
    {priorityTask && <TaskPriorityDialog key={priorityTask.id} task={priorityTask} latest={tasks.find(task => task.id === priorityTask.id)} writing={writing}
      priorityDate={priorityDate} canSave={snapshotFresh} close={closePriority} save={savePriority} next={nextAssessment ? () => {
        setUnassessedChoice({ context: unassessedContext, open: true });
        assessPriority(nextAssessment);
      } : undefined} />}
    <dialog ref={formDialog} className="kb-dialog kb-form-dialog" aria-label="编辑任务需求" onCancel={()=>setDraft(undefined)}>
      {draft&&<form onSubmit={e=>{e.preventDefault();void save();}}><header><h2>{draft.edit?"编辑需求":"新建待办"}</h2><button type="button" aria-label="关闭新建" onClick={()=>setDraft(undefined)}>×</button></header><p className="kb-muted">先保存需求与执行偏好，不会自动启动 Agent。</p>
        <label>任务标题<input autoFocus required maxLength={240} value={draft.title} onChange={e=>setDraft({...draft,title:e.target.value})}/></label>
        <label>详细需求<textarea rows={5} maxLength={16000} value={draft.description} onChange={e=>setDraft({...draft,description:e.target.value})} placeholder="目标、范围、限制与验收标准…"/></label>
        <div className="kb-form-row"><label>项目<input maxLength={500} value={draft.project} onChange={e=>setDraft({...draft,project:e.target.value})}/></label><label>计划执行 Agent<select value={draft.tool} onChange={e=>setDraft({...draft,tool:e.target.value})}>{Object.entries(TOOL_NAMES).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label></div>
        <label>模型偏好（可选）<input maxLength={200} value={draft.model} onChange={e=>setDraft({...draft,model:e.target.value})} placeholder="留空使用 Agent 默认；尚未应用到运行端"/></label>
        {formError&&<p className="kb-inline-error" role="alert">{formError}</p>}
        <div className="kb-form-end"><span>{snapshotFresh?"保存后打开卡片，选择 Agent 并确认启动":"连接状态待刷新，需求草稿已保留"}</span><button className="kb-primary" disabled={writing||!snapshotFresh||!draft.title.trim()}>{writing?"保存中…":"保存任务"}</button></div>
      </form>}
    </dialog>
  </main>;
}
