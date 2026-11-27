import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentProps } from "react";
import { LocalSessionError, type AgentTerminalFollowResult, type AgentTerminalState, type TerminalInfo, type createLocalSessionClient } from "./local-session-client";
import { TerminalSurface } from "./TerminalSurface";
import { FileReferenceProvider, useFileReference } from "./FileReferences";
import { SourceProjectFiles } from "./SourceProjectFiles";
import type { TerminalCodeQuoteRequest } from "./TerminalInputEditor";
import { CopyText } from "./ConversationCopy";
import { nativeFollowJournal, type NativeFollowRequest } from "./native-follow-journal";
import { mergeNativeSessionObservation } from "./native-session-observation";

const WorkspaceChanges = lazy(() => import("./WorkspaceChanges").then(module => ({ default: module.WorkspaceChanges })));

function SourceChanges({ taskId, client, active, feedback }: { taskId: string; client: ReturnType<typeof createLocalSessionClient>; active: boolean; feedback?: (text: string, targetId: string) => string | undefined }) {
  const host = useRef<HTMLDivElement>(null);
  const openFile = useFileReference();
  return <div ref={host}><Suspense fallback={<small role="status">加载工程改动…</small>}><WorkspaceChanges taskId={taskId} targetId="" client={client} source active={active} historyEnabled commitsEnabled feedback={feedback}
    returnToInput={() => {
      const origin = document.activeElement;
      host.current?.closest(".kb-agent-terminal")?.querySelector("[data-kb-terminal-view]")?.dispatchEvent(new Event("kb:terminal-focus"));
      if (document.activeElement === origin) host.current?.querySelector("summary")?.focus({ preventScroll: true });
    }}
    openFile={openFile ? (path, targetId, line) => openFile(encodeURIComponent(path) + (line ? `#L${line}` : ""), undefined, targetId) : undefined} /></Suspense></div>;
}

function AgentTerminalSurface({ referenceActive = true, ...props }: ComponentProps<typeof TerminalSurface> & { referenceActive?: boolean }) {
  const open = useFileReference();
  return <TerminalSurface {...props} openFile={open && referenceActive && props.targetId ? reference => open(reference, undefined, props.targetId) : undefined} />;
}

export function NativeAgentTerminal({ taskId, client, visible, available, ownership, focusRequest, returnToConversation, accessChanged, followed, observeWhileHidden = false, promptHistory }: {
  taskId: string; client: ReturnType<typeof createLocalSessionClient>; visible: boolean; available: boolean;
  ownership: (running: boolean) => void;
  observeWhileHidden?: boolean;
  focusRequest?: ComponentProps<typeof TerminalSurface>["focusRequest"];
  returnToConversation?: () => void;
  accessChanged?: () => void;
  followed?: (result: AgentTerminalFollowResult) => void;
  promptHistory?: string[];
}) {
  const [state, setState] = useState<AgentTerminalState>();
  const host = useRef<HTMLElement>(null);
  const [fresh, setFresh] = useState(false);
  const [confirmed, setConfirmed] = useState(false), [stopping, setStopping] = useState(false);
  const [accessConfirmed, setAccessConfirmed] = useState(false), [revoking, setRevoking] = useState(false);
  const accessIdentity = useRef("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [uncertain, setUncertain] = useState(false), [attempt, setAttempt] = useState(0);
  const mounted = useRef(false), flight = useRef(false), request = useRef<string>(undefined);
  const readEpoch = useRef(0);
  const followJournal = nativeFollowJournal(client, taskId);
  const [recovery] = useState(() => followJournal.read());
  const [followConfirmation, setFollowConfirmation] = useState("");
  const [followAuthorization, setFollowAuthorization] = useState(false);
  const [followResult, setFollowResult] = useState<AgentTerminalFollowResult>();
  const [followNote, setFollowNote] = useState("");
  const [followDraftText, setFollowDraftText] = useState("");
  const [followDraftWarning, setFollowDraftWarning] = useState(false);
  const [followUnknown, setFollowUnknown] = useState(!!recovery.request);
  const [followError, setFollowError] = useState(recovery.error || (recovery.request ? "已恢复上次跟随请求，请读取跟随结果；不会自动提交、恢复或启动 CLI。" : ""));
  const [followRetryReady, setFollowRetryReady] = useState(false), [followRetryConfirmed, setFollowRetryConfirmed] = useState(false);
  const followRequest = useRef<NativeFollowRequest | undefined>(recovery.request);
  const followEpoch = useRef(0), followOpened = useRef(false);
  const followContext = useRef({ visible, available, scope: client.draftScope?.() });
  followContext.current = { visible, available, scope: client.draftScope?.() };
  useEffect(() => { followEpoch.current++; setFollowConfirmation(""); setFollowRetryConfirmed(false); }, [visible, available]);
  const observed = state?.terminal?.nativeSession;
  const inactive = state?.terminal?.nativeSessionInactiveAt !== undefined;
  const sourceCurrent = !inactive && (!observed || observed.nativeId === state?.terminal?.agent?.nativeId && observed.cwd === state.terminal.cwd);
  const contextCurrent = sourceCurrent && !followUnknown && !followResult;
  const followIdentity = JSON.stringify([state?.terminal?.id, observed, state?.terminal?.nativeSessionInactiveAt]);
  useEffect(() => { setFollowAuthorization(false); }, [followIdentity, visible, available]);
  const canFollow = !sourceCurrent && state?.followSupported && state.terminal?.status === "running"
    && ["claude", "opencode"].includes(state.terminal.agent?.tool || "") && observed?.cwd === state.terminal.cwd
    && typeof client.followAgentTerminal === "function" && typeof client.agentTerminalFollowReceipt === "function" && !!followed;
  const report = useRef(ownership); report.current = ownership;
  const completeFiles = useCallback(async (query: string, signal: AbortSignal) => {
    const files = await client.sourceProjectFiles(taskId, query, signal);
    if (!state?.targetId || files.targetId !== state.targetId) throw new Error("原会话工程已变化，请重新读取状态后查找；草稿未改动。");
    return files;
  }, [client, taskId, state?.targetId]);
  // Pause the display, not the running worker's ownership. Stop once it has ended.
  const observing = visible || observeWhileHidden && (state?.terminal?.status === "running" || state?.starting === true || busy || uncertain);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { if (!visible) { setConfirmed(false); setStopping(false); setAccessConfirmed(false); setRevoking(false); } }, [visible]);
  function observe(value: AgentTerminalState) {
    const identity = JSON.stringify([value.authorization, value.workspaceAccess]);
    if (identity !== accessIdentity.current) { accessIdentity.current = identity; setAccessConfirmed(false); setRevoking(false); }
    setState(current => {
      if (current?.terminal && value.terminal && current.terminal.id === value.terminal.id) {
        return { ...value, terminal: mergeNativeSessionObservation(value.terminal, current.terminal) };
      }
      // Keep the old draft mounted while a lost move response is being checked.
      return followRequest.current && !value.terminal && current?.terminal?.id === followRequest.current.terminal.id
        ? { ...value, terminal: current.terminal } : value;
    });
    setFresh(true); report.current(value.starting === true || value.terminal?.status === "running");
  }
  const nativeSessionChanged = useCallback((id: string, observation: TerminalInfo["nativeSession"], inactiveAt?: number) => {
    setState(current => {
      if (!current?.terminal || current.terminal.id !== id || current.terminal.status !== "running") return current;
      const terminal = mergeNativeSessionObservation(current.terminal, { nativeSession: observation, nativeSessionInactiveAt: inactiveAt });
      return terminal === current.terminal ? current : { ...current, terminal };
    });
  }, []);
  useEffect(() => {
    if (!observing) { setFresh(false); return; }
    let current: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    function schedule() { if (!stopped && !document.hidden) timer = setTimeout(() => void read(), 5000); }
    function failed(message: string) { setFresh(false); setConfirmed(false); setAccessConfirmed(false); setRevoking(false); setError(message); }
    async function read() {
      if (stopped || document.hidden || current) return;
      const controller = new AbortController(); current = controller;
      const epoch = ++readEpoch.current;
      deadline = setTimeout(() => {
        if (current !== controller) return;
        controller.abort(); current = undefined;
        if (epoch === readEpoch.current) failed("原生会话状态读取超时；可重新读取，不会重启进程。");
        schedule();
      }, 15000);
      try {
        const value = await client.agentTerminal(taskId, controller.signal);
        if (controller.signal.aborted || epoch !== readEpoch.current) return;
        observe(value); if (value.terminal || !uncertain) setError("");
        if (!value.starting && (value.terminal || value.canStart)) setUncertain(false);
      } catch (e) {
        if (!controller.signal.aborted && epoch === readEpoch.current) failed(e instanceof Error ? e.message : "原生会话状态读取失败");
      } finally {
        if (current === controller) { clearTimeout(deadline); controller.abort(); current = undefined; schedule(); }
      }
    }
    function pause() { current?.abort(); current = undefined; clearTimeout(timer); clearTimeout(deadline); }
    const wake = () => {
      pause();
      if (!document.hidden) void read();
      else { followEpoch.current++; setFollowConfirmation(""); setFresh(false); setConfirmed(false); setAccessConfirmed(false); setRevoking(false); }
    };
    void read(); document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => { stopped = true; pause(); readEpoch.current++; document.removeEventListener("visibilitychange", wake); window.removeEventListener("online", wake); };
  }, [client, taskId, observing, attempt]);
  function ended(terminal: TerminalInfo) {
    readEpoch.current++;
    setState(current => current ? { ...current, terminal } : current);
    report.current(terminal.status === "running");
    if (terminal.status === "exited") { setConfirmed(false); setStopping(false); request.current = undefined; setAttempt(n => n + 1); }
  }
  async function start() {
    if (!visible || !confirmed || !available || !fresh || !state?.canStart || !state.revision || uncertain || flight.current) return;
    flight.current = true; setBusy(true); setError("");
    readEpoch.current++;
    request.current ||= crypto.randomUUID();
    report.current(true);
    try {
      const terminal = await client.startAgentTerminal(taskId, state.revision, request.current);
      if (mounted.current) { observe({ ...state, terminal, starting: false }); setConfirmed(false); request.current = undefined; }
    } catch (e) {
      if (mounted.current) { setUncertain(true); setError((e instanceof Error ? e.message : "启动结果未确认") + "；请读取状态，不会自动重试。"); }
    } finally { flight.current = false; if (mounted.current) { setBusy(false); setAttempt(n => n + 1); } }
  }
  async function stop() {
    if (!visible || !available || !stopping || !state?.terminal || !state.targetId || flight.current) return;
    flight.current = true; setBusy(true); setError("");
    readEpoch.current++;
    try {
      const terminal = await client.closeTerminal(taskId, state.targetId, state.terminal.id);
      if (mounted.current) ended(terminal);
    } catch (e) { if (mounted.current) setError((e instanceof Error ? e.message : "停止结果未确认") + "；请读取状态核验。"); }
    finally { flight.current = false; if (mounted.current) { setBusy(false); setAttempt(n => n + 1); } }
  }
  async function changeAccess(allow: boolean) {
    const access = allow ? state?.authorization : state?.workspaceAccess;
    if (!visible || !available || !fresh || !accessConfirmed || !access || uncertain || flight.current
      || !allow && (state?.terminal?.status === "running" || state?.starting)) return;
    flight.current = true; setBusy(true); setError(""); setConfirmed(false); setAccessConfirmed(false);
    readEpoch.current++;
    try {
      const value = await client.setAgentTerminalWorkspaceAccess(taskId, access.revision, access.workspace, allow);
      if (mounted.current) { observe(value); setRevoking(false); accessChanged?.(); }
    } catch (e) {
      if (mounted.current) { setFresh(false); setError((e instanceof Error ? e.message : "授权变更结果未确认") + "；请读取状态核验，不会自动重试或启动 CLI。"); }
    } finally { flight.current = false; if (mounted.current) { setBusy(false); setAttempt(n => n + 1); } }
  }
  async function openFollowed(result: AgentTerminalFollowResult, acceptDraftWarning = false) {
    const pending = followRequest.current, epoch = followEpoch.current, scope = client.draftScope?.();
    if (!pending || !visible || !available || document.hidden || followOpened.current || !followed) return;
    try {
      const { carryTerminalDraft, terminalInputIdentity, terminalDraftText } = await import("./TerminalInputEditor");
      if (!mounted.current || epoch !== followEpoch.current || !followContext.current.visible
          || !followContext.current.available || document.hidden || scope !== followContext.current.scope) return;
      if (!acceptDraftWarning) {
        const note = carryTerminalDraft(client, terminalInputIdentity(taskId, pending.targetId, pending.terminal),
          terminalInputIdentity(result.task.id, result.targetId, result.terminal));
        if (note) {
          setFollowNote(note); setFollowDraftWarning(true);
          setFollowDraftText(terminalDraftText(client, terminalInputIdentity(taskId, pending.targetId, pending.terminal))); return;
        }
      }
      followOpened.current = true; followJournal.clear(pending.requestId); report.current(false); followed(result);
    } catch { if (mounted.current) { setFollowNote("草稿交接暂未完成；原草稿仍保留，可重试打开当前会话。"); setFollowDraftWarning(false); } }
  }
  async function followCurrent(mode: "confirm" | "read" | "retry" = "confirm") {
    if (!visible || !available || flight.current || followResult) return;
    if (mode === "confirm" && (!canFollow || !fresh || !state?.revision || !state.targetId || !state.terminal || !observed
        || followConfirmation !== followIdentity || followRequest.current)) return;
    if (mode !== "confirm" && !followRequest.current) return;
    if (mode === "retry" && (!followUnknown || !followRetryReady || !followRetryConfirmed)) return;
    // An explicit retry repeats this exact confirmation, not newer card state,
    // observations or permission choices. The host revalidates and deduplicates it.
    const pending = followRequest.current ||= { requestId: crypto.randomUUID(), revision: state!.revision!, authorizeTarget: followAuthorization,
      terminal: { id: state!.terminal!.id, cwd: state!.terminal!.cwd, agent: {
        tool: state!.terminal!.agent!.tool as NativeFollowRequest["terminal"]["agent"]["tool"], nativeId: state!.terminal!.agent!.nativeId } },
      targetId: state!.targetId!, observation: { ...observed! } };
    if (mode !== "read") {
      const storageError = followJournal.save(pending);
      if (storageError) {
        if (mode === "confirm") followRequest.current = undefined;
        setFollowConfirmation(""); setFollowRetryConfirmed(false); setFollowError(storageError); return;
      }
    }
    const epoch = followEpoch.current, scope = client.draftScope?.(), controller = new AbortController();
    flight.current = true; setBusy(true); setFollowError(""); setFollowConfirmation(""); setFollowRetryConfirmed(false);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        mode === "read" ? client.agentTerminalFollowReceipt(taskId, pending.terminal.id, pending.requestId, controller.signal)
          : client.followAgentTerminal(taskId, pending.revision, pending.terminal.id, pending.observation, pending.requestId, pending.authorizeTarget, controller.signal),
        new Promise<never>((_, reject) => { deadline = setTimeout(() => { controller.abort(); reject(new Error("跟随等待超时")); }, 15000); }),
      ]);
      if (!mounted.current || scope !== followContext.current.scope) return;
      if (!result) {
        setFollowUnknown(true); setFollowRetryReady(mode === "read");
        setFollowError("尚未取得跟随回执；不代表请求已取消。可继续读取结果，或重新确认原请求；不会自动重试或启动 CLI。"); return;
      }
      if (result.terminal.id !== pending.terminal.id || result.terminal.agent?.nativeId !== pending.observation.nativeId
          || result.terminal.agent?.tool !== pending.terminal.agent.tool
          || result.targetId !== pending.targetId || result.task.id === taskId) throw new Error("跟随回执与本次请求不一致");
      setFollowResult(result); setFollowUnknown(false);
      if (epoch === followEpoch.current && followContext.current.visible && followContext.current.available) await openFollowed(result);
    } catch (e) {
      const rejected = mode !== "read" && e instanceof LocalSessionError && [403, 409, 422].includes(e.status);
      if (rejected) followJournal.clear(pending.requestId);
      if (mounted.current && scope === followContext.current.scope) {
        if (mode === "read") setFollowRetryReady(false);
        if (rejected) {
          followRequest.current = undefined; setFollowUnknown(false); setFollowRetryReady(false);
        } else setFollowUnknown(true);
        setFollowError((e instanceof Error ? e.message : "跟随结果未确认") + "；不会自动重试或新建进程。");
      }
    } finally { clearTimeout(deadline); controller.abort(); flight.current = false; if (mounted.current) { setBusy(false); setAttempt(n => n + 1); } }
  }
  function quote(request: TerminalCodeQuoteRequest) {
    const accepted = host.current?.querySelector("[data-kb-terminal-view]")?.dispatchEvent(new CustomEvent("kb:terminal-code-quote", { detail: request, cancelable: true })) === false;
    return accepted ? request.error : "原生输入编辑器尚未就绪；没有加入或发送。";
  }
  return <section ref={host} className="kb-agent-terminal" data-kb-terminal hidden={!visible} aria-label="原生 CLI 会话">
    <div className="kb-terminal-toolbar"><small>{state?.terminal?.status === "running" ? "原生进程已连接" : state?.terminal ? "原生进程已结束" : "原生 CLI"}</small>
      {observed?.model && <small aria-label="CLI 报告的模型" title="来自原 CLI 的最近事件，不是看板模型偏好">{observed.model}</small>}
      <button disabled={busy} onClick={() => setAttempt(n => n + 1)}>读取状态</button>
      {state?.terminal?.status === "running" && !followResult && <button disabled={busy || !available || followUnknown} onClick={() => setStopping(v => !v)}>停止原生会话</button>}
    </div>
    {stopping && <div className="kb-terminal-confirm" role="group" aria-label="停止原生会话确认"><span>结束此 CLI 进程，不删除历史，也不撤销已执行操作。</span>
      <button disabled={busy} onClick={() => void stop()}>确认停止</button><button disabled={busy} onClick={() => setStopping(false)}>取消</button></div>}
    {!sourceCurrent && !followResult && <small role="status">{inactive ? "CLI 当前未选中可核验的会话；原历史和草稿保留，工程工具暂不混用。" : <>CLI 已报告不同的会话或工程；当前卡片仍保留原历史，工程引用暂不混用。{canFollow ? "可明确确认后跟随当前会话，不重启 CLI。" : "可继续在同一终端互动；当前连接尚不能跟随此会话。"}</>}</small>}
    {canFollow && !followResult && !followUnknown && <div className="kb-terminal-confirm" role="group" aria-label="跟随当前 CLI 会话确认">
      <code>{observed!.nativeId}</code>
      {state?.followWorkspaceAccess && <label><input type="checkbox" checked={followAuthorization} disabled={!visible || !available || !fresh || busy}
        onChange={e => { setFollowAuthorization(e.target.checked); setFollowConfirmation(""); }} />另行授权目标卡片在此原工程继续 CLI（如尚未授权）；仅此会话，不开放 Shell。授权独立保存，不等于跟随成功。</label>}
      <label><input type="checkbox" checked={followConfirmation === followIdentity} disabled={!visible || !available || !fresh || busy}
        onChange={e => setFollowConfirmation(e.target.checked ? followIdentity : "")} />仅将同一进程连接到对应原会话卡片；保留旧卡历史，不合并或继承权限。</label>
      <button disabled={!visible || !available || !fresh || busy || followConfirmation !== followIdentity} onClick={() => void followCurrent()}>确认跟随当前会话</button>
    </div>}
    {followUnknown && <button disabled={!visible || !available || busy} onClick={() => void followCurrent("read")}>读取跟随结果</button>}
    {followUnknown && followRetryReady && followRequest.current && <div className="kb-terminal-confirm" role="group" aria-label="重新确认原跟随请求">
      <code>{followRequest.current.observation.nativeId}</code>
      <small>{followRequest.current.authorizeTarget ? "保留原请求中另行授权目标卡片的选择。" : "不增加目标卡片授权。"}沿用原请求编号，由服务端重新核验；已完成则读取原结果，不启动第二个 CLI。</small>
      <label><input type="checkbox" checked={followRetryConfirmed} disabled={!visible || !available || busy}
        onChange={e => setFollowRetryConfirmed(e.target.checked)} />我确认重新提交上述原跟随请求；这不是新建或恢复 CLI。</label>
      <button disabled={!visible || !available || busy || !followRetryConfirmed} onClick={() => void followCurrent("retry")}>重新确认原跟随请求</button>
    </div>}
    {followError && <small role="alert" className="kb-inline-error">{followError}</small>}
    {followResult && <div className="kb-terminal-confirm" role="status"><span>同一 CLI 进程已跟随至「{followResult.task.title}」。</span>
      {followNote && <small>{followNote}</small>}
      {followDraftText && <CopyText text={followDraftText} label="复制跟随前的原生草稿" buttonText="复制原草稿" />}
      <button disabled={!visible || !available || busy} onClick={() => void openFollowed(followResult, followDraftWarning)}>打开跟随会话</button></div>}
    <FileReferenceProvider taskId={taskId} client={client} targetId={state?.targetId} active={visible && contextCurrent} allowSourceEditing
      onQuote={visible && contextCurrent && available && state?.terminal?.agent?.nativeId ? (selection, reference) => reference.targetId === state.targetId
        ? quote({ selection, project: reference.targetLabel || reference.targetId })
        : "原会话工程已变化，请重新核对原生会话；引用保留，没有加入草稿。" : undefined}>
    {contextCurrent && typeof client.sourceProjectFiles === "function" && <SourceProjectFiles taskId={taskId} client={client} active={visible} shortcut="⌘P（Ctrl+P 保留给 CLI）" />}
    {contextCurrent && typeof client.sourceProjectChanges === "function" && typeof client.sourceProjectChange === "function" && <SourceChanges taskId={taskId} client={client} active={visible}
      feedback={visible && contextCurrent && available && state?.terminal?.agent?.nativeId ? (text, targetId) => targetId === state.targetId
        ? quote({ feedback: text }) : "原会话工程已变化，请重新核对原生会话；意见保留，没有加入草稿。" : undefined} />}
    <AgentTerminalSurface taskId={taskId} targetId={state?.targetId} terminal={state?.terminal || undefined} client={client} prepare={visible}
      referenceActive={contextCurrent}
      promptHistory={promptHistory}
      completeFiles={contextCurrent && state?.targetId && ["codex", "claude", "opencode"].includes(state.terminal?.agent?.tool || "")
        && typeof client.sourceProjectFiles === "function" ? completeFiles : undefined}
      fileNavigation={contextCurrent && typeof client.sourceProjectFiles === "function"}
      contentNavigation={contextCurrent && typeof client.searchSourceProjectContent === "function"}
      changesNavigation={contextCurrent && typeof client.sourceProjectChanges === "function" && typeof client.sourceProjectChange === "function"}
      uploadAttachment={contextCurrent && state?.attachmentInput && state.targetId && state.terminal?.agent ?
        (file, signal) => client.uploadTerminalAttachment(taskId, state.targetId!, state.terminal!.id, file, signal) : undefined}
      visible={visible} available={available && !followResult && !followUnknown} autoFocus={visible} focusRequest={focusRequest} ended={ended} nativeSessionChanged={nativeSessionChanged} />
    </FileReferenceProvider>
    {!state && !error && <small role="status">读取原生会话…</small>}
    {state?.reason && <small role="status">{state.reason}</small>}
    {state?.guidance && !state.supported && <details className="kb-native" key={state.guidance.code}>
      <summary>如何接入此原会话</summary>
      <p>{state.guidance.nextStep}</p>
      {state.guidance.workspace && <><code>{state.guidance.workspace}</code><CopyText text={state.guidance.workspace} label="复制原工程目录" buttonText="复制目录" />
        <CopyText text={`请为看板核验原生 CLI 接入，不要直接启动或发送消息。\n原工程：${state.guidance.workspace}\n当前原因：${state.reason}\n${state.guidance.nextStep}\n保留原会话、历史和草稿；不要静默扩大全局工程权限。`} label="复制接入需求" buttonText="复制接入需求" /></>}
      {state.authorization && typeof client.setAgentTerminalWorkspaceAccess === "function" && <div className="kb-terminal-confirm">
        <label><input type="checkbox" checked={accessConfirmed} disabled={!visible || !available || !fresh || busy || uncertain} onChange={e => setAccessConfirmed(e.target.checked)} />
          仅授权本卡在此原工程恢复当前 CLI；保留原生审批，可能修改文件和联网。授权本身不启动、不发送。</label>
        <button disabled={!visible || !available || !fresh || busy || uncertain || !accessConfirmed} onClick={() => void changeAccess(true)}>授权本卡原工程</button>
      </div>}
      {returnToConversation && <button type="button" disabled={!visible || busy} onClick={returnToConversation}>返回对话处理</button>}
    </details>}
    {state?.workspaceAccess && typeof client.setAgentTerminalWorkspaceAccess === "function" && <details className="kb-native">
      <summary>本卡原工程授权</summary><code>{state.workspaceAccess.workspace}</code>
      <small>仅当前会话的原生 CLI；其他卡片、普通 Shell 和文件编辑权限不变。接入服务重启保留授权，不自动启动。</small>
      <button disabled={!visible || !available || !fresh || busy || uncertain || state.terminal?.status === "running" || state.starting} onClick={() => { setRevoking(v => !v); setAccessConfirmed(false); }}>撤销本卡授权</button>
      {(state.terminal?.status === "running" || state.starting) && <small>先明确停止原生会话，才能撤销授权。</small>}
      {revoking && <div className="kb-terminal-confirm"><label><input type="checkbox" checked={accessConfirmed} disabled={!visible || !available || !fresh || busy || uncertain} onChange={e => setAccessConfirmed(e.target.checked)} />确认撤销；保留原会话和历史，不撤销已执行操作。</label>
        <button disabled={!visible || !available || !fresh || busy || uncertain || !accessConfirmed} onClick={() => void changeAccess(false)}>确认撤销授权</button></div>}
    </details>}
    {state?.supported && state.terminal?.status !== "running" && <div className="kb-terminal-confirm">
      <label><input type="checkbox" checked={confirmed} disabled={busy || !available || !fresh || !state.canStart || uncertain} onChange={e => setConfirmed(e.target.checked)} />
        使用原会话和原 CLI 配置恢复；保留原生审批，可能修改工程和联网。普通对话将只读。</label>
      <button className="kb-primary" disabled={busy || !confirmed || !available || !fresh || !state.canStart || uncertain} onClick={() => void start()}>{busy ? "启动中…" : "启动原生会话"}</button>
    </div>}
    {error && <small role="alert" className="kb-inline-error">{error}</small>}
    {state?.terminal && <small className="kb-terminal-note">查看不启动。切换视图、关闭卡片或网页仅断开显示；重开连接同一进程。{state?.terminal?.persistent
      ? "已启用独立托管：接入服务重启后接回原进程；明确停止仍会结束 CLI。电脑重启或托管进程退出后不会自动重建；"
      : "服务重启会结束进程，当前不支持跨重启恢复；"}{state?.terminal?.persistent
      ? state.terminal.nativeScrollback ? "重接恢复当前屏幕和最多3000行普通终端历史；全屏程序使用原 CLI 的滚动规则。" : "重接恢复当前屏幕；终端滚动历史不保证跨服务重启完整保留，完整对话以原端记录为准。"
      : state?.terminal?.screenMode === "server" ? "后台持续维护终端画面，重开恢复当前屏幕及最近3000行。" : "长输出截断后，完整 TUI 画面可能需要原 CLI 重绘。"}</small>}
  </section>;
}
