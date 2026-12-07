import { useEffect, useState } from "react";
import type { LocalMessage } from "./local-session-client";
import type { RunStreamState } from "./run-stream-model";

const STEP_LIMIT = 12;
const HISTORY_WINDOW = 60;
const REPLAY_INTERVAL = 650;
const EVICTED_STEP = "回看的步骤已移出最近步骤";
type TraceStep = { id: string; name: string; status: string };
const stepName = (step: TraceStep) => step.name.slice(0, 120) || "工具";

export function sourceTraceSteps(messages: readonly LocalMessage[]): TraceStep[] {
  const steps: TraceStep[] = [];
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - HISTORY_WINDOW) && steps.length < STEP_LIMIT; index--) {
    const message = messages[index];
    if (!message?.id || message.role !== "assistant" || !message.tools) continue;
    for (let part = message.tools.length - 1; part >= 0 && steps.length < STEP_LIMIT; part--) {
      const tool = message.tools[part];
      if (tool?.id) steps.push({ id: JSON.stringify([message.id, tool.id]), name: tool.name, status: tool.status });
    }
  }
  return steps.reverse();
}

export function runTraceSteps(order: RunStreamState["order"], tools: RunStreamState["tools"]): TraceStep[] {
  const steps: TraceStep[] = [];
  for (let index = order.length - 1; index >= 0 && steps.length < STEP_LIMIT; index--) {
    const item = order[index];
    const tool = item?.kind === "tool" ? tools[item.id] : undefined;
    if (item && tool) steps.push({ id: item.id, name: tool.name, status: tool.status });
  }
  return steps.reverse();
}

const statusLabels: Record<string, string> = {
  pending: "等待", queued: "等待", running: "运行中", inProgress: "运行中", in_progress: "运行中",
  completed: "已完成", success: "已完成", failed: "失败", error: "失败", cancelled: "已停止",
  declined: "未批准", ended: "已结束",
};

// Like Zoetrope's live edge and scrubber, but over Newma's existing tool projection.
// A cursor points at the recorded order. Statuses always come from the current snapshot.
export function ActivityTrace({ steps, live }: { steps: readonly TraceStep[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [playing, setPlaying] = useState(false);
  const last = steps.length - 1;
  const selected = selectedId ? steps.findIndex(step => step.id === selectedId) : -1;
  const evicted = selectedId !== undefined && selected < 0;
  const index = selectedId === undefined ? last : selected;
  const nextId = selected < 0 ? undefined : steps[selected + 1]?.id;

  useEffect(() => {
    if (!open || !playing || !nextId) return;
    const timer = window.setTimeout(() => {
      if (document.hidden) { setPlaying(false); return; }
      setSelectedId(nextId);
      if (index + 1 >= last) setPlaying(false);
    }, REPLAY_INTERVAL);
    return () => window.clearTimeout(timer);
  }, [index, last, nextId, open, playing]);

  useEffect(() => {
    if (evicted) setPlaying(false);
  }, [evicted]);

  if (!steps.length && !evicted) return null;
  const replaying = playing && !!nextId;
  const nameCounts = new Map<string, number>();
  for (const step of steps) {
    const name = stepName(step);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  return <details className="kb-activity-trace" onToggle={event => {
    setOpen(event.currentTarget.open);
    if (!event.currentTarget.open) { setPlaying(false); setSelectedId(undefined); }
  }}>
    <summary><span>执行轨迹</span><small>最近 {steps.length} 步</small></summary>
    {open && <section aria-label="工具执行轨迹">
      <ol>
        {steps.map((step, stepIndex) => {
          const status = Object.hasOwn(statusLabels, step.status) ? statusLabels[step.status] : "状态未知";
          const name = stepName(step);
          return <li key={step.id} aria-current={index === stepIndex ? "step" : undefined}
            data-trace-running={live && status === "运行中" ? true : undefined}>
            <span className="kb-trace-node" aria-hidden="true" />
            <span className="kb-trace-name">{(nameCounts.get(name) ?? 0) > 1 ? `${stepIndex + 1}. ${name}` : name}</span>
            <small>{status}</small>
          </li>;
        })}
      </ol>
      <div className="kb-trace-controls" data-kb-reading-action>
        <button type="button" disabled={last < 1} onClick={() => {
          if (replaying) { setPlaying(false); return; }
          setSelectedId(steps[selected < 0 || selected === last ? 0 : selected]?.id);
          setPlaying(true);
        }}>{replaying ? "暂停回放" : "播放轨迹"}</button>
        <input type="range" aria-label="查看工具步骤" aria-valuetext={evicted ? EVICTED_STEP : `第 ${index + 1} 步，共 ${steps.length} 步`}
          min={evicted ? -1 : 0} max={Math.max(0, last)} value={index} disabled={evicted ? last < 0 : last < 1} onChange={event => {
            setPlaying(false);
            const step = steps[Number(event.currentTarget.value)];
            if (step) setSelectedId(step.id);
          }} />
        <button type="button" disabled={selectedId === undefined} onClick={() => {
          setPlaying(false); setSelectedId(undefined);
        }}>跟随最新</button>
      </div>
      {evicted ? <small className="kb-muted" role="status">{EVICTED_STEP}。请选择另一条或跟随最新。</small>
        : <small className="kb-muted">第 {index + 1} / {steps.length} 步 · {selected >= 0 ? "按记录顺序回放 · 状态取自最新快照" : live ? "实时跟随" : "最近观测"}</small>}
    </section>}
  </details>;
}
