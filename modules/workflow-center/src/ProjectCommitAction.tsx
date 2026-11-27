import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { CodeDiff } from "./CodeDiff";
import { composerStorage } from "./composer-storage";
import { LocalSessionError, type ProjectCommitPreview, type createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

type Pending = Pick<ProjectCommitPreview, "head" | "tree" | "branch">;
type Draft = { message: string; pending?: Pending };

export function ProjectCommitAction({ client, taskId, targetId, writable, refresh, source = false, interactionChanged, active = true }: {
  client: ReturnType<typeof createLocalSessionClient>; taskId: string; targetId: string; writable: boolean; refresh: () => void; source?: boolean;
  interactionChanged?: (active: boolean) => void;
  active?: boolean;
}) {
  const scope = client.draftScope?.();
  const storage = useMemo(() => composerStorage(client, "project-commit", JSON.stringify(source ? [taskId, targetId, "source"] : [taskId, targetId])), [client, taskId, targetId, source, scope]);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<Pending>();
  const [recoveryBlocked, setRecoveryBlocked] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(0);
  const [preview, setPreview] = useState<ProjectCommitPreview>();
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const generation = useRef(0), inflight = useRef(false);
  const section = useRef<HTMLElement>(null), trigger = useRef<HTMLButtonElement>(null), editor = useRef<HTMLTextAreaElement>(null);
  const openingFrom = useRef<Element | null | undefined>(undefined), ime = useImeKeyboardGuard(JSON.stringify([taskId, targetId, source]));
  function closeEditor() {
    if (section.current?.contains(document.activeElement)) trigger.current?.focus({ preventScroll: true });
    setOpen(false); setConfirm(false);
  }
  function cancelConfirmation() { setConfirm(false); if (!editor.current?.disabled) editor.current?.focus({ preventScroll: true }); }
  useConversationLayerDismiss(section, active && open, () => {
    if (!ime.isComposing() && !sending) { if (confirm) cancelConfirmation(); else closeEditor(); }
    return true;
  });
  useLayoutEffect(() => {
    const origin = openingFrom.current; openingFrom.current = undefined;
    if (open && active && origin !== undefined && document.activeElement === origin && !editor.current?.disabled) editor.current?.focus({ preventScroll: true });
  }, [open, active]);
  useLayoutEffect(() => {
    generation.current++; inflight.current = false;
    const recovered = storage.read<Draft>();
    const saved = recovered.value?.pending;
    const valid = saved && typeof saved.branch === "string" && typeof saved.tree === "string" && (saved.head === null || typeof saved.head === "string");
    setMessage(typeof recovered.value?.message === "string" ? recovered.value.message.slice(0, 8000) : "");
    setPending(valid ? saved : undefined);
    setRecoveryBlocked(!!recovered.error || !!saved && !valid);
    setStorageError(recovered.error || saved && !valid ? "上次提交状态无法恢复，请先核验Git历史。" : "");
    setPreview(undefined); setOpen(false); setSending(false); setConfirm(false); setNotice(undefined);
    return () => { generation.current++; };
  }, [storage]);
  useLayoutEffect(() => { setConfirm(false); }, [writable, active]);
  useLayoutEffect(() => {
    interactionChanged?.(open || sending);
    return () => interactionChanged?.(false);
  }, [open, sending, interactionChanged]);
  useEffect(() => {
    if (!open || !active) { setLoading(false); return; }
    const controller = new AbortController();
    setLoading(true); setPreview(undefined); setConfirm(false);
    const deadline = setTimeout(() => {
      controller.abort(); setLoading(false);
      setNotice({ text: "暂存预览读取超时；草稿已保留，请重新预览暂存。", error: true });
    }, 15000);
    void (source ? client.sourceProjectCommitPreview(taskId, targetId, controller.signal)
      : client.projectCommitPreview(taskId, targetId, controller.signal)).then(value => {
      if (controller.signal.aborted) return;
      if (value.targetId !== targetId) throw Error("暂存预览与当前工程不符，请重新读取。");
      setPreview(value); setLoading(false);
    }).catch(error => {
      if (!controller.signal.aborted) {
        setLoading(false); setNotice({ text: error instanceof Error ? error.message : "暂存内容暂不可读", error: true });
      }
    }).finally(() => clearTimeout(deadline));
    return () => { clearTimeout(deadline); controller.abort(); };
  }, [open, version, client, taskId, targetId, storage, source, active]);
  const ready = active && writable && !loading && !sending && !pending && !recoveryBlocked && !storageError && !!preview?.files.length && !!message.trim();
  async function commit() {
    if (!ready || !confirm || !preview || inflight.current) return;
    if (!storage.enabled) { setStorageError("请重新连接本机服务后提交，当前无法保留待核验状态。"); return; }
    const snapshot = { head: preview.head, tree: preview.tree, branch: preview.branch };
    const saved = storage.save({ message, pending: snapshot });
    if (saved) { setStorageError(saved); return; }
    const owner = generation.current;
    inflight.current = true; setSending(true); setPending(snapshot); setConfirm(false); setNotice(undefined);
    try {
      const receipt = await (source ? client.commitSourceProject(taskId, targetId, snapshot, message)
        : client.commitProject(taskId, targetId, snapshot, message));
      if (receipt?.targetId !== targetId || receipt.status !== "committed" || receipt.branch !== snapshot.branch
          || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(receipt.commitId)) throw Error("提交回执不匹配");
      const saveError = storage.save(undefined);
      if (owner !== generation.current) return;
      setStorageError(saveError); setPending(saveError ? snapshot : undefined); setMessage(""); setPreview(undefined);
      setNotice({ text: `已提交 ${receipt.commitId.slice(0, 8)} · 未推送，未暂存文件保留。`, error: false });
      refresh(); setVersion(value => value + 1);
    } catch (error) {
      const rejected = error instanceof LocalSessionError && [401, 403, 409, 422].includes(error.status);
      const saveError = rejected ? storage.save({ message }) : "";
      if (owner !== generation.current) return;
      setStorageError(saveError); setPreview(undefined);
      if (rejected && !saveError) setPending(undefined);
      setNotice({ text: rejected ? `${error.message}；请重新预览后确认。` : "提交结果待核验。请查看最新Git历史，不会自动重发。", error: true });
    } finally {
      if (owner === generation.current) { inflight.current = false; setSending(false); }
    }
  }
  return <section ref={section} {...ime.bind} className="kb-project-commit" aria-label="提交暂存内容" onKeyDown={event => {
    if (!active || !open || event.defaultPrevented || ime.isComposingKey(event)) return;
    if (event.key === "Escape" && isPlainKey(event)) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat && !sending) { if (confirm) cancelConfirmation(); else closeEditor(); }
    } else if (event.key === "Enter" && (event.metaKey !== event.ctrlKey) && !event.altKey && !event.shiftKey) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat && ready) { if (confirm) void commit(); else setConfirm(true); }
    }
  }}>
    <div className="kb-changes-toolbar">
      <button ref={trigger} type="button" aria-expanded={open} disabled={sending} onClick={() => {
        if (open) closeEditor(); else { openingFrom.current = document.activeElement; setOpen(true); }
      }}>{open ? "收起提交" : pending || recoveryBlocked ? "提交待核验" : "提交暂存内容"}</button>
      {sending && <small role="status">正在提交…关闭面板不会取消。</small>}
      {!writable && <small>当前任务或工程不可提交。</small>}
    </div>
    {notice && <small role={notice.error ? "alert" : "status"} className={notice.error ? "kb-inline-error" : undefined}>{notice.text}</small>}
    {open && <div className="kb-project-commit-body">
      <small className="kb-changes-note">只提交完整预览的暂存区；可能含其他工具的改动。不运行工程 hooks、不签名、不推送，不改未暂存内容。</small>
      {(pending || recoveryBlocked) && <div className="kb-editor-conflict"><small>上次提交需要核验{pending ? `：${pending.branch.replace(/^refs\/heads\//, "")} · 原HEAD ${pending.head?.slice(0, 8) || "首次提交"}` : ""}。请先刷新提交历史，确认结果后再解除拦截。</small>
        <button type="button" disabled={sending} onClick={() => {
          const error = storage.save({ message }); setStorageError(error);
          if (!error) { setPending(undefined); setRecoveryBlocked(false); setPreview(undefined); setNotice(undefined); setVersion(value => value + 1); }
        }}>已核验历史，解除拦截</button></div>}
      <div className="kb-changes-toolbar"><strong>{preview ? preview.branch.replace(/^refs\/heads\//, "") : "待提交快照"}</strong>
        {preview?.head && <code title={preview.head}>{preview.head.slice(0, 8)}</code>}
        <button type="button" disabled={loading || sending} onClick={() => { setNotice(undefined); setVersion(value => value + 1); }}>重新预览暂存</button>
      </div>
      {loading && <small role="status">读取完整暂存内容…</small>}
      {preview && !preview.files.length && <small>没有待提交的暂存内容。先查看文件差异并暂存。</small>}
      {!!preview?.files.length && <>
        <small>{preview.files.length} 个暂存文件 · {preview.head ? "基于当前HEAD" : "首次提交"}</small>
        <div className="kb-change-list" aria-label="本次提交文件">{preview.files.map(file => <div key={file.path}><code>{file.status}</code><span className="kb-change-path">{file.path}</span></div>)}</div>
        <CodeDiff key={preview.tree} diff={preview.diff} />
      </>}
      <textarea ref={editor} aria-label="Git提交说明" aria-keyshortcuts="Meta+Enter Control+Enter" title="⌘/Ctrl+Enter 先核对，再确认 · Esc 逐级返回" placeholder="简要说明本次提交" rows={2} maxLength={8000} value={message} disabled={sending || !!pending || recoveryBlocked}
        onChange={event => { const value = event.target.value; setMessage(value); setConfirm(false); setStorageError(storage.save({ message: value })); }} />
      {storageError && <small role="alert" className="kb-inline-error">{storageError}</small>}
      <div className="kb-changes-toolbar">{confirm ? <>
        <small>确认向 {preview?.branch.replace(/^refs\/heads\//, "")} 提交上述全部暂存内容？</small>
        <button type="button" disabled={!ready} onClick={() => void commit()}>确认提交</button>
        <button type="button" disabled={sending} onClick={cancelConfirmation}>返回检查</button>
      </> : <button type="button" disabled={!ready} onClick={() => setConfirm(true)}>核对并提交</button>}</div>
    </div>}
  </section>;
}
