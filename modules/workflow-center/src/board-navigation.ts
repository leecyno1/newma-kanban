import { useLayoutEffect, useRef, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react";
import type { BoardCard } from "./dsh-board-sessions";
import { TASK_CARD_BATCH, TASK_LANES } from "./task-board-model";
import { scrollWithin } from "./conversation-scroll";

function focusCard(card: HTMLElement) {
  card.focus({ preventScroll: true });
  scrollWithin(card.closest<HTMLElement>(".kb-cards"), card);
}

/** Navigate the matrix without changing selection or starting a conversation. */
export function useBoardNavigation(root: RefObject<HTMLElement | null>, rows: BoardCard[], limits: Record<string, number>,
  setLimits: Dispatch<SetStateAction<Record<string, number>>>, sections?: { id: string; columns: { key: string; tasks: BoardCard[] }[] }[]) {
  const pending = useRef<{ origin: HTMLElement; id: string } | undefined>(undefined);
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request) return;
    pending.current = undefined;
    // A click/tab before the new batch commits still owns focus.
    if (document.activeElement !== request.origin) return;
    const next = [...(root.current?.querySelectorAll<HTMLElement>(".kb-card[data-kb-task-id]") || [])]
      .find(card => card.dataset.kbTaskId === request.id);
    if (next) focusCard(next);
  });
  return (event: KeyboardEvent<HTMLDivElement>) => {
    const origin = event.target;
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229
      || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey
      || !["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)
      || !(origin instanceof HTMLElement) || !origin.matches(".kb-card[data-kb-task-id]")) return;
    const section = sections?.find(section => section.columns.some(column => column.tasks.some(task => task.id === origin.dataset.kbTaskId)));
    const groups = section ? section.columns.map(column => ({ lane: column.key, tasks: column.tasks }))
      : TASK_LANES.map(lane => ({ lane: lane.id, tasks: rows.filter(task => task.lane === lane.id) }));
    let column = groups.findIndex(group => group.tasks.some(task => task.id === origin.dataset.kbTaskId));
    const current = groups[column];
    if (!current) return;
    const row = current.tasks.findIndex(task => task.id === origin.dataset.kbTaskId);
    let index = row;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      index += event.key === "ArrowDown" ? 1 : -1;
    } else {
      const direction = event.key === "ArrowRight" ? 1 : -1;
      do { column += direction; } while (groups[column]?.tasks.length === 0);
      index = Math.min(row, (groups[column]?.tasks.length || 0) - 1);
    }
    event.preventDefault(); event.stopPropagation();
    const group = groups[column], next = group?.tasks[index];
    if (!next || !group) return;
    const rendered = [...event.currentTarget.querySelectorAll<HTMLElement>(".kb-card[data-kb-task-id]")]
      .find(card => card.dataset.kbTaskId === next.id);
    if (rendered) { focusCard(rendered); return; }
    const lane = group.lane;
    const limit = limits[lane] ?? TASK_CARD_BATCH;
    pending.current = { origin, id: next.id };
    setLimits(old => ({ ...old, [lane]: Math.min(group.tasks.length, Math.max(index + 1, limit + TASK_CARD_BATCH, old[lane] ?? TASK_CARD_BATCH)) }));
  };
}
