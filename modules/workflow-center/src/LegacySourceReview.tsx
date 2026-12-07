import { useLayoutEffect, useRef, useState } from "react";
import type { BoardTask } from "./local-session-client";
import type { TaskConversationProps } from "./TaskConversation";
import { canOrganize, canReviewOpenCodeSource, isLegacyOpenCodeCard, scopedOpenCodeNativeId, TASK_LANES } from "./task-board-model";
import { useSessionComposer } from "./session-composer";

type Props = Pick<TaskConversationProps, "client" | "organize"> & {
  original: BoardTask;
  sourceDraft: ReturnType<typeof useSessionComposer>;
};

function targetsFor(original: BoardTask, tasks: BoardTask[]) {
  const legacy = isLegacyOpenCodeCard(original);
  const nativeId = legacy ? original.sessionId!.slice("opencode:".length) : scopedOpenCodeNativeId(original);
  return tasks.filter(task => task.id !== original.id && task.sessionId !== original.sessionId
    && !!nativeId && scopedOpenCodeNativeId(task) === nativeId && (legacy || task.session?.id === task.sessionId));
}

function deliveryPending(task: BoardTask) {
  return ["running", "unconfirmed"].includes(task.session?.lastReply?.status || "");
}

function laneLabel(task: BoardTask) {
  return TASK_LANES.find(lane => lane.id === task.lane)?.title || task.lane;
}

export function LegacySourceReview(props: Props) {
  const [expanded, setExpanded] = useState(false);
  return <section className="kb-source-review" aria-label="旧卡来源核对">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{isLegacyOpenCodeCard(props.original) ? "核对旧卡来源" : "核对搬家后的数据库"}</button>
    {expanded && <SourceChoices {...props} />}
  </section>;
}

function SourceChoices({ client, original, sourceDraft, organize }: Props) {
  const scope = client.draftScope();
  const [choices, setChoices] = useState<BoardTask[]>();
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const target = choices?.find(task => task.id === selected);
  const destination = useSessionComposer(client, target?.id, target?.sessionId);

  async function review(action?: "draft" | "lane") {
    if (!scope || client.draftScope() !== scope || controller.current) return;
    const request = new AbortController();
    controller.current = request;
    const current = () => !request.signal.aborted && client.draftScope() === scope;
    const text = sourceDraft.transferableText();
    setBusy(true); setNotice("");
    try {
      const board = await client.board(request.signal);
      if (!current()) return;
      const old = board.tasks.find(task => task.id === original.id);
      if (!old || old.revision !== original.revision || old.sessionId !== original.sessionId || !canReviewOpenCodeSource(old)) {
        setChoices([]); setSelected(""); setNotice("旧卡已变化，请刷新看板后重新核对。"); return;
      }
      const rows = targetsFor(old, board.tasks);
      setChoices(rows);
      if (!action) {
        if (!rows.some(task => task.id === selected)) setSelected("");
        return;
      }
      const fresh = rows.find(task => task.id === target?.id);
      if (!target || !fresh || fresh.sessionId !== target.sessionId || fresh.revision !== target.revision
        || fresh.disposition !== "active") {
        setSelected(""); setNotice("目标卡已变化，请重新选择。"); return;
      }
      if (action === "draft") {
        if (deliveryPending(old) || deliveryPending(fresh) || !text || sourceDraft.transferableText() !== text || !destination.copyIntoEmpty(text)) {
          setNotice("未复制。请核对两张卡的草稿、投递状态和本标签页存储。"); return;
        }
        setNotice("草稿副本已保存到所选卡。旧卡保留原文。");
      } else if (!deliveryPending(fresh) && old.manualLane && old.lane !== "running" && canOrganize(fresh) && !fresh.manualLane) {
        await organize([fresh], old.lane);
      }
    } catch {
      if (current()) setNotice("核对未完成，请刷新候选后重试。");
    } finally {
      if (current()) setBusy(false);
      if (controller.current === request) controller.current = null;
    }
  }

  useLayoutEffect(() => {
    void review();
    return () => { controller.current?.abort(); controller.current = null; };
  }, [client, scope, original.id, original.revision]);

  return <div className="kb-model-note">
    <p>旧卡 {original.title} · {laneLabel(original)} · {original.sessionId}</p>
    {!isLegacyOpenCodeCard(original) && <p>请确认当前连接的是搬家后的数据库。不同数据库也可能有相同的会话 ID。</p>}
    <label>目标来源 <select value={selected} disabled={busy} onChange={event => { setSelected(event.target.value); setNotice(""); }}>
      <option value="">选择同一会话所属的数据库</option>
      {choices?.map(task => <option key={task.id} value={task.id}>
        {task.title} · {task.project || "未分组"} · {task.session ? "已连接" : "离线"} · {task.sessionId}
      </option>)}
    </select></label>
    <button type="button" disabled={busy} onClick={() => void review()}>刷新候选</button>
    {choices?.length === 0 && <p>{isLegacyOpenCodeCard(original) ? "当前看板没有同一原生会话的来源卡。" : "当前连接中没有找到相同会话 ID。连接搬家后的数据库，再刷新候选。"}</p>}
    {target && <div>
      <p>数据库标识 <code>{target.sessionId}</code></p>
      <p>所选卡 {target.id} · {laneLabel(target)}{target.manualLane && "（手动）"} · {target.disposition === "active" ? "活动" : target.disposition === "archive" ? "已归档" : "回收站"}</p>
      <button type="button" disabled={busy || target.disposition !== "active" || deliveryPending(original) || deliveryPending(target) || !sourceDraft.transferableText()?.trim() || destination.transferableText() !== ""}
        onClick={() => void review("draft")}>复制草稿到所选卡</button>
      <button type="button" disabled={busy || target.disposition !== "active" || deliveryPending(target) || !original.manualLane || original.lane === "running" || target.manualLane || !canOrganize(target)}
        onClick={() => void review("lane")}>将所选卡进度设为「{laneLabel(original)}」</button>
      {destination.text && <p>所选卡已有草稿。</p>}
    </div>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}
