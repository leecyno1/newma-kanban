import { useEffect, useState, type RefObject } from "react";
import type { HistoryLocation } from "./task-conversation-route";
import type { EnsureHistoryRun } from "./task-run-history";
import { useTaskHistoryLocation } from "./use-task-history-location";

export function TaskHistoryJump({ target, taskId, messagesRef, ensureRun, navigate, suppress = false }: {
  target: HistoryLocation; taskId: string; messagesRef: RefObject<HTMLDivElement | null>;
  ensureRun: EnsureHistoryRun; navigate: () => void;
  suppress?: boolean;
}) {
  const [hidden, setHidden] = useState(false);
  useEffect(() => { if (suppress) setHidden(true); }, [suppress]);
  const { location, retry } = useTaskHistoryLocation({ hit: hidden || suppress ? undefined : target, needle: "", taskId, messagesRef, ensureRun, navigate });
  return hidden || suppress ? null : <div className="kb-board-history-tools kb-history-search-note" aria-label="搜索结果定位">
    <span role="status">{location || "搜索结果"}</span>
    <button type="button" onClick={retry}>重新定位</button>
    <button type="button" onClick={() => setHidden(true)}>关闭定位</button>
  </div>;
}
