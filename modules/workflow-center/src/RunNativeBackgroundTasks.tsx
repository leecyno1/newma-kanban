import { memo, useEffect, useRef, useState, type MouseEvent } from "react";
import type { NativeBackgroundSnapshot } from "./native-background-tasks";
import { useConversationExpansion } from "./conversation-reading";
import { NativeBackgroundRefreshControl, useNativeBackgroundRefresh } from "./NativeBackgroundRefresh";
import type { createLocalSessionClient } from "./local-session-client";
import { scrollConversationTarget } from "./conversation-scroll";

export const RunNativeBackgroundTasks = memo(function RunNativeBackgroundTasks({ snapshot, ended, paused, client, taskId, runId, refreshEnabled = false, interactive = true, beforeNavigate }: {
  snapshot?: NativeBackgroundSnapshot; ended: boolean; paused: boolean; client: object; taskId: string; runId: string; refreshEnabled?: boolean; interactive?: boolean;
  beforeNavigate?: () => void;
}) {
  const [open, setOpen] = useConversationExpansion(client, taskId, JSON.stringify([runId, "native-background"]), false);
  const [feedback, setFeedback] = useState<{ snapshot: NativeBackgroundSnapshot; text: string }>();
  const frame = useRef<number | undefined>(undefined);
  const cancelNavigation = () => { if (frame.current !== undefined) cancelAnimationFrame(frame.current); frame.current = undefined; };
  useEffect(() => cancelNavigation, [client, taskId, runId]);
  const refresh = useNativeBackgroundRefresh({ client: client as ReturnType<typeof createLocalSessionClient>, taskId, runId,
    available: refreshEnabled && !ended && interactive, automatic: !paused });
  if (!snapshot && !refreshEnabled) return null;
  function locate(event: MouseEvent<HTMLButtonElement>, row: NativeBackgroundSnapshot["tasks"][number]) {
    const root = event.currentTarget.closest(".kb-run-stream");
    const target = Array.from(root?.querySelectorAll<HTMLDetailsElement>("[data-native-subtask-id]") || [])
      .find(node => node.dataset.nativeSubtaskId === row.taskId && (node.dataset.nativeSubtaskRun || undefined) === row.runId);
    if (!target) {
      setFeedback({ snapshot: snapshot!, text: "尚无此任务对应轮次的执行记录；清单可见不代表已经接管，请到原端核验。" });
      return;
    }
    setFeedback(undefined);
    cancelNavigation();
    beforeNavigate?.();
    const focusBefore = target.ownerDocument.activeElement;
    // A tool may be nested inside a folded timeline. Open it in place and
    // scroll only its owned conversation, never the board or parent newma.
    for (let node: HTMLElement | null = target; node; node = node.parentElement)
      if (node instanceof HTMLDetailsElement) node.open = true;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (!target.isConnected || !root?.contains(target)
        || target.ownerDocument.activeElement !== focusBefore && target.ownerDocument.activeElement !== target.ownerDocument.body) return;
      scrollConversationTarget(target, "center");
      target.querySelector("summary")?.focus({ preventScroll: true });
    });
  }
  return <details data-kb-background-trigger className="kb-run-plan kb-native-background" aria-label="原生后台任务清单" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><strong>后台任务</strong><span>{snapshot ? snapshot.tasks.length + " 项" : "未读取"}</span>
      <small>{ended ? snapshot ? "本轮已结束 · 上次快照" : "本轮已结束 · 无快照" : paused ? "连接暂停 · 待核验"
        : refresh.busy ? "正在核对原端…" : refresh.unconfirmed ? "原端待核验" : "原生清单"}</small></summary>
    {open && <>
      {refreshEnabled && !ended && <NativeBackgroundRefreshControl state={refresh} />}
      {!snapshot && <p>{ended ? "本轮没有留存后台快照，无法核对已结束的原生进程。" : "尚未收到完整后台快照，可主动核对当前原生进程。"}</p>}
      {snapshot && !snapshot.tasks.length && <p>本次快照没有后台任务；移出清单不代表执行成功。</p>}
      <ol>{snapshot?.tasks.map(row => <li key={row.taskId}>
        <span>{row.taskType === "local_agent" ? "子 Agent" : row.taskType === "local_bash" ? "后台命令" : "原生任务"}</span>
        <div><p>{row.name}</p><small>{row.taskId}{row.ambient ? " · 自动后台任务" : ""}</small>
          <button type="button" onClick={event => locate(event, row)} aria-label={"定位执行记录：" + row.name}>定位记录</button></div>
      </li>)}</ol>
      {feedback && feedback.snapshot === snapshot && <p role="status">{feedback.text}</p>}
      <small>Claude Code 最近报告的后台清单，不是整机任务列表。未关联的任务不会自动获得停止或续聊权限；断线或本轮结束后须重新核验。</small>
    </>}
  </details>;
});
