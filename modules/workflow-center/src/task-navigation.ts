import { useLayoutEffect, useRef, useState } from "react";

export type TaskTrail = { ids: string[]; index: number };

/** Visits are recorded only after the parent actually displays the task. */
export function visitTaskTrail(trail: TaskTrail, id: string, requestedIndex?: number): TaskTrail {
  if (!id || trail.ids[trail.index] === id) return trail;
  if (requestedIndex !== undefined && trail.ids[requestedIndex] === id) return { ...trail, index: requestedIndex };
  const ids = [...trail.ids.slice(0, trail.index + 1), id].slice(-40);
  return { ids, index: ids.length - 1 };
}

/** The frame retains visits across task-loading gaps; a new connection resets it. */
export function useTaskNavigation(currentId: string | undefined, open?: (id: string) => void) {
  const [trail, setTrail] = useState<TaskTrail>(() => ({ ids: currentId ? [currentId] : [], index: currentId ? 0 : -1 }));
  const pending = useRef<{ trail: TaskTrail; index: number } | undefined>(undefined);
  useLayoutEffect(() => {
    // A loading/hidden panel is not a visit and must retain a requested destination.
    if (!currentId) return;
    const request = pending.current;
    pending.current = undefined;
    setTrail(previous => visitTaskTrail(previous, currentId, request?.trail === previous ? request.index : undefined));
  }, [currentId]);
  const current = trail.ids[trail.index] === currentId;
  function move(step: -1 | 1) {
    const index = trail.index + step, id = trail.ids[index];
    if (!open || !current || !id) return false;
    pending.current = { trail, index };
    open(id);
    return true;
  }
  return { back: current ? trail.ids[trail.index - 1] : undefined,
    forward: current ? trail.ids[trail.index + 1] : undefined, move };
}
