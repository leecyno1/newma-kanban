import { useEffect, useState } from "react";
import type { TaskExecutionProps } from "./TaskExecution";
import { loadTaskExecution, preparedTaskExecution } from "./task-execution-loader";

/** Loading task tools never suspends the surrounding conversation or its composer dock. */
export function TaskExecutionSurface(props: TaskExecutionProps) {
  const [Renderer, setRenderer] = useState(() => preparedTaskExecution());
  const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (Renderer || failed || props.visible === false) return;
    let active = true;
    void loadTaskExecution().then(value => { if (active) setRenderer(() => value); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [Renderer, failed, attempt, props.visible]);
  if (Renderer) return <Renderer {...props} />;
  return <div className="kb-history-note">
    {failed ? <><span role="alert">任务工具暂未载入，请重试。</span>
      <button type="button" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>重新加载任务工具</button></>
      : <span role="status">正在准备任务工具…</span>}
  </div>;
}
