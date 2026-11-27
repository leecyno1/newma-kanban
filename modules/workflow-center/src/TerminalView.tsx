import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Terminal, type ILinkHandler } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { TerminalSearch, type TerminalSearchRequest } from "./TerminalSearch";
import { TerminalInputEditor, appendTerminalAttachmentReferences, appendTerminalCodeQuote, appendTerminalDiffFeedback, appendTerminalOutputQuote, terminalInputIdentity, type TerminalCodeQuoteRequest, type TerminalFileSearch } from "./TerminalInputEditor";
import { registerServerTerminalQueries, terminalThemeColor } from "./terminal-query-authority";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { terminalFileLinks, terminalFileUrl } from "./terminal-file-links";
import { terminalWebLinks, terminalWebUrl } from "./terminal-web-links";
import { captureTerminalReading, restoreTerminalReading, type TerminalReadingPosition } from "./terminal-reading";
import { useTerminalAttachments, type TerminalUpload } from "./TerminalAttachments";
import { conversationAttachmentInput } from "./conversation-attachment-target";
import { useTerminalClipboard } from "./TerminalClipboard";
import { decodeTerminalClipboard } from "./terminal-clipboard";
import { MAX_TERMINAL_INPUT_BYTES, terminalPasteBytes, terminalPasteNeedsPreview } from "./terminal-paste";
import { terminalNativeCommands, type TerminalNativeCommand } from "./terminal-native-commands";
import { TERMINAL_KEYS, TERMINAL_KEY_GROUPS, terminalKeyInfo, terminalKeySequence, terminalNavigationKey, terminalNewlineKey, type TerminalKey } from "./terminal-keys";
import type { PreparedTerminalCommand } from "./TerminalCommand";
import "@xterm/xterm/css/xterm.css";
import type { TerminalInfo, createLocalSessionClient } from "./local-session-client";
import { mergeNativeSessionObservation } from "./native-session-observation";

const terminalFonts = connectionRecords<number>();
const terminalReading = connectionRecords<TerminalReadingPosition>();
const fontSizes = Array.from({ length: 16 }, (_, index) => index + 9);
export type TerminalFocusRequest = { origin: Element | null };

export default function TerminalView({ taskId, targetId, terminal, client, ended, nativeSessionChanged, available = true, visible = true, autoFocus = true, focusRequest, fileNavigation = false, contentNavigation = false, changesNavigation = false, quote, preparedInput, inputConsumed, openFile, uploadAttachment, completeFiles, promptHistory }: {
  taskId: string; targetId: string; terminal: TerminalInfo; client: ReturnType<typeof createLocalSessionClient>; ended: (info: TerminalInfo) => void;
  nativeSessionChanged?: (id: string, observation: TerminalInfo["nativeSession"], inactiveAt?: number) => void;
  available?: boolean; visible?: boolean; autoFocus?: boolean; quote?: (text: string) => string | undefined;
  focusRequest?: TerminalFocusRequest;
  fileNavigation?: boolean; contentNavigation?: boolean; changesNavigation?: boolean;
  preparedInput?: PreparedTerminalCommand; inputConsumed?: (id: string) => void;
  openFile?: (reference: string) => void;
  uploadAttachment?: TerminalUpload;
  completeFiles?: TerminalFileSearch;
  promptHistory?: string[];
}) {
  const ime = useImeKeyboardGuard(taskId);
  const fontRecords = terminalFonts(client), fontKey = JSON.stringify([taskId, targetId, terminal.id]);
  const [font, setFont] = useState(() => ({ records: fontRecords, key: fontKey, value: fontRecords.get(fontKey) || 11 }));
  const fontSize = font.records === fontRecords && font.key === fontKey ? font.value : fontRecords.get(fontKey) || 11;
  function changeFont(value: number) {
    const next = Math.max(9, Math.min(24, value));
    if (next === fontSize) return;
    rememberConversation(fontRecords, fontKey, next);
    setFont({ records: fontRecords, key: fontKey, value: next });
  }
  const container = useRef<HTMLDivElement>(null), emulator = useRef<Terminal>(undefined);
  const transport = useRef<{ claim: () => void; reconnect: () => void; resize: () => void; probe: () => void; presentation: () => void; focus: (origin: Element | null) => void; latest: () => void; key: (key: TerminalKey) => void }>(undefined);
  const consumedFocus = useRef<TerminalFocusRequest>(undefined);
  const readingRecords = terminalReading(client);
  const [readingNotice, setReadingNotice] = useState("");
  const onEnded = useRef(ended); onEnded.current = ended;
  const onNativeSession = useRef(nativeSessionChanged); onNativeSession.current = nativeSessionChanged;
  const onOpenFile = useRef(openFile); onOpenFile.current = openFile;
  const allowed = useRef(available); allowed.current = available;
  const displayed = useRef(visible); displayed.current = visible;
  const focusOnReplay = useRef(autoFocus); focusOnReplay.current = autoFocus;
  const navigateFiles = useRef(fileNavigation); navigateFiles.current = fileNavigation;
  const navigateContent = useRef(contentNavigation); navigateContent.current = contentNavigation;
  const navigateChanges = useRef(changesNavigation); navigateChanges.current = changesNavigation;
  const inputReady = useRef(false);
  const presented = () => displayed.current && !!container.current && !container.current.closest("[hidden], [inert]");
  const [connected, setConnected] = useState(false), [writer, setWriter] = useState(false), [connecting, setConnecting] = useState(false);
  const [connectionError, setConnectionError] = useState("");
  const [error, setError] = useState("");
  const [paste, setPaste] = useState<{ text: string; prepared?: boolean; origin?: HTMLElement | null; focusOrigin?: HTMLElement | null; native?: { command: TerminalNativeCommand; identity: string } }>();
  const inputPreview = useRef<HTMLTextAreaElement>(null);
  const commandConfirm = useRef<HTMLButtonElement>(null);
  const nativeIdentity = terminalInputIdentity(taskId, targetId, terminal);
  const nativeCommands = terminal.agent?.nativeId ? terminalNativeCommands(terminal.agent.tool) : [];
  const newlineKey = terminal.agent?.nativeId ? terminalNewlineKey(terminal.agent.tool) : undefined;
  const [editorOpen, setEditorOpen] = useState(false);
  const [editorFocus, setEditorFocus] = useState<TerminalFocusRequest>();
  const revealEditor = useRef<() => boolean>(() => false);
  revealEditor.current = () => {
    if (!terminal.agent?.nativeId || !presented() || paste) return false;
    setEditorFocus({ origin: document.activeElement }); setEditorOpen(true);
    return true;
  };
  const prepareCodeQuote = useRef<(request: TerminalCodeQuoteRequest) => boolean>(() => false);
  prepareCodeQuote.current = request => {
    if (!terminal.agent?.nativeId || !allowed.current || !presented()) return false;
    if (paste) { request.error = "请先处理当前命令或粘贴预览，再加入代码引用。"; return true; }
    request.error = "feedback" in request ? appendTerminalDiffFeedback(client, nativeIdentity, request.feedback)
      : appendTerminalCodeQuote(client, nativeIdentity, request.selection, request.project);
    if (!request.error) {
      // Diff feedback removes its comment field after accepting. Focus an
      // already-open draft before that field disappears, not a detached origin.
      if (editorOpen) container.current?.closest("[data-kb-terminal-view]")?.querySelector<HTMLTextAreaElement>('[aria-label="原生 CLI 输入草稿"]')?.focus({ preventScroll: true });
      setEditorFocus({ origin: document.activeElement }); setEditorOpen(true);
    }
    return true;
  };
  const editorButton = useRef<HTMLButtonElement>(null);
  const nativePicker = useRef<HTMLSelectElement>(null);
  const modelCommand = nativeCommands.find(command => command.text === "/model" || command.text === "/models");
  const previewNativeCommand = useRef<(text: string) => boolean>(() => false);
  const previewModel = useRef<() => boolean>(() => false);
  previewNativeCommand.current = text => {
    const command = nativeCommands.find(item => item.text === text);
    if (!command || !canInput || !presented() || !inputReady.current || paste && !paste.native || !nativePicker.current) return false;
    const active = document.activeElement;
    const origin = paste?.native ? paste.origin : active instanceof HTMLElement
      && active.closest("[data-kb-terminal-view]") === nativePicker.current.closest("[data-kb-terminal-view]") ? active : emulator.current?.textarea;
    nativePicker.current.focus({ preventScroll: true });
    setPaste({ text: command.text, origin, focusOrigin: nativePicker.current, native: { command, identity: nativeIdentity } });
    return true;
  };
  previewModel.current = () => !!modelCommand && previewNativeCommand.current(modelCommand.text);
  useLayoutEffect(() => { setEditorOpen(false); }, [nativeIdentity]);
  const [bracketedPaste, setBracketedPaste] = useState(false);
  const pasteTooLarge = useMemo(() => !!paste && terminalPasteBytes(paste.text, bracketedPaste) > MAX_TERMINAL_INPUT_BYTES, [paste?.text, bracketedPaste]);
  useLayoutEffect(() => {
    if (!preparedInput || !available || !visible) return;
    setPaste({ text: preparedInput.text, prepared: true, origin: preparedInput.origin });
    inputConsumed?.(preparedInput.id);
  }, [preparedInput?.id, available, visible]);
  useLayoutEffect(() => {
    const origin = paste?.focusOrigin || paste?.origin;
    if (origin?.isConnected && document.activeElement === origin) {
      (paste?.native ? commandConfirm.current : inputPreview.current)?.focus({ preventScroll: true });
    }
  }, [paste?.origin, paste?.focusOrigin, paste?.native]);
  function confirmPaste() {
    const term = emulator.current;
    if (!paste || !paste.text || !canInput || !presented() || !inputReady.current || !term
        || paste.prepared && !paste.text.trim() || paste.native && paste.native.identity !== nativeIdentity) return;
    if (terminalPasteBytes(paste.text, term.modes.bracketedPasteMode) > MAX_TERMINAL_INPUT_BYTES) {
      setBracketedPaste(term.modes.bracketedPasteMode); setError("加上 CLI 粘贴标记后超过32KB，文字保留，尚未传入。"); return;
    }
    term.paste(paste.text); setEditorOpen(false); setPaste(undefined); term.focus();
  }
  function cancelPaste() {
    const origin = paste?.origin;
    setPaste(undefined);
    if (paste?.native && editorOpen && origin?.matches('[aria-label="原生 CLI 输入草稿"]')) {
      // The draft stays mounted but hidden during the preview. Focus only
      // after it becomes visible again, using this explicit cancel action.
      nativePicker.current?.focus({ preventScroll: true });
      setEditorFocus({ origin: document.activeElement });
    } else if (origin?.isConnected) origin.focus({ preventScroll: true });
    else if (presented()) emulator.current?.focus();
  }
  const [running, setRunning] = useState(terminal.status === "running");
  const [screenFailed, setScreenFailed] = useState(!!terminal.screenError);
  const canInput = available && visible && writer && connected && running && !screenFailed;
  useLayoutEffect(() => {
    setPaste(current => current?.native && (!canInput || current.native.identity !== nativeIdentity) ? undefined : current);
  }, [canInput, nativeIdentity]);
  const attachments = useTerminalAttachments({ taskId, targetId, terminalId: terminal.id, upload: uploadAttachment,
    active: available && visible && writer && connected && running && !screenFailed,
    compose: terminal.agent?.nativeId ? text => {
      if (!allowed.current || !presented()) return "当前草稿不可用，附件保留，没有加入。";
      if (paste) return "请先处理当前命令或粘贴预览，再加入附件引用。";
      const error = appendTerminalAttachmentReferences(client, nativeIdentity, text);
      if (error) return error;
      // The attachment button disappears after acceptance. Hand focus to a
      // stable control before opening the retained editor, not a removed node.
      if (editorOpen) container.current?.closest("[data-kb-terminal-view]")?.querySelector<HTMLTextAreaElement>('[aria-label="原生 CLI 输入草稿"]')?.focus({ preventScroll: true });
      else editorButton.current?.focus({ preventScroll: true });
      setEditorFocus({ origin: document.activeElement }); setEditorOpen(true);
    } : undefined,
    insert(text) {
      if (!allowed.current || !presented() || !inputReady.current || !emulator.current
          || terminalPasteBytes(text, emulator.current.modes.bracketedPasteMode) > MAX_TERMINAL_INPUT_BYTES) return false;
      emulator.current.paste(text); emulator.current.focus(); return true;
    } });
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchRequest, setSearchRequest] = useState<TerminalSearchRequest>();
  const searchReturn = useRef<HTMLElement | undefined>(undefined);
  const searching = useRef(searchOpen); searching.current = searchOpen;
  const [outputPosition, setOutputPosition] = useState<"latest" | "history" | "unread">("latest");
  const [keysOpen, setKeysOpen] = useState(false);
  const [extendedKey, setExtendedKey] = useState<TerminalKey | "">("");
  const keysButton = useRef<HTMLButtonElement>(null);
  const [hasSelection, setHasSelection] = useState(false), [quoteResult, setQuoteResult] = useState<{ error?: string }>();
  const canQuoteOutput = !!quote || !!terminal.agent?.nativeId;
  const clipboard = useTerminalClipboard({ owner: client, identity: fontKey, terminal: () => emulator.current, shown: presented,
    canInput: () => allowed.current && presented() && inputReady.current,
    active: available && visible && writer && connected && running && !screenFailed, selected: visible && hasSelection,
    stagePaste: text => setPaste({ text, origin: document.activeElement instanceof HTMLElement ? document.activeElement : undefined }) });
  const clipboardActions = useRef(clipboard); clipboardActions.current = clipboard;
  function quoteSelection() {
    if (!canQuoteOutput || !available || !presented()) return;
    const text = emulator.current?.getSelection();
    if (!text) return;
    if (quote) { setQuoteResult({ error: quote(text) }); return; }
    if (paste) { setQuoteResult({ error: "请先处理当前命令或粘贴预览，再引用输出。" }); return; }
    const error = appendTerminalOutputQuote(client, nativeIdentity, { text, cwd: terminal.cwd, label: `${terminal.agent!.tool} · 原生 CLI` });
    setQuoteResult({ error });
    if (!error) { setEditorFocus({ origin: document.activeElement }); setEditorOpen(true); }
  }
  function openSearch() {
    if (!presented()) return;
    const origin = document.activeElement;
    if (!origin?.closest(".kb-terminal-search")) searchReturn.current = origin instanceof HTMLElement
      && container.current?.parentElement?.contains(origin) ? origin : undefined;
    const selection = origin?.closest(".kb-terminal-search") ? undefined : emulator.current?.getSelection();
    setSearchRequest({ origin, selection: selection && selection.length <= 512 && !/[\r\n]/.test(selection) ? selection : undefined });
    setSearchOpen(true);
  }
  function closeSearch() {
    const origin = searchReturn.current; searchReturn.current = undefined;
    setSearchOpen(false);
    if (!presented()) return;
    if (origin?.isConnected && !origin.closest("[hidden], [inert]") && !origin.matches(":disabled")) origin.focus({ preventScroll: true });
    else emulator.current?.focus();
  }
  useEffect(() => {
    if (emulator.current) emulator.current.options.disableStdin = !available || !presented() || !inputReady.current;
    if (!available || !visible) setPaste(undefined);
    transport.current?.presentation();
    if (visible) { transport.current?.resize(); transport.current?.probe(); }
  }, [available, visible]);

  useEffect(() => {
    const host = container.current!;
    const linkHandler: ILinkHandler = {
      activate(event, text) {
        if (!presented() || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.button !== 0) return;
        const reference = onOpenFile.current && terminalFileUrl(text);
        if (reference) {
          event.preventDefault(); event.stopPropagation(); onOpenFile.current?.(reference); return;
        }
        const url = terminalWebUrl(text);
        if (!url) return;
        event.preventDefault(); event.stopPropagation();
        window.open(url, "_blank", "noopener,noreferrer");
      },
      hover(_event, text) {
        const reference = onOpenFile.current && terminalFileUrl(text);
        const destination = reference || terminalWebUrl(text);
        if (destination && presented()) host.title = destination + (reference ? " · ⌘/Ctrl 单击在看板查看文件" : " · ⌘/Ctrl 单击打开网页");
        else host.removeAttribute("title");
      },
      leave() { host.removeAttribute("title"); },
      // Receive file: targets, but only the explicit local-file/HTTP handlers
      // above may act. Never pass another protocol to the browser or shell.
      allowNonHttpProtocols: true,
    };
    const term = new Terminal({ cols: terminal.cols, rows: terminal.rows, fontSize, lineHeight: 1.15,
      // The official search addon uses the proposed, display-only decoration API.
      scrollback: 3000, cursorBlink: true, convertEol: false, disableStdin: true, allowProposedApi: true,
      // Keep native mouse reporting; xterm uses Option to force selection on Mac.
      macOptionClickForcesSelection: true, linkHandler });
    const fit = new FitAddon(); term.loadAddon(fit); term.open(host); emulator.current = term;
    setBracketedPaste(false);
    const fileLinks = term.registerLinkProvider({ provideLinks(lineNumber, receive) {
      if (!presented()) { receive(undefined); return; }
      receive([...(onOpenFile.current ? terminalFileLinks(term, lineNumber) : []).map(link => ({ text: link.text, range: link.range,
        activate(event: MouseEvent) {
          if (!presented() || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault(); event.stopPropagation(); onOpenFile.current?.(link.reference);
        } })), ...terminalWebLinks(term, lineNumber).map(link => ({ text: link.text, range: link.range,
          activate: (event: MouseEvent) => linkHandler.activate(event, link.url, link.range),
          hover: (event: MouseEvent) => linkHandler.hover?.(event, link.url, link.range),
          leave: (event: MouseEvent) => linkHandler.leave?.(event, link.url, link.range),
        }))]);
    } });
    term.textarea?.setAttribute("aria-label", "终端输入");
    let socket: WebSocket | undefined, disposed = false, writable = false, replaying = true;
    let displaySupported = false, displayActive = true, displayId = 0, parsing = 0;
    let displayPending: number | undefined;
    let readingPosition = readingRecords.get(fontKey), changingReading = false;
    let binarySupported = terminal.binaryInput === true;
    let probeSupported = terminal.connectionProbe === true, probeId = 0;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    setOutputPosition("latest"); setReadingNotice("");
    const updateOutputPosition = (newOutput = false) => {
      if (disposed) return;
      const buffer = term.buffer.active;
      setOutputPosition(current => buffer.viewportY >= buffer.baseY ? "latest"
        : newOutput || current === "unread" ? "unread" : "history");
    };
    const rememberReading = () => {
      if (disposed || !presented() || replaying || parsing || changingReading || term.buffer.active.type !== "normal") return;
      const position = captureTerminalReading(term);
      if (position) rememberConversation(readingRecords, fontKey, position);
      else readingRecords.delete(fontKey);
    };
    const restoreReading = () => {
      if (!readingPosition || disposed || !presented() || replaying || parsing) return;
      changingReading = true;
      const result = restoreTerminalReading(term, readingPosition);
      changingReading = false; readingPosition = undefined;
      if (result === "missing") {
        readingRecords.delete(fontKey);
        setReadingNotice("上次阅读位置已超出保留范围或内容已变化，未自动跳转。");
      }
      updateOutputPosition();
    };
    const scroll = term.onScroll(() => {
      rememberReading(); updateOutputPosition();
      if (!disposed && !replaying && !parsing && !changingReading && presented()) setReadingNotice("");
    });
    let serverScreen = terminal.screenMode === "server";
    let screenHealthy = !terminal.screenError;
    let screenFailure = terminal.screenError;
    const disposeQueries = registerServerTerminalQueries(term, () => serverScreen);
    const clipboardWrites = term.parser.registerOscHandler(52, data => {
      if (!disposed && !replaying && writable && allowed.current && presented()) {
        const text = decodeTerminalClipboard(data);
        if (text !== undefined) clipboardActions.current.receive(text);
      }
      return true;
    });
    let themeValues: { foreground?: string; background?: string; cursor?: string } = {};
    let after = 0, seq = 0, lastAck = 0, isRunning = terminal.status === "running", retries = 0;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let connectionTimer: ReturnType<typeof setTimeout> | undefined, refreshTimer: ReturnType<typeof setTimeout> | undefined;
    let refresh: AbortController | undefined;
    let waitingForScreen = false;
    let resizeFrame: number | undefined, lastSize = "";
    const send = (value: object) => {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(value)); return true;
    };
    const waitForScreen = (current: WebSocket) => {
      clearTimeout(connectionTimer); waitingForScreen = true;
      connectionTimer = setTimeout(() => {
        if (disposed || socket !== current) return;
        socket = undefined; current.close(); waitingForScreen = false; setConnecting(false); setConnected(false); setWriter(false);
        inputReady.current = false; term.options.disableStdin = true;
        setConnectionError("未收到终端画面，请重新连接；不会重建进程或重发输入。");
      }, 15000);
    };
    const syncDisplay = () => {
      if (disposed || !displaySupported || socket?.readyState !== WebSocket.OPEN) return;
      const shown = !document.hidden && presented();
      if (shown === displayActive) return;
      // Finish an already queued parse before choosing the resume cursor.
      // Otherwise its callback could race a snapshot and duplicate old output.
      if (shown && parsing) return;
      displayActive = shown;
      const identity = ++displayId;
      displayPending = shown ? identity : undefined;
      send({ type: "display", active: shown, id: identity, ...(shown ? { after } : {}) });
      clearProbe(); inputReady.current = false; term.options.disableStdin = true; replaying = true;
      setConnected(false); setConnecting(shown);
      if (shown) waitForScreen(socket);
      else { clearTimeout(connectionTimer); waitingForScreen = false; }
    };
    const clearProbe = () => { clearTimeout(probeTimer); probeTimer = undefined; };
    const wake = () => {
      if (disposed || document.hidden || !allowed.current || !presented() || !isRunning || !probeSupported
          || probeTimer !== undefined || replaying || socket?.readyState !== WebSocket.OPEN) return;
      // A suspended browser can retain an OPEN socket after the network dies.
      // Probe the presentation channel, never the CLI or its input stream.
      const current = socket;
      inputReady.current = false; term.options.disableStdin = true; setConnected(false); setConnecting(true);
      send({ type: "ping", id: ++probeId });
      probeTimer = setTimeout(() => {
        probeTimer = undefined;
        if (disposed || socket !== current) return;
        if (seq > lastAck) setError("部分输入未收到回执，请核验输出；不会自动重发。");
        connect();
      }, 5000);
    };
    const visibility = () => { syncDisplay(); wake(); };
    document.addEventListener("visibilitychange", visibility); window.addEventListener("online", wake);
    const resize = () => {
      if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame);
      resizeFrame = undefined;
      const shown = presented();
      term.options.disableStdin = !allowed.current || !shown || !inputReady.current;
      if (!screenHealthy) return;
      if (!shown) { setPaste(undefined); return; }
      // Only the input owner may reflow the shared display. Viewers follow its size.
      if (!writable || !isRunning || !allowed.current) return;
      if (!host.clientWidth || !host.clientHeight) return;
      fit.fit();
      const size = `${term.cols}:${term.rows}`;
      if (writable && isRunning && allowed.current && size !== lastSize && send({ type: "resize", cols: term.cols, rows: term.rows })) lastSize = size;
      if (serverScreen && writable && allowed.current) send({ type: "theme", ...themeValues });
      if (terminal.agent && writable && isRunning && allowed.current && inputReady.current) send({ type: "ready" });
    };
    const scheduleResize = () => {
      if (disposed || resizeFrame !== undefined) return;
      resizeFrame = requestAnimationFrame(() => { resizeFrame = undefined; resize(); });
    };
    let requestedFont: string | undefined, fontGeneration = 0;
    const theme = (event?: Event) => {
      const style = getComputedStyle(host), color = (name: string) => style.getPropertyValue(name).trim();
      const fontFamily = color("--vibe-font-mono") || "monospace";
      if (requestedFont !== fontFamily) {
        requestedFont = fontFamily;
        const generation = ++fontGeneration;
        const commit = (refit: boolean) => {
          if (disposed || generation !== fontGeneration) return;
          const changed = term.options.fontFamily !== fontFamily;
          term.options.fontFamily = fontFamily;
          if (changed && refit) scheduleResize();
        };
        // xterm measures only when its font option changes. Keep the working
        // font until a declared webfont is loaded, not cached fallback metrics.
        const specification = `${term.options.fontSize}px ${fontFamily}`;
        if (!document.fonts || document.fonts.check(specification, "W")) commit(!!event);
        else void document.fonts.load(specification, "W").then(() => commit(true), () => {
          if (generation === fontGeneration) requestedFont = undefined;
        });
      }
      term.options.theme = { background: color("--vibe-surface"), foreground: color("--vibe-text"), cursor: color("--vibe-text"), selectionBackground: color("--vibe-accent-surface") };
      themeValues = { background: terminalThemeColor(color("--vibe-surface")), foreground: terminalThemeColor(color("--vibe-text")), cursor: terminalThemeColor(color("--vibe-text")) };
      if (serverScreen && writable && allowed.current) send({ type: "theme", ...themeValues });
    };
    theme(); window.addEventListener("newma:themechange", theme);
    const observer = new ResizeObserver(scheduleResize); observer.observe(host);
    const writeInput = (data: string, binary = false) => {
      if (!allowed.current || !presented() || disposed || replaying || !inputReady.current || !writable || !screenHealthy || socket?.readyState !== WebSocket.OPEN) return false;
      if (!data) return false;
      if (binary && !binarySupported) { setError("终端服务尚不支持此鼠标输入，请更新本地服务；没有发送或转成文字。"); return false; }
      if (binary && /[^\x00-\xff]/.test(data)) { setError("鼠标输入不是有效字节，未发送。"); return false; }
      if ((binary ? data.length : new TextEncoder().encode(data).length) > MAX_TERMINAL_INPUT_BYTES) { setError("单次输入超过32KB，请分段粘贴。"); return false; }
      return send({ type: "input", seq: ++seq, data, ...(binary ? { encoding: "latin1" } : {}) });
    };
    const input = term.onData(data => writeInput(data));
    const binaryInput = term.onBinary(data => writeInput(data, true));
    const selection = term.onSelectionChange(() => { setHasSelection(term.hasSelection()); setQuoteResult(undefined); });
    term.attachCustomKeyEventHandler(event => {
      if (!event.isComposing && event.keyCode !== 229 && !ime.isComposing() && terminalNavigationKey(event, navigateFiles.current, navigateContent.current, navigateChanges.current)) return false;
      if (!event.isComposing && event.keyCode !== 229 && !ime.isComposing() && searching.current
          && event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "g") return false;
      if ((event.metaKey || event.ctrlKey) && event.key === "`") return false;
      if ((event.metaKey || event.ctrlKey && event.shiftKey) && event.key.toLowerCase() === "c" && term.hasSelection()) {
        if (event.type === "keydown") clipboardActions.current.copySelection();
        return false;
      }
      return true;
    });
    const view = host.parentElement!;
    let pendingFocus: Element | null | undefined;
    const focusFrom = (origin: Element | null) => {
      if (!presented() || document.activeElement !== origin) return;
      const editor = view.querySelector<HTMLTextAreaElement>('[aria-label="原生 CLI 输入草稿"]');
      if (editor && !editor.closest("[hidden], [inert]")) editor.focus({ preventScroll: true });
      else if (allowed.current && inputReady.current) term.focus();
      else if (allowed.current && isRunning && (replaying || waitingForScreen || probeTimer !== undefined)) pendingFocus = origin;
    };
    const focusInput = () => focusFrom(document.activeElement);
    const completeFocus = () => {
      const origin = pendingFocus; pendingFocus = undefined;
      if (origin !== undefined && inputReady.current && allowed.current) focusFrom(origin);
    };
    const model = (event: Event) => { if (previewModel.current()) event.preventDefault(); };
    const draft = (event: Event) => { if (revealEditor.current()) event.preventDefault(); };
    const command = (event: Event) => {
      const text: unknown = (event as CustomEvent).detail;
      if (typeof text === "string" && previewNativeCommand.current(text)) event.preventDefault();
    };
    const codeQuote = (event: Event) => {
      if (prepareCodeQuote.current((event as CustomEvent<TerminalCodeQuoteRequest>).detail)) event.preventDefault();
    };
    view.addEventListener("kb:terminal-search", openSearch); view.addEventListener("kb:terminal-focus", focusInput); view.addEventListener("kb:terminal-model", model);
    view.addEventListener("kb:terminal-command", command);
    view.addEventListener("kb:terminal-draft", draft);
    view.addEventListener("kb:terminal-code-quote", codeQuote);
    function connect() {
      if (disposed) return;
      rememberReading(); readingPosition = readingRecords.get(fontKey);
      clearProbe();
      const focusOrigin = document.activeElement;
      let initialReplay = true;
      let nativeSession = { nativeSession: terminal.nativeSession, nativeSessionInactiveAt: terminal.nativeSessionInactiveAt };
      const observeNativeSession = (observation: TerminalInfo["nativeSession"], inactiveAt?: number) => {
        const next = mergeNativeSessionObservation(nativeSession, { nativeSession: observation, nativeSessionInactiveAt: inactiveAt });
        if (next === nativeSession) return;
        nativeSession = next;
        if (next.nativeSessionInactiveAt !== undefined) onNativeSession.current?.(terminal.id, undefined, next.nativeSessionInactiveAt);
        else onNativeSession.current?.(terminal.id, next.nativeSession);
      };
      const previous = socket; socket = undefined; previous?.close();
      clearTimeout(connectionTimer);
      writable = false; replaying = true; inputReady.current = false; seq = 0; lastAck = 0;
      lastSize = "";
      term.options.disableStdin = true; setConnected(false); setWriter(false); setConnectionError("");
      waitingForScreen = true; setConnecting(true);
      let current: WebSocket;
      try { current = client.terminalSocket(taskId, targetId, terminal.id, after); }
      catch {
        waitingForScreen = false; setConnecting(false);
        setConnectionError("终端连接未建立，请重新连接；不会重建进程。"); return;
      }
      socket = current;
      displaySupported = false; displayActive = true; displayId = 0; displayPending = undefined;
      // This is a first-screen deadline, not an idle timeout for a quiet CLI.
      waitForScreen(current);
      current.onmessage = event => {
        if (disposed || socket !== current) return;
        let frame; try { frame = JSON.parse(event.data); } catch { setError("终端响应无法解析，未发送输入。"); current.close(); return; }
        if (frame.type === "pong") {
          if (probeTimer !== undefined && frame.id === probeId) {
            clearProbe(); setConnected(true); setConnecting(false);
            inputReady.current = writable && isRunning && screenHealthy && !replaying;
            term.options.disableStdin = !allowed.current || !presented() || !inputReady.current;
            completeFocus();
          }
          return;
        }
        if (frame.type === "inputAck") { lastAck = Math.max(lastAck, frame.seq); return; }
        if (frame.type === "error") { setError(frame.message); return; }
        if (frame.type === "nativeSession") {
          if (frame.id === terminal.id && displayed.current && (!displaySupported || displayActive
              && frame.displayId === displayId && displayPending === undefined)) observeNativeSession(frame.nativeSession, frame.nativeSessionInactiveAt);
          return;
        }
        if (frame.type !== "output" || frame.id !== terminal.id) return;
        displaySupported = frame.displayPause === true;
        syncDisplay();
        if (displaySupported && (!displayActive || displayPending !== undefined && frame.displayId !== displayPending)) return;
        observeNativeSession(frame.nativeSession, frame.nativeSessionInactiveAt);
        clearProbe(); probeSupported = frame.connectionProbe === true;
        binarySupported = frame.binaryInput === true;
        serverScreen = frame.screenMode === "server";
        screenHealthy = !frame.screenError;
        const gainedWriter = !writable && frame.writer;
        retries = 0; writable = frame.writer; isRunning = frame.status === "running";
        if (!writable || !isRunning || frame.screenError) { inputReady.current = false; term.options.disableStdin = true; }
        if (!writable) lastSize = "";
        setConnected(true); setWriter(writable); setRunning(isRunning);
        if (!isRunning) onEnded.current({ id: frame.id, cwd: frame.cwd, status: frame.status, exitCode: frame.exitCode, cols: frame.cols, rows: frame.rows, screenMode: frame.screenMode, agent: frame.agent, screenError: frame.screenError, persistent: frame.persistent, agentPid: frame.agentPid, nativeScrollback: frame.nativeScrollback });
        if (frame.reset) { rememberReading(); readingPosition = readingRecords.get(fontKey); }
        if (frame.replay || frame.reset) { replaying = true; inputReady.current = false; term.options.disableStdin = true; }
        if (frame.reset) {
          term.reset();
          if (!frame.screenSnapshot) setError("较早输出已移出缓存，当前显示保留部分；全屏程序请自行重绘。");
        }
        // Restore at the recorded size before parsing; do not let an in-flight
        // output frame undo the active writer's newer local fit.
        if ((!writable || !isRunning || !allowed.current || frame.replay || frame.reset)
            && (term.cols !== frame.cols || term.rows !== frame.rows)) term.resize(frame.cols, frame.rows);
        if (frame.screenError) setError(frame.screenError);
        else if (screenFailure) {
          const repaired = screenFailure;
          setError(current => current === repaired ? "" : current);
        }
        screenFailure = frame.screenError;
        setScreenFailed(!!frame.screenError);
        const receivedSeq = frame.seq;
        const newOutput = !frame.replay && !!frame.data && receivedSeq > after;
        parsing++;
        term.write(frame.data || "", () => {
          parsing--;
          if (disposed || socket !== current) return;
          const fresh = !displaySupported || displayActive && (displayPending === undefined || displayPending === frame.displayId);
          const resumed = displayPending !== undefined && displayPending === frame.displayId;
          if (fresh) { displayPending = undefined; clearTimeout(connectionTimer); waitingForScreen = false; setConnecting(false); setConnected(true); setConnectionError(""); }
          after = receivedSeq; replaying = !fresh;
          setBracketedPaste(term.modes.bracketedPasteMode);
          inputReady.current = fresh && writable && isRunning && !frame.screenError;
          term.options.disableStdin = !allowed.current || !presented() || !inputReady.current;
          send({ type: "outputAck", seq: receivedSeq });
          changingReading = true;
          if (fresh && !frame.screenError && (gainedWriter || (frame.replay || resumed) && writable)) resize();
          changingReading = false;
          if (fresh && !frame.screenError) restoreReading();
          updateOutputPosition(newOutput);
          if (fresh) completeFocus();
          if (frame.replay && writable) {
            const terminalArea = host.closest("[data-kb-terminal]") || host.parentElement;
            const localControl = focusOrigin === document.body || !!terminalArea?.contains(focusOrigin);
            const keepControl = focusOrigin instanceof Element && !!focusOrigin.closest('[role=tablist], .kb-terminal-search, .kb-terminal-confirm');
            if (initialReplay && allowed.current && presented() && focusOnReplay.current && localControl && !keepControl && document.activeElement === focusOrigin) term.focus();
          }
          initialReplay = false;
          syncDisplay();
        });
      };
      current.onclose = event => {
        if (disposed || socket !== current) return;
        clearProbe();
        clearTimeout(connectionTimer); waitingForScreen = false; setConnecting(false);
        writable = false; inputReady.current = false; term.options.disableStdin = true; setConnected(false); setWriter(false);
        if (seq > lastAck) setError("部分输入未收到回执，请核验输出；不会自动重发。");
        if (isRunning && event.code !== 1008 && retries < 3) reconnectTimer = setTimeout(connect, 500 * 2 ** retries++);
        else if (isRunning) setConnectionError("终端连接已断开，可重新连接核验；不会重建终端。");
      };
    }
    transport.current = { resize, probe: wake, focus: focusFrom, presentation() { if (!presented() || !allowed.current) pendingFocus = undefined; syncDisplay(); restoreReading(); }, latest() {
      if (!presented()) return;
      readingPosition = undefined; readingRecords.delete(fontKey); setReadingNotice("");
      term.scrollToBottom(); setOutputPosition("latest"); term.focus();
    }, key: key => {
      if (writeInput(terminalKeySequence(key, term.modes.applicationCursorKeysMode))) term.focus();
    }, claim: () => { if (allowed.current && presented()) send({ type: "claim" }); }, reconnect: () => {
      if (!allowed.current || !presented() || refresh || waitingForScreen) return;
      clearTimeout(reconnectTimer); retries = 0; setConnecting(true); setConnectionError("");
      const controller = new AbortController(); refresh = controller;
      const deadline = setTimeout(() => {
        if (disposed || refresh !== controller) return;
        refresh = undefined; controller.abort(); setConnecting(false);
        setConnectionError("连接核验超时，请重新连接；已有输入不会重发。");
      }, 15000);
      refreshTimer = deadline;
      void client.connect(controller.signal).then(() => {
        if (disposed || controller.signal.aborted || refresh !== controller) return;
        refresh = undefined; connect();
      }).catch(() => {
        if (disposed || controller.signal.aborted || refresh !== controller) return;
        refresh = undefined; setConnecting(false); setConnectionError("本地服务未连接，已有输入不会重发。");
      }).finally(() => clearTimeout(deadline));
    } };
    connect();
    return () => { rememberReading(); disposed = true; clearProbe(); document.removeEventListener("visibilitychange", visibility); window.removeEventListener("online", wake); refresh?.abort(); clearTimeout(refreshTimer); clearTimeout(connectionTimer); clearTimeout(reconnectTimer); if (resizeFrame !== undefined) cancelAnimationFrame(resizeFrame); socket?.close(); input.dispose(); binaryInput.dispose(); selection.dispose(); scroll.dispose(); fileLinks.dispose(); clipboardWrites.dispose(); disposeQueries(); observer.disconnect(); window.removeEventListener("newma:themechange", theme); view.removeEventListener("kb:terminal-search", openSearch); view.removeEventListener("kb:terminal-focus", focusInput); view.removeEventListener("kb:terminal-model", model); view.removeEventListener("kb:terminal-command", command); view.removeEventListener("kb:terminal-draft", draft); view.removeEventListener("kb:terminal-code-quote", codeQuote); term.dispose(); emulator.current = undefined; transport.current = undefined; };
  }, [client, taskId, targetId, terminal.id, readingRecords]);

  useEffect(() => {
    if (!focusRequest || consumedFocus.current === focusRequest) return;
    consumedFocus.current = focusRequest;
    if (available && visible) transport.current?.focus(focusRequest.origin);
  }, [focusRequest, available, visible, client, taskId, targetId, terminal.id]);

  useEffect(() => {
    const term = emulator.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    // Measure after xterm updates glyph dimensions. Only the current writer
    // may resize the shared PTY; a viewer's zoom stays on this display.
    const frame = requestAnimationFrame(() => transport.current?.resize());
    return () => cancelAnimationFrame(frame);
  }, [fontSize, client, taskId, targetId, terminal.id]);

  return <section {...ime.bind} className="kb-terminal-view" data-kb-terminal-view data-input-ready={available && writer && connected && running && !screenFailed} aria-label="交互终端" onFocusCapture={() => {
    if (presented() && emulator.current?.options.disableStdin) transport.current?.resize();
  }} onKeyDownCapture={event => {
    ime.bind.onKeyDownCapture?.(event);
    if (!presented() || event.defaultPrevented || ime.isComposingKey(event)) return;
    // Only Cmd+G is reserved in the CLI screen. Ctrl+G and F3 still belong to it.
    if (searchOpen && event.metaKey && !event.ctrlKey && !event.altKey && event.key.toLowerCase() === "g"
        && event.target instanceof Element && event.target.closest(".kb-terminal-screen")) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) event.currentTarget.querySelector<HTMLButtonElement>(`[aria-label="${event.shiftKey ? "上一处终端匹配" : "下一处终端匹配"}"]:not(:disabled)`)?.click();
      return;
    }
    if (terminal.agent?.nativeId && event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey
        && event.target instanceof Element && event.target.closest(".kb-terminal-screen")) {
      event.preventDefault(); event.stopPropagation();
      if (!canInput || !inputReady.current || event.repeat) return;
      if (newlineKey) transport.current?.key(newlineKey);
      else {
        setError("此 CLI 的换行按键尚未核验，已打开多行草稿；原输入保留，没有发送。");
        setEditorOpen(true);
      }
      return;
    }
    if (terminal.agent?.nativeId && event.metaKey && !event.ctrlKey && !event.altKey && event.shiftKey && event.key.toLowerCase() === "a"
        && event.target instanceof Element && event.target.closest('.kb-terminal-screen, [aria-label="原生 CLI 输入草稿"]')) {
      const picker = conversationAttachmentInput(event.currentTarget);
      if (picker) {
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat) picker.click();
      }
      return;
    }
    if (terminal.agent?.nativeId && event.metaKey && !event.ctrlKey && !event.altKey && event.shiftKey && event.key.toLowerCase() === "e") {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) revealEditor.current();
      return;
    }
    if (event.metaKey && !event.ctrlKey && !event.altKey && ["=", "+", "-", "0"].includes(event.key)
        && event.target instanceof Element && event.target.closest(".kb-terminal-screen")) {
      event.preventDefault(); event.stopPropagation();
      changeFont(event.key === "0" ? 11 : fontSize + (event.key === "-" ? -1 : 1));
      return;
    }
    if (canQuoteOutput && available && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.key === "Enter"
        && event.target instanceof Element && event.target.closest(".kb-terminal-screen") && emulator.current?.hasSelection()) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) quoteSelection();
      return;
    }
    // Ctrl+F remains shell cursor movement. Search uses Cmd+F / Ctrl+Shift+F.
    if (event.altKey || event.key.toLowerCase() !== "f") return;
    if (event.metaKey && !event.ctrlKey && !event.shiftKey || event.ctrlKey && !event.metaKey && event.shiftKey) {
      event.preventDefault(); event.stopPropagation(); openSearch();
    }
  }} onPasteCapture={event => {
    if (!(event.target instanceof Element) || !event.target.closest('[aria-label="原生 CLI 输入草稿"]') || !event.clipboardData.files?.length) return;
    event.preventDefault(); event.stopPropagation();
    if (uploadAttachment && allowed.current && presented() && inputReady.current) void attachments.add(Array.from(event.clipboardData.files));
  }} onDragOver={event => {
    if (!(event.target instanceof Element) || !event.target.closest('[aria-label="原生 CLI 输入草稿"]') || !event.dataTransfer.types.includes("Files")) return;
    event.preventDefault(); event.stopPropagation();
    event.dataTransfer.dropEffect = uploadAttachment && allowed.current && presented() && inputReady.current ? "copy" : "none";
  }} onDrop={event => {
    if (!(event.target instanceof Element) || !event.target.closest('[aria-label="原生 CLI 输入草稿"]') || !event.dataTransfer.files.length) return;
    event.preventDefault(); event.stopPropagation();
    if (uploadAttachment && allowed.current && presented() && inputReady.current) void attachments.add(Array.from(event.dataTransfer.files));
  }} onKeyDown={event => {
    if (!ime.isComposingKey(event) && terminalNavigationKey(event, fileNavigation, contentNavigation, changesNavigation)) {
      if (event.repeat) { event.preventDefault(); event.stopPropagation(); }
      return;
    }
    if (!((event.metaKey || event.ctrlKey) && event.key === "`")) event.stopPropagation();
    if (event.key === "Escape") { event.preventDefault(); if (paste) setPaste(undefined); }
  }}>
    <div className="kb-terminal-toolbar">
      <small>{screenFailed ? "终端画面服务已断开 · 输入已暂停" : !available ? "任务状态待刷新 · 暂停输入，保留输出" : running ? connected ? writer ? "可输入 · Ctrl+C 中断" : "另一窗口正在输入" : connecting ? "连接中…" : "连接已断开 · 输出保留" : "终端已结束"}</small>
      {running && connected && !writer && !screenFailed && <button disabled={!available} onClick={() => transport.current?.claim()}>接管输入</button>}
      {running && (!connected || screenFailed) && <button disabled={!available || connecting} onClick={() => transport.current?.reconnect()}>重新连接</button>}
      {outputPosition !== "latest" && <button type="button" aria-label="回到最新终端输出" title="只移动当前视图，不发送输入" onClick={() => transport.current?.latest()}>{outputPosition === "unread" ? "有新输出 · 回到最新" : "回到最新"}</button>}
      <button type="button" aria-expanded={searchOpen} title="搜索终端输出 · ⌘F / Ctrl+Shift+F；选中文字可直接搜索" onClick={() => searchOpen ? closeSearch() : openSearch()}>搜索输出</button>
      <button type="button" ref={keysButton} aria-expanded={keysOpen} title="原生按键 · 适合触屏或没有实体键盘时使用" onClick={() => setKeysOpen(value => !value)}>按键</button>
      {terminal.agent?.nativeId && <button type="button" ref={editorButton} data-kb-native-draft-trigger aria-expanded={editorOpen && !paste} disabled={!!paste}
        title={"编辑多行需求 · ⌘⇧E；填入不发送" + (newlineKey ? "；Shift+Enter 在原 CLI 输入框内换行" : "")}
        onClick={() => setEditorOpen(value => !value)}>编辑输入</button>}
      <label className="kb-terminal-font">字号<select aria-label="终端字号" value={fontSize} title="仅调整此终端 · ⌘+/− · ⌘0 恢复11"
        onChange={event => changeFont(Number(event.target.value))}>
        {fontSizes.map(size => <option key={size} value={size}>{size}</option>)}
      </select></label>
      {canQuoteOutput && <button type="button" disabled={!available || !visible || !hasSelection} title="将选中的输出加入草稿 · Alt+Enter，不自动发送"
        onMouseDown={event => event.preventDefault()} onClick={quoteSelection}>引用所选输出</button>}
      {clipboard.buttons}
      {nativeCommands.length > 0 && <label className="kb-terminal-font">CLI 功能<select ref={nativePicker} data-kb-native-command-picker data-kb-native-model={modelCommand ? "true" : undefined} aria-label="原生 CLI 功能" value=""
        disabled={!canInput || !!paste && !paste.native} title="先预览并确认填入，再在 CLI 内回车；不会自动执行"
        onChange={event => { previewNativeCommand.current(event.target.value); }}>
        <option value="">选择功能…</option>
        {nativeCommands.map(command => <option key={command.text} value={command.text}>{command.label} · {command.text}</option>)}
      </select></label>}
      <button onClick={() => emulator.current?.clear()}>清屏</button>
    </div>
    {keysOpen && <div className="kb-terminal-toolbar" role="group" aria-label="终端快捷按键" onKeyDown={event => {
      event.stopPropagation();
      if (event.key === "Escape" && isPlainKey(event) && !ime.isComposingKey(event)) {
        event.preventDefault();
        if (event.repeat) return;
        setKeysOpen(false);
        if (allowed.current && presented() && inputReady.current) emulator.current?.focus();
        else keysButton.current?.focus({ preventScroll: true });
      }
    }}>
      {TERMINAL_KEYS.map(key => <button key={key.id} type="button" aria-label={"终端按键 " + key.label} title={key.title} disabled={!canInput}
        onClick={() => { if (canInput) transport.current?.key(key.id); }}>{key.label}</button>)}
      {newlineKey && <button type="button" aria-label="终端按键 换行" title="Shift+Enter · 使用原 CLI 的换行键，不追加发送回车" disabled={!canInput}
        onClick={() => { if (canInput) transport.current?.key(newlineKey); }}>换行</button>}
      <label className="kb-terminal-font kb-terminal-key-picker">组合键<select aria-label="终端组合键" value={extendedKey} disabled={!canInput}
        onChange={event => setExtendedKey(event.target.value as TerminalKey | "")}>
        <option value="">选择按键…</option>
        {TERMINAL_KEY_GROUPS.map(group => <optgroup key={group.label} label={group.label}>
          {group.keys.map(key => <option key={key.id} value={key.id}>{key.label}</option>)}
        </optgroup>)}
      </select></label>
      <button type="button" aria-label="发送所选按键" disabled={!canInput || !extendedKey}
        title="直接传入所选按键；具体行为由当前 CLI 决定，不追加其他输入"
        onClick={() => { if (canInput && extendedKey) transport.current?.key(extendedKey); }}>发送按键</button>
      {terminalKeyInfo(extendedKey)?.note && <small className="kb-terminal-key-note" role="status" aria-label="所选按键说明">{terminalKeyInfo(extendedKey)!.note}</small>}
    </div>}
    <TerminalSearch terminal={emulator.current} open={searchOpen} request={searchRequest} active={visible} close={closeSearch} />
    {attachments.controls}
    <div ref={container} className="kb-terminal-screen" data-readonly={!writer || !running || !available} onDragOver={event => {
      if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); event.stopPropagation(); event.dataTransfer.dropEffect = uploadAttachment && inputReady.current ? "copy" : "none"; }
    }} onDrop={event => {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault(); event.stopPropagation();
      if (uploadAttachment && allowed.current && presented() && inputReady.current) void attachments.add(Array.from(event.dataTransfer.files));
    }} onPasteCapture={event => {
      if (!available || !presented()) { event.preventDefault(); event.stopPropagation(); return; }
      if (event.clipboardData.files?.length) {
        event.preventDefault(); event.stopPropagation();
        if (uploadAttachment && inputReady.current) void attachments.add(Array.from(event.clipboardData.files));
        return;
      }
      const text = event.clipboardData.getData("text/plain");
      if (!terminalPasteNeedsPreview(text, emulator.current?.modes.bracketedPasteMode === true)) return;
      event.preventDefault(); event.stopPropagation(); setPaste({ text, origin: emulator.current?.textarea });
    }} />
    <small className="kb-terminal-note">{terminal.nativeScrollback && running ? "滚轮查看托管历史；Esc 返回输入。" : ""}按住 Option（Mac）或 Shift（Windows/Linux）拖动选择文字。⌘/Ctrl 单击网页链接打开网页{openFile ? "；单击文件路径在当前工程中只读查看。" : "。"}</small>
    {readingNotice && <small className="kb-terminal-note" role="status">{readingNotice}</small>}
    {terminal.agent?.nativeId && <TerminalInputEditor key={JSON.stringify([client.draftScope?.(), nativeIdentity])} client={client} identity={nativeIdentity}
      tool={terminal.agent.tool} files={available ? completeFiles : undefined} history={promptHistory}
      fileNavigation={fileNavigation} contentNavigation={contentNavigation} changesNavigation={changesNavigation}
      focusRequest={editorFocus}
      open={editorOpen} visible={visible && !paste} active={canInput} close={() => { setEditorOpen(false); editorButton.current?.focus({ preventScroll: true }); }}
      fill={text => {
        const term = emulator.current;
        if (!canInput || !presented() || !inputReady.current || !term) return "当前不可输入；草稿保留，没有填入。";
        if (/[\r\n]/.test(text) && !term.modes.bracketedPasteMode) return "CLI 未启用多行粘贴保护，未填入。请先回到 CLI 输入框，或改为单行。";
        if (terminalPasteBytes(text, term.modes.bracketedPasteMode) > MAX_TERMINAL_INPUT_BYTES) return "加上 CLI 粘贴标记后超过32KB，未填入；请缩小范围。";
        term.paste(text); term.focus();
      }} />}
    {paste && <div className="kb-terminal-confirm" data-kb-child-layer role="group" aria-label={paste.native ? "原生命令确认" : paste.prepared ? "代码传入确认" : "多行粘贴确认"} onKeyDown={event => {
      if (!ime.isComposingKey(event) && terminalNavigationKey(event, fileNavigation, contentNavigation, changesNavigation)) return;
      event.stopPropagation();
      if (!event.defaultPrevented && event.key === "Escape" && isPlainKey(event) && !ime.isComposingKey(event)) {
        event.preventDefault(); if (!event.repeat) cancelPaste();
      } else if (!paste.prepared && !ime.isComposingKey(event) && event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        event.preventDefault(); if (!event.repeat) confirmPaste();
      }
    }}><span>{paste.native ? `${paste.native.command.note} 仅填入命令，不清空已有输入、不追加回车。请先确认 CLI 处于空白输入框，而不是审批或其他菜单。`
        : paste.prepared ? "代码尚未传入。确认粘贴可能直接执行多行命令，不会清空终端已有输入；请检查当前 shell 状态。"
        : "可编辑后再粘贴 · ⌘/Ctrl+Enter 确认。不清空已有输入、不追加回车；多行仍可能执行命令。"}</span>
      {!paste.native ? <textarea ref={inputPreview} aria-label={paste.prepared ? "待传入终端的代码" : "待粘贴的终端文字"} rows={3} value={paste.text}
        onChange={event => setPaste(value => value ? { ...value, text: event.target.value } : value)} />
        : <pre>{paste.text.slice(0, 1500)}{paste.text.length > 1500 ? "…" : ""}</pre>}
      {pasteTooLarge && <small role="status">超过单次32KB上限，请缩小范围；未截断、未传入。</small>}
      <button type="button" ref={commandConfirm} disabled={!canInput || !paste.text || (paste.prepared && !paste.text.trim()) || pasteTooLarge}
        title={paste.prepared ? "检查代码后点击确认，不追加回车" : "⌘/Ctrl+Enter 确认填入，不追加回车"} onClick={confirmPaste}
      >{paste.native ? "确认填入命令" : paste.prepared ? "确认传入终端" : "确认粘贴"}</button><button type="button" data-kb-child-layer-close onClick={cancelPaste}>取消</button></div>}
    {(error || connectionError) && <small className="kb-inline-error" role="alert">{[error, connectionError].filter(Boolean).join(" ")}</small>}
    {quoteResult && <small className={quoteResult.error ? "kb-inline-error" : undefined} role={quoteResult.error ? "alert" : "status"}>{quoteResult.error || (quote ? "已加入对话草稿，尚未发送。" : "已加入原生输入草稿，尚未填入或发送。")}</small>}
    {clipboard.feedback}
  </section>;
}
