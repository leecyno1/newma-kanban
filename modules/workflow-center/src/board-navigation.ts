import { useLayoutEffect, useRef, type Dispatch, type KeyboardEvent, type RefObject, type SetStateAction } from "react";
import type { BoardCard } from "./dsh-board-sessions";
import { TASK_CARD_BATCH, TASK_LANES } from "./task-board-model";
import { scrollWithin } from "./conversation-scroll";

function focusCard(card: HTMLElement) {
  card.focus({ preventScroll: true });
  scrollWithin(card.closest<HTMLElement>(".kb-cards"), card);
}

// auto-fill resolves to one pixel track per slot, including the empty slots.
function gridColumns(list: Element | null | undefined) {
  return list ? Math.max(1, getComputedStyle(list).gridTemplateColumns.match(/[\d.]+px/g)?.length ?? 0) : 1;
}

// Each quadrant scrolls independently. Enter its near edge beside the visible origin.
function visibleEdgeCard(origin: HTMLElement, target: Element, tracks: number, direction: number) {
  const source = origin.getBoundingClientRect();
  const sourceList = origin.parentElement!.getBoundingClientRect();
  const bounds = target.getBoundingClientRect();
  if (!source.height || !sourceList.height || !bounds.height) return;
  const y = (Math.max(source.top, sourceList.top) + Math.min(source.bottom, sourceList.bottom)) / 2;
  const cards = target.querySelectorAll<HTMLElement>(":scope > .kb-card");
  let nearest: HTMLElement | undefined;
  let distance = Infinity;
  for (let row = 0; row < cards.length; row += tracks) {
    const card = cards[direction === 1 ? row : Math.min(row + tracks, cards.length) - 1]!;
    const box = card.getBoundingClientRect();
    const top = Math.max(bounds.top, box.top), bottom = Math.min(bounds.bottom, box.bottom);
    if (bottom <= top) continue;
    const delta = Math.abs(y - (top + bottom) / 2);
    if (delta < distance) { nearest = card; distance = delta; }
  }
  return nearest;
}

/** Navigate the matrix without changing selection or starting a conversation. */
export function useBoardNavigation(root: RefObject<HTMLElement | null>, rows: BoardCard[], limits: Record<string, number>,
  setLimits: Dispatch<SetStateAction<Record<string, number>>>, sections?: { id: string; columns: { key: string; tasks: BoardCard[] }[]; matrixColumns?: number }[]) {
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
    const width = section?.matrixColumns;
    let index = row;
    const vertical = event.key === "ArrowUp" || event.key === "ArrowDown";
    const direction = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
    if (width) {
      const tracks = gridColumns(origin.parentElement);
      const line = Math.floor(row / tracks);
      const slot = row % tracks;
      const lastLine = Math.floor((current.tasks.length - 1) / tracks);
      if (vertical && line + direction >= 0 && line + direction <= lastLine) {
        index = Math.min(row + direction * tracks, current.tasks.length - 1);
      } else if (!vertical && slot + direction >= 0 && slot + direction < tracks && row + direction < current.tasks.length) {
        index = row + direction;
      } else {
        const adjacent = column + (vertical ? direction * width : direction);
        const target = groups[adjacent];
        if (!target?.tasks.length || (!vertical && Math.floor(column / width) !== Math.floor(adjacent / width))) return;
        column = adjacent;
        const targetList = event.currentTarget.querySelectorAll(".kb-quadrant > .kb-cards")[column];
        const targetTracks = gridColumns(targetList);
        if (!vertical && targetList) {
          const edge = visibleEdgeCard(origin, targetList, targetTracks, direction);
          if (edge) { event.preventDefault(); event.stopPropagation(); focusCard(edge); return; }
        }
        const targetLast = target.tasks.length - 1;
        const targetLastLine = Math.floor(targetLast / targetTracks);
        const targetLine = vertical ? (direction === 1 ? 0 : targetLastLine) : Math.min(line, targetLastLine);
        const targetSlot = vertical ? Math.min(slot, targetTracks - 1) : (direction === 1 ? 0 : targetTracks - 1);
        index = Math.min(targetLast, targetLine * targetTracks + targetSlot);
      }
    } else if (vertical) {
      index += direction;
    } else {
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
