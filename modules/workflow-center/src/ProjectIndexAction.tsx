import { useLayoutEffect, useRef, useState } from "react";
import { LocalSessionError, type ProjectChangeDiff, type createLocalSessionClient } from "./local-session-client";
import { isPlainKey, useImeKeyboardGuard } from "./conversation-keyboard";
import { useConversationLayerDismiss } from "./conversation-layer-dismiss";

export function ProjectIndexAction({ client, taskId, targetId, patch, writable, readVersion, refresh, source = false, interactionChanged }: {
  client: ReturnType<typeof createLocalSessionClient>; taskId: string; targetId: string;
  patch?: ProjectChangeDiff; writable: boolean; readVersion: number; refresh: () => void; source?: boolean;
  interactionChanged?: (active: boolean) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ message: string; error: boolean; version: number }>();
  const inflight = useRef(false), generation = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null), confirmation = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const nextFocus = useRef<"confirm" | "trigger" | undefined>(undefined);
  const ime = useImeKeyboardGuard(JSON.stringify([taskId, targetId, source]));
  function cancelConfirmation() { nextFocus.current = "trigger"; setConfirm(false); }
  useConversationLayerDismiss(root, confirm || pending, () => {
    if (!ime.isComposing() && !pending) cancelConfirmation();
    return true;
  });
  useLayoutEffect(() => {
    const target = nextFocus.current; nextFocus.current = undefined;
    if (target) (target === "confirm" ? confirmation : trigger).current?.focus({ preventScroll: true });
  }, [confirm]);
  const latestRead = useRef(readVersion); latestRead.current = readVersion;
  useLayoutEffect(() => {
    generation.current++; inflight.current = false; setPending(false); setConfirm(false); setResult(undefined);
    return () => { generation.current++; };
  }, [client, taskId, targetId, source]);
  // Revoke an old confirmation in the same commit as its changed preview,
  // before the user can open a new confirmation against the visible patch.
  useLayoutEffect(() => { setConfirm(false); }, [patch?.path, patch?.stage, patch?.diff, patch?.indexAction, patch?.binary, patch?.truncated, patch?.conflict, writable]);
  useLayoutEffect(() => {
    interactionChanged?.(confirm || pending);
    return () => interactionChanged?.(false);
  }, [confirm, pending, interactionChanged]);
  const action = patch?.indexAction;
  const label = action === "unstage" ? "取消暂存此文件" : "暂存此文件差异";
  const ready = writable && patch && patch.targetId === targetId && !!patch.diff && !patch.truncated && !patch.binary && !patch.conflict
    && action === (patch.stage === "staged" ? "unstage" : "stage");
  const needsRead = !!result && result.version === readVersion;
  async function apply() {
    if (!ready || !confirm || !action || inflight.current || needsRead) return;
    const owner = generation.current;
    inflight.current = true; setPending(true); setConfirm(false); setResult(undefined);
    try {
      const receipt = await (source ? client.changeSourceProjectIndex(taskId, targetId, patch.path, action, patch.diff)
        : client.changeProjectIndex(taskId, targetId, patch.path, action, patch.diff));
      if (owner !== generation.current) return;
      if (receipt?.targetId !== targetId || receipt.path !== patch.path || receipt.action !== action || receipt.status !== "applied") {
        throw new Error("回执不匹配");
      }
      setResult({ message: `${patch.path} · ${action === "stage" ? "已暂存所确认差异" : "已取消暂存"}；工作文件保留，未提交。`, error: false, version: latestRead.current });
      refresh();
    } catch (error) {
      if (owner !== generation.current) return;
      const rejected = error instanceof LocalSessionError && [401, 403, 409, 422].includes(error.status);
      setResult({ message: rejected ? `${error.message}；请刷新差异后重新确认。`
        : "暂存区操作结果待核验，请刷新 Git 状态；不会自动重发。", error: true, version: latestRead.current });
    } finally {
      if (owner === generation.current) { inflight.current = false; setPending(false); }
    }
  }
  if (!ready && !pending && !result && !patch?.indexNote) return null;
  return <div ref={root} {...ime.bind} className="kb-index-action" onKeyDown={event => {
    if ((!confirm && !pending) || event.defaultPrevented || ime.isComposingKey(event) || event.key !== "Escape" || !isPlainKey(event)) return;
    event.preventDefault(); event.stopPropagation();
    if (!event.repeat && !pending) cancelConfirmation();
  }}>
    {pending ? <small role="status">正在更新暂存区…关闭面板不会取消已发送操作。</small> : ready && <div className="kb-changes-toolbar">
      {confirm ? <>
        <small>仅{action === "stage" ? "暂存当前差异" : "移出暂存区"}；保留工作文件，不提交。也可能包含你或其他工具的改动。</small>
        <button ref={confirmation} type="button" disabled={needsRead} onClick={() => void apply()}>确认{action === "stage" ? "暂存" : "取消暂存"}</button>
        <button type="button" onClick={cancelConfirmation}>返回</button>
      </> : <button ref={trigger} type="button" disabled={needsRead} onClick={() => { nextFocus.current = "confirm"; setConfirm(true); }}>{label}</button>}
    </div>}
    {patch?.indexNote && <small>{patch.indexNote}</small>}
    {result && <div className="kb-changes-toolbar"><small role={result.error ? "alert" : "status"} className={result.error ? "kb-inline-error" : undefined}>{result.message}</small>
      {result.error && <button type="button" onClick={refresh}>刷新 Git 状态</button>}</div>}
  </div>;
}
