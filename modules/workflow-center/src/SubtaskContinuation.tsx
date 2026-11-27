import { createContext, memo, useContext } from "react";

type Continuation = { targetId: string; threadId: string; prepare: (text: string) => boolean };
// The provider follows the selected composer, not the historical task status.
export const SubtaskContinuation = createContext<Continuation | undefined>(undefined);

export const ContinueSubtask = memo(function ContinueSubtask({ targetId, threadId, subtaskId, name }: {
  targetId: string; threadId?: string; subtaskId: string; name: string;
}) {
  const continuation = useContext(SubtaskContinuation);
  if (!continuation || !threadId || continuation.threadId !== threadId || continuation.targetId !== targetId) return null;
  return <button type="button" className="kb-subtask-continue" aria-label={`继续此子任务：${name}`}
    title="加入补充要求后由你发送；历史状态可能变化，恢复时重新核验并单次确认"
    onClick={event => {
      event.preventDefault(); event.stopPropagation();
      continuation.prepare([
        "请核验并继续本卡原会话中的 Claude 子任务；如当前状态不允许恢复，请说明原因，不要另建替代任务。",
        `子任务 ID：${subtaskId}`,
        `子任务：${name}`,
        "使用 SendMessage 向该子任务发送以下补充要求，等待我确认恢复。",
        "补充要求：",
      ].join("\n"));
    }}>继续此子任务</button>;
});
