import { memo, useId, useRef, type MutableRefObject, type PointerEvent } from "react";
import type { BoardTask, TaskAction, createLocalSessionClient } from "./local-session-client";
import type { BoardCard } from "./dsh-board-sessions";
import { BOARD_SOURCE_NAMES, TASK_LANES, taskDirectory, taskTime, taskSummary, taskDescription, taskAttention, taskPrimaryAction } from "./task-board-model";
import { taskConversationUrl } from "./task-conversation-route";
import { useConversationPreload } from "./conversation-preload";
import { cardOutputSource, TaskCardStream, type CardStreamSlots } from "./TaskCardStream";
import { taskPriorityReview } from "./task-priority";

const dateFormat = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" });
function dateLabel(task: BoardCard) {
  const value = Date.parse(taskTime(task));
  return Number.isFinite(value) ? dateFormat.format(value) : "时间未知";
}

/** Keep unchanged cards out of composer, drag-target and heartbeat renders. */
export const TaskCard = memo(function TaskCard({ task: t, identityLabel, client, selected, dragging, active, menu, batch, writing, stale,
  suppressClick, pointerDown, choose, open, openDsh, primary, details, showMenu, organize, resultUpdated = false, markResultRead, streamSlots, priorityDate, assessPriority }: {
  task: BoardCard; identityLabel?: string; client: ReturnType<typeof createLocalSessionClient>; selected: boolean; dragging: boolean; active: boolean; menu: boolean; batch: boolean; writing: boolean; stale: boolean;
  suppressClick: MutableRefObject<number>;
  pointerDown: (event: PointerEvent, task: BoardTask) => void;
  choose: (id: string, shift?: boolean) => void; open: (id: string, pointer?: boolean) => void;
  openDsh: (nativeId: string) => void;
  primary: (task: BoardTask, pointer?: boolean) => void; details: (id: string, pointer: boolean) => void;
  showMenu: (id?: string) => void; organize: (tasks: BoardTask[], action: TaskAction) => Promise<void>;
  resultUpdated?: boolean; markResultRead?: (id: string) => void; streamSlots?: CardStreamSlots;
  priorityDate?: string; assessPriority?: (task: BoardTask) => void;
}) {
  const identityId = useId();
  const card = useRef<HTMLElement>(null);
  const native = t.source === "dsh";
  const review = priorityDate && !native ? taskPriorityReview(t, priorityDate) : "";
  const stream = !native && streamSlots ? cardOutputSource(t, client) : undefined;
  const sourceLabel = BOARD_SOURCE_NAMES[t.tool] || t.tool;
  const attention = taskAttention(t);
  const summary = taskSummary(t, attention);
  const description = taskDescription(t);
  const { action, label: actionLabel } = taskPrimaryAction(t, attention);
  const preload = useConversationPreload(native ? undefined : t, client);
  function openCard(pointer = false) {
    if (t.source === "dsh") { openDsh(t.nativeId); return; }
    preload.prepareNow();
    open(t.id, pointer);
  }
  return <article ref={card} tabIndex={0} data-kb-task-id={t.id} data-kb-tool={t.tool}
    data-kb-state-unverified={!native && t.session?.status === "unknown" && !!t.session.lastActivityAt || undefined}
    data-kb-attention={t.running || !!attention} data-kb-lane={t.lane} data-kb-result={attention === "result" || undefined}
    aria-label={t.title} aria-describedby={identityLabel ? identityId : undefined} aria-current={active ? "true" : undefined}
    onPointerEnter={event => { if (event.pointerType !== "touch") preload.prepare(); }} onPointerLeave={preload.cancel}
    onFocus={preload.prepare} onBlur={preload.cancel}
    aria-keyshortcuts={"ArrowUp ArrowDown ArrowLeft ArrowRight Enter" + (native ? "" : " Space")}
    className={"kb-card" + (selected ? " selected" : "") + (dragging ? " dragging" : "")}
    onPointerDown={native ? undefined : event => pointerDown(event, t)} onClick={event => {
      if (performance.now() < suppressClick.current || (event.target as HTMLElement).closest("button,input,a")) return;
      if (!native && (batch || event.shiftKey)) choose(t.id, event.shiftKey);
      else if (!event.shiftKey && (!native || !batch)) openCard(event.detail > 0);
    }} onKeyDown={event => {
      if (event.target !== event.currentTarget) return;
      if (event.key === "Enter" && (!native || !event.repeat)) openCard();
      if (event.key === " ") { event.preventDefault(); if (!native) choose(t.id, event.shiftKey); }
    }} onContextMenu={native ? undefined : event => { event.preventDefault(); showMenu(t.id); }}>
    <h3 title={t.title}>{t.title}</h3>
    {identityLabel && <small id={identityId} className="kb-identity" title={t.id}>{identityLabel}</small>}
    {description && <p className="kb-card-description" title={description}>{description}</p>}
    <div className="kb-card-meta"><span className="kb-source-chip"><b className="kb-tool-icon">{sourceLabel[0]}</b>{sourceLabel}</span><small title={[taskDirectory(t) || t.project, priorityDate && taskTime(t)].filter(Boolean).join(" · ")}>{t.project || "未分组"}</small><time title={taskTime(t)}>{dateLabel(t)}</time>{stale && <em>久未动</em>}
      {!native && <><input type="checkbox" aria-label={"选择任务：" + t.title} checked={selected} onChange={() => choose(t.id)} />
      <button className="kb-grip" aria-label="拖动任务">⠿</button>
      <button className="kb-more" aria-label={"更多操作：" + t.title} onClick={() => showMenu(menu ? undefined : t.id)}>⋯</button></>}
    </div>
    <p className="kb-card-summary" title={summary}>{resultUpdated && <button type="button" className="kb-result-notice" aria-label={"标记结果已阅：" + t.title}
      title="本页观察后有结果返回；点击只清除此提醒，不完成任务、不归档" onClick={event => {
        event.currentTarget.closest<HTMLElement>(".kb-card")?.focus({ preventScroll: true });
        markResultRead?.(t.id);
      }}>结果更新 <span aria-hidden="true">×</span></button>}{summary.replace(/\s+/g, " ").trim() !== description && <span>{summary}</span>}</p>
    {t.source !== "dsh" && stream && streamSlots && <TaskCardStream key={JSON.stringify(stream)} card={card}
      client={client} source={stream} slots={streamSlots} taskId={t.id} sessionId={t.sessionId} />}
    <div className="kb-card-bottom">
      {priorityDate && <span className="kb-priority-card-status">
        {TASK_LANES.find(lane => lane.id === t.lane)?.title}
        {t.source === "dsh" ? " · 评估暂不可用" : t.priority?.complexity === "complex" ? " · 复杂" : t.priority?.complexity === "simple" ? " · 简单" : ""}
        {review && !native && <button type="button" className="kb-priority-review" title={review}
          disabled={writing || !assessPriority} onClick={() => assessPriority?.(t)}>待复核</button>}
      </span>}
      <button className="kb-card-action" disabled={!native && writing} onClick={event => {
        if (t.source === "dsh") { openDsh(t.nativeId); return; }
        if (action === "open") preload.prepareNow();
        primary(t, event.detail > 0);
      }}>{actionLabel}</button>
      {t.source !== "dsh" && attention === "result" && action === "done" &&
        <button className="kb-card-action" disabled={writing} onClick={() => void organize([t], "incomplete")}>退回未完成</button>}
    </div>
    {!native && menu && <div className="kb-card-menu"><button onClick={event => details(t.id, event.detail > 0)}>打开详情</button>
      {assessPriority && <button disabled={writing} onClick={() => assessPriority(t)}>{t.priority ? "修改优先级" : "评估优先级"}</button>}
      {window.parent === window && <a href={taskConversationUrl(t.id, window.location.href)} target="_blank" rel="noopener noreferrer">独立对话视图 ↗</a>}
      {t.disposition === "active" ? <button disabled={writing || t.running} onClick={() => void organize([t], "archive")}>归档</button>
        : <button disabled={writing} onClick={() => void organize([t], "restore")}>恢复</button>}
      {t.disposition !== "trash" && <button disabled={writing || t.running} onClick={() => void organize([t], "trash")}>移入回收站</button>}
      <button onClick={() => showMenu(undefined)}>关闭菜单</button>
    </div>}
  </article>;
});
