import { createContext, lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ProjectDocument, ProjectReference, createLocalSessionClient } from "./local-session-client";
import type { FileDraft } from "./project-editor-drafts";
import type { EditorFocusRequest } from "./CodeEditor";
import { CodeEditorSurface, EditorLoadBoundary } from "./CodeEditorSurface";
import { ConversationImage } from "./ConversationImage";
import { ConversationArtifact } from "./ConversationArtifact";
import { scrollConversationTarget } from "./conversation-scroll";
import type { CodeQuote } from "./code-quote";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { isArtifactReference, isImageReference } from "./file-reference";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";
import type { PdfReadingPosition } from "./PdfPreview";
import { captureReferenceOrigin, useReferenceReturn, type ReferenceOrigin } from "./reference-return";
export { isFileReference, isImageReference } from "./file-reference";

const OpenReference = createContext<((reference: string, runId?: string, expectedTargetId?: string, origin?: HTMLElement) => void) | undefined>(undefined);
export const useFileReference = () => useContext(OpenReference);
export const ReferenceRun = createContext<string | undefined>(undefined);

export function FileReferenceLink({ href, children, literal = false, expectedTargetId }: { href: string; children: ReactNode; literal?: boolean; expectedTargetId?: string }) {
  const open = useContext(OpenReference), runId = useContext(ReferenceRun);
  return <button type="button" className="kb-file-reference" disabled={!open} title={open ? "在看板内查看当前文件 · " + href : "当前视图未接入工程文件"}
    onClick={event => {
      // Native paths are literal names, unlike Markdown URLs. Preserve '%' and
      // other URL characters through the existing reference endpoint's decode.
      // A link inside a disclosure title must not also toggle that disclosure.
      event.preventDefault();
      open?.(literal ? encodeURIComponent(href) : href, runId, expectedTargetId, event.currentTarget);
    }}>{children}</button>;
}

const noop = () => {};
const artifactReadings = connectionRecords<PdfReadingPosition>();
function loadSourceEditor() {
  let deadline: ReturnType<typeof setTimeout>;
  return Promise.race([import("./SourceProjectEditor"), new Promise<never>((_resolve, reject) => {
    deadline = setTimeout(() => reject(new Error("工程编辑器加载超时")), 15_000);
  })]).finally(() => clearTimeout(deadline));
}
type ReferenceLocation = { reference: string; runId?: string; targetId?: string };
type ReferenceTrail = { scope: object; entries: ReferenceLocation[]; index: number };
type PreviewScroll = { node: HTMLElement; top: number; left: number };

/** Move the portal's container, not its React destination, to keep the PDF alive. */
function PdfReaderSurface({ host, position, children }: { host?: HTMLElement; position?: PreviewScroll; children: ReactNode }) {
  const [surface] = useState(() => {
    const node = document.createElement("div");
    node.style.display = "contents";
    return node;
  });
  const home = useRef<HTMLDivElement | null>(null);
  const attachHome = useCallback((node: HTMLDivElement | null) => {
    home.current = node;
    // Attach before the portal children run their layout effects.
    if (node) node.appendChild(surface);
    else surface.remove();
  }, [surface]);
  useLayoutEffect(() => {
    const parent = host || home.current;
    if (parent && surface.parentElement !== parent) {
      parent.appendChild(surface);
      // Reparenting can reset scroll offsets even though React and canvas survive.
      if (position && surface.contains(position.node)) {
        position.node.scrollTop = position.top;
        position.node.scrollLeft = position.left;
      }
    }
  }, [host, surface, position]);
  return <><div ref={attachHome} style={{ display: "contents" }} />{createPortal(children, surface)}</>;
}

export function FileReferenceProvider({ taskId, client, children, onResolved, onNavigate, onReturnNavigate, onQuote, targetId, active = true, allowSourceEditing = false }: {
  taskId: string; client: ReturnType<typeof createLocalSessionClient>; children: ReactNode;
  onResolved?: (reference: ProjectReference, focusRequest: EditorFocusRequest) => void; onNavigate?: () => void; onReturnNavigate?: () => void;
  onQuote?: (selection: CodeQuote, reference: ProjectReference) => string | undefined;
  targetId?: string;
  active?: boolean;
  allowSourceEditing?: boolean;
}) {
  const request = useRef<AbortController | undefined>(undefined);
  const lastRead = useRef<ReferenceLocation | undefined>(undefined);
  const callbacks = useRef({ onResolved, onNavigate }); callbacks.current = { onResolved, onNavigate };
  const [result, setResult] = useState<ProjectReference>(), [error, setError] = useState(""), [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<FileDraft>(), [restoreReading, setRestoreReading] = useState(false);
  const [editing, setEditing] = useState(false), [editFocus, setEditFocus] = useState<EditorFocusRequest>();
  const sourceEdit = useRef({ active, editing, result }); sourceEdit.current = { active, editing, result };
  const [SourceEditor, setSourceEditor] = useState(() => lazy(loadSourceEditor)), [editAttempt, setEditAttempt] = useState(0);
  const canEditSource = allowSourceEditing && result?.sourceEditable && typeof client.sourceProjectDocument === "function" && typeof client.saveSourceProjectDocument === "function";
  const readings = useRef<{ scope: object; documents: Map<string, FileDraft> } | undefined>(undefined);
  const [picture, setPicture] = useState<{ blob: Blob; reference: string }>();
  const [artifact, setArtifact] = useState<{ blob: Blob; reference: string; reading: PdfReadingPosition }>();
  const [readerHost, setReaderHost] = useState<HTMLElement>();
  const readerScroll = useRef<PreviewScroll | undefined>(undefined);
  useEffect(() => { if (!artifact) readerScroll.current = undefined; }, [artifact]);
  const readerButton = useRef<HTMLButtonElement>(null);
  const leavingReader = useRef(false);
  const [focusRequest, setFocusRequest] = useState<EditorFocusRequest>();
  const preview = useRef<HTMLElement>(null);
  const returnFocus = useRef<Element | null>(null);
  const previousButton = useRef<HTMLButtonElement>(null), nextButton = useRef<HTMLButtonElement>(null);
  const scope = useMemo(() => ({}), [client, taskId, targetId]);
  const referenceOrigin = useRef<ReferenceOrigin | undefined>(undefined);
  const returnToOrigin = useReferenceReturn(scope, active, onReturnNavigate || onNavigate);
  const previousScope = useRef(scope);
  const pendingRead = useRef(loading); pendingRead.current = loading;
  const [trail, setTrail] = useState<ReferenceTrail>();
  const currentTrail = trail?.scope === scope ? trail : undefined;
  const canBack = !!currentTrail?.entries[currentTrail.index - 1]?.targetId;
  const canForward = !!currentTrail?.entries[currentTrail.index + 1]?.targetId;
  const ime = useImeKeyboardGuard(taskId);
  const closePreview = () => {
    if (readerHost) leavingReader.current = true;
    setReaderHost(undefined);
    request.current?.abort(); setLoading(false); setError(""); setResult(undefined); setPicture(undefined); setArtifact(undefined); setEditing(false);
    lastRead.current = undefined;
    readings.current = undefined; setDraft(undefined);
    setTrail(undefined);
    const origin = returnFocus.current;
    if (referenceOrigin.current && returnToOrigin(referenceOrigin.current)) return;
    if (origin instanceof HTMLElement && origin.isConnected && !origin.closest("details:not([open])")) origin.focus({ preventScroll: true });
  };
  useEffect(() => {
    // Activity reconnects effects when the same conversation is shown again.
    // Keep its loaded preview; only a different task/project/connection resets it.
    if (previousScope.current !== scope) {
      previousScope.current = scope;
      referenceOrigin.current = undefined;
      setReaderHost(undefined); setResult(undefined); setDraft(undefined); readings.current = undefined; lastRead.current = undefined;
      setPicture(undefined); setArtifact(undefined); setError(""); setLoading(false); setEditing(false);
    } else if (pendingRead.current && request.current?.signal.aborted) {
      setLoading(false); setError("文件读取已中断，请重试。");
    }
    return () => request.current?.abort();
  }, [scope]);
  useEffect(() => {
    if (active) return;
    setReaderHost(undefined);
    request.current?.abort(); setLoading(false); setError(""); setResult(undefined); setPicture(undefined); setArtifact(undefined); setFocusRequest(undefined); setTrail(undefined);
    readings.current = undefined; lastRead.current = undefined; setDraft(undefined); setEditing(false);
  }, [active]);
  const readReference = useCallback((reference: string, runId?: string, expectedTargetId?: string, navigation: "open" | "travel" | "retry" = "open", origin?: HTMLElement) => {
    if (!active) return;
    setReaderHost(undefined);
    setEditing(false);
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    // History controls stay focused for repeated navigation. Opening a file
    // or explicitly retrying may focus its editor after the read completes.
    if (navigation === "open") referenceOrigin.current = captureReferenceOrigin(origin || document.activeElement);
    const source = referenceOrigin.current;
    const focus: EditorFocusRequest = { origin: navigation === "travel" ? preview.current : document.activeElement,
      ...(source && { returnToReference: () => returnToOrigin(source) }) };
    const target = expectedTargetId ?? targetId;
    lastRead.current = { reference, runId, targetId: target };
    if (navigation === "open") {
      returnFocus.current = origin || document.activeElement;
      if (!callbacks.current.onResolved) setTrail(previous => {
        // Image responses are blobs, so only an explicit project can bind them.
        if ((isImageReference(reference) || isArtifactReference(reference)) && !target) return undefined;
        const current = previous?.scope === scope ? previous : undefined;
        const entries = current ? current.entries.slice(0, current.index + 1) : [];
        const last = entries.at(-1);
        if (last?.reference === reference && last.runId === runId && (!target || last.targetId === target)) return current;
        entries.push({ reference, runId, targetId: target });
        if (entries.length > 50) entries.shift();
        return { scope, entries, index: entries.length - 1 };
      });
    }
    setFocusRequest(focus);
    callbacks.current.onNavigate?.(); setLoading(true); setError(""); setResult(undefined); setPicture(undefined); setArtifact(undefined);
    const deadline = setTimeout(() => {
      controller.abort(); setLoading(false);
      setError(`${isImageReference(reference) ? "图片" : "文件"}读取超时，请重试`);
    }, 15_000);
    // Closing, switching files or hiding a warm conversation also clears its
    // deadline. A cancelled read must never revive the preview later.
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    const fail = (reason: unknown, fallback: string) => {
      clearTimeout(deadline);
      if (!controller.signal.aborted) { setLoading(false); setError(reason instanceof Error ? reason.message : fallback); }
    };
    if (isImageReference(reference)) {
      void client.projectImageReference(taskId, reference, runId, controller.signal, target).then(blob => {
        clearTimeout(deadline);
        if (controller.signal.aborted) return;
        // The retry button disappears on success; keep keyboard focus in the
        // preview, unless the reader has already returned to another control.
        if (navigation === "retry" && document.activeElement === focus.origin)
          preview.current?.querySelector<HTMLButtonElement>("[data-kb-reference-preview-close]")?.focus({ preventScroll: true });
        setLoading(false); setPicture({ blob, reference });
      }).catch(reason => fail(reason, "图片暂不可读"));
      return;
    }
    if (isArtifactReference(reference)) {
      void client.projectArtifactReference(taskId, reference, runId, controller.signal, target).then(blob => {
        clearTimeout(deadline);
        if (controller.signal.aborted) return;
        if (navigation === "retry" && document.activeElement === focus.origin)
          preview.current?.querySelector<HTMLButtonElement>("[data-kb-reference-preview-close]")?.focus({ preventScroll: true });
        const records = artifactReadings(client), key = JSON.stringify([taskId, target, runId, reference]);
        const reading = records.get(key) || { page: 1, top: 0 };
        rememberConversation(records, key, reading);
        setLoading(false); setArtifact({ blob, reference, reading });
      }).catch(reason => fail(reason, "成果文件暂不可读"));
      return;
    }
    const response = target ? client.projectReference(taskId, reference, runId, controller.signal, target)
      : client.projectReference(taskId, reference, runId, controller.signal);
    void response.then(value => {
      clearTimeout(deadline);
      if (controller.signal.aborted) return;
      setLoading(false);
      if (callbacks.current.onResolved) callbacks.current.onResolved(value, focus);
      else {
        // Keep only recent editor states, never use their content instead of a
        // disk read. Changed files start from the reference line again.
        const documents = readings.current?.scope === scope ? readings.current.documents : new Map<string, FileDraft>();
        readings.current = { scope, documents };
        const key = JSON.stringify([value.targetId, reference, runId]);
        const cached = navigation !== "open" ? documents.get(key) : undefined;
        const resume = !!cached?.state && cached.disk.path === value.path && cached.text === value.text;
        const next = resume ? cached! : { disk: value, text: value.text };
        next.disk = value;
        documents.delete(key); documents.set(key, next);
        if (documents.size > 12) documents.delete(documents.keys().next().value!);
        setDraft(next); setRestoreReading(resume);
        setResult(value);
        setTrail(previous => {
          if (previous?.scope !== scope) return previous;
          const entry = previous.entries[previous.index];
          if (!entry || entry.reference !== reference || entry.runId !== runId) return previous;
          const resolved = { ...entry, targetId: value.targetId };
          // An unbound source link may resolve in a changed project. Start a
          // fresh trail instead of silently reusing the old project's paths.
          if ((entry.targetId && entry.targetId !== value.targetId)
              || (!target && previous.entries.some(location => location.targetId && location.targetId !== value.targetId)))
            return { scope, entries: [resolved], index: 0 };
          const entries = [...previous.entries]; entries[previous.index] = resolved;
          return { ...previous, entries };
        });
      }
    }).catch(reason => fail(reason, "文件暂不可读"));
  }, [client, taskId, targetId, active, scope, returnToOrigin]);
  const open = useCallback((reference: string, runId?: string, expectedTargetId?: string, origin?: HTMLElement) => {
    readReference(reference, runId, expectedTargetId, "open", origin);
  }, [readReference]);
  function travel(step: -1 | 1) {
    if (!active || !currentTrail) return;
    const index = currentTrail.index + step, destination = currentTrail.entries[index];
    if (!destination?.targetId) return;
    setTrail({ ...currentTrail, index });
    readReference(destination.reference, destination.runId, destination.targetId, "travel");
  }
  function recoverRead() {
    if (loading) {
      request.current?.abort(); setLoading(false); setError("已取消读取，可手动重试");
    } else if (lastRead.current) {
      const location = lastRead.current;
      readReference(location.reference, location.runId, location.targetId, "retry");
    }
  }
  function sourceFileChanged(document: ProjectDocument) {
    const current = sourceEdit.current;
    if (!current.active || !current.editing || current.result !== result || !result || document.targetId !== result.targetId) return;
    const location = { reference: encodeURIComponent(document.path), targetId: document.targetId };
    lastRead.current = location;
    setResult({ ...result, ...document, editable: false, line: 1, column: 1 });
    setTrail({ scope, entries: [location], index: 0 });
  }
  const reveal = useMemo(() => result && !restoreReading ? { path: result.path, line: result.line, column: result.column, matchText: "", preview: "", matchStart: 0, matchEnd: 0 } : undefined, [result, restoreReading]);
  const revealArtifact = useCallback(() => {
    if (active && !readerHost && (document.activeElement === focusRequest?.origin || preview.current?.contains(document.activeElement)))
      scrollConversationTarget(preview.current, "start");
  }, [active, focusRequest, readerHost]);
  const rememberReaderScroll = () => {
    const node = preview.current?.querySelector<HTMLElement>(".kb-pdf-page");
    readerScroll.current = node ? { node, top: node.scrollTop, left: node.scrollLeft } : undefined;
  };
  const leaveReader = () => { rememberReaderScroll(); leavingReader.current = true; setReaderHost(undefined); };
  useLayoutEffect(() => {
    if (!readerHost) {
      if (leavingReader.current) {
        leavingReader.current = false;
        const target = readerButton.current || returnFocus.current;
        if (target instanceof HTMLElement && target.isConnected) target.focus({ preventScroll: true });
      }
      return;
    }
    // Stay inside the conversation, keeping its draft and history mounted.
    const messages = readerHost.querySelector<HTMLElement>(".kb-messages");
    const wasInert = messages?.inert;
    if (messages) messages.inert = true;
    readerHost.dataset.kbArtifactReading = "true";
    readerButton.current?.focus({ preventScroll: true });
    return () => { if (messages) messages.inert = wasInert || false; delete readerHost.dataset.kbArtifactReading; };
  }, [readerHost]);
  useConversationLayerDismiss(preview, !!readerHost, () => { leaveReader(); return true; });
  useEffect(() => {
    if (active && (result || picture || error) && (document.activeElement === focusRequest?.origin || preview.current?.contains(document.activeElement)))
      scrollConversationTarget(preview.current);
  }, [result, picture, error, focusRequest, active]);
  const previewContent = active && (loading || error || result || picture || artifact) && <section {...ime.bind} className="kb-reference-preview" data-reader-expanded={readerHost ? "true" : undefined} ref={preview} aria-label="引用文件" onKeyDownCapture={event => {
      ime.bind.onKeyDownCapture?.(event);
      if (!event.defaultPrevented && !ime.isComposingKey(event) && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
          && ["ArrowLeft", "ArrowRight"].includes(event.key)
          && !(event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]'))) {
        // Do not let file navigation switch the surrounding task instead.
        event.preventDefault(); event.stopPropagation();
        if (!event.repeat && (event.key === "ArrowLeft" ? canBack : canForward)) {
          (event.key === "ArrowLeft" ? previousButton : nextButton).current?.focus({ preventScroll: true });
          travel(event.key === "ArrowLeft" ? -1 : 1);
        }
      }
    }} onKeyDown={event => {
      if (event.defaultPrevented || ime.isComposingKey(event) || event.key !== "Escape" || !isPlainKey(event)) return;
      event.preventDefault(); event.stopPropagation(); if (!event.repeat) { if (readerHost) leaveReader(); else closePreview(); }
    }}>
      <div className="kb-changes-toolbar"><strong>{result ? `${result.targetLabel} · ${result.path}:${result.line}` : picture?.reference || artifact?.reference || "引用文件"}</strong>
        {artifact?.blob.type === "application/pdf" && <button ref={readerButton} type="button" data-kb-reader-exit={readerHost ? "true" : undefined} aria-pressed={!!readerHost} onClick={() => {
          if (readerHost) leaveReader();
          else { const host = preview.current?.closest<HTMLElement>(".kb-chat-body"); if (host) { rememberReaderScroll(); setReaderHost(host); } }
        }}>{readerHost ? "返回对话" : "专注阅读"}</button>}
        {currentTrail && currentTrail.entries.length > 1 && <>
          <button ref={previousButton} type="button" aria-label="返回上一文件位置" aria-disabled={!canBack} title="返回上一文件位置 · Alt+←；重新读取当前磁盘"
            onClick={() => travel(-1)}>←</button>
          <button ref={nextButton} type="button" aria-label="前往下一文件位置" aria-disabled={!canForward} title="前往下一文件位置 · Alt+→；重新读取当前磁盘"
            onClick={() => travel(1)}>→</button>
        </>}
        {canEditSource && <button type="button" aria-pressed={editing} onClick={() => {
          if (editing) {
            const location = lastRead.current;
            setEditing(false);
            if (location) readReference(location.reference, location.runId, result?.targetId || location.targetId, "retry");
          } else {
            setEditFocus({ origin: document.activeElement }); setSourceEditor(() => lazy(loadSourceEditor)); setEditAttempt(value => value + 1); setEditing(true);
          }
        }}>
          {editing ? "返回只读查看" : "编辑此文件"}</button>}
        <button type="button" data-kb-reference-preview-close onClick={closePreview} title="关闭文件查看 · Esc">关闭文件查看</button></div>
      {(loading || error) && <div className="kb-changes-toolbar">
        <small className={error ? "kb-inline-error" : undefined} role={loading ? "status" : "alert"}>{loading ? "正在读取文件…" : error}</small>
        <button type="button" onClick={recoverRead}>{loading ? "取消读取" : "重试读取"}</button>
      </div>}
      {picture && <ConversationImage blob={picture.blob} name={picture.reference} label="当前工程图片" />}
      {artifact && <ConversationArtifact blob={artifact.blob} reference={artifact.reference} onReady={revealArtifact} reading={artifact.reading} />}
      {editing && canEditSource && result ? <EditorLoadBoundary key={editAttempt} fallback={<div className="kb-changes-toolbar">
        <small role="alert">工程编辑器暂不可用，原会话和文件查看仍可用。</small>
        <button type="button" onClick={() => { setEditFocus({ origin: document.activeElement }); setSourceEditor(() => lazy(loadSourceEditor)); setEditAttempt(value => value + 1); }}>重新加载工程编辑器</button>
      </div>}><Suspense fallback={<small role="status">加载工程编辑器…</small>}>
        <SourceEditor taskId={taskId} client={client} reference={result} focusRequest={editFocus}
          quote={onQuote ? selection => onQuote(selection, result) : undefined} onFileOperation={sourceFileChanged} />
      </Suspense></EditorLoadBoundary> : result && draft && <><small>当前磁盘内容 · 只读查看，历史行号仅供参考</small>
        <CodeEditorSurface draft={draft} readonly reveal={reveal} focusRequest={focusRequest} update={noop} save={noop}
          quote={onQuote ? selection => onQuote(selection, result) : undefined} onEscape={closePreview} />
      </>}
    </section>;
  return <OpenReference.Provider value={open}>
    {lastRead.current && isArtifactReference(lastRead.current.reference)
      ? <PdfReaderSurface host={readerHost} position={readerScroll.current}>{previewContent}</PdfReaderSurface> : previewContent}
    {children}
  </OpenReference.Provider>;
}
