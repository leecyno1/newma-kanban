import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";

type Axis = "column" | "row";
type Drag = { axis: Axis; pointer: number; handle: HTMLDivElement; start: number; initial: number; extent: number; value: number };
const limit = (value: number) => Math.max(20, Math.min(80, value));

/** Layout only: pointer frames write grid tracks without rendering the conversation tree. */
export function useWorkspaceSplits(grid: RefObject<HTMLDivElement | null>, layout: 2 | 4, focused = false, initial = { column: 50, row: 50 }) {
  const sizes = useRef({ column: limit(initial.column), row: limit(initial.row) }), drag = useRef<Drag | null>(null), frame = useRef<number | undefined>(undefined);
  const [values, setValues] = useState(sizes.current);
  function paint(axis: Axis, value: number) {
    sizes.current = { ...sizes.current, [axis]: limit(value) };
    grid.current?.style.setProperty(`--kb-workspace-${axis}`, `${sizes.current[axis]}fr`);
    grid.current?.style.setProperty(`--kb-workspace-${axis}-rest`, `${100 - sizes.current[axis]}fr`);
  }
  function finish(cancel: boolean, publish = true) {
    const current = drag.current;
    if (!current) return false;
    drag.current = null;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    paint(current.axis, cancel ? current.initial : current.value);
    if (grid.current) delete grid.current.dataset.resizing;
    if (current.handle.hasPointerCapture(current.pointer)) current.handle.releasePointerCapture(current.pointer);
    if (publish) setValues({ ...sizes.current });
    return true;
  }
  useLayoutEffect(() => { paint("column", sizes.current.column); paint("row", sizes.current.row); }, []);
  useEffect(() => { finish(true); }, [layout, focused]);
  useEffect(() => {
    const cancel = () => { finish(true); };
    window.addEventListener("resize", cancel);
    return () => { window.removeEventListener("resize", cancel); finish(true, false); };
  }, []);
  function begin(event: PointerEvent<HTMLDivElement>, axis: Axis) {
    if (event.button !== 0 || drag.current || !grid.current) return;
    const bounds = grid.current.getBoundingClientRect(), handle = event.currentTarget.getBoundingClientRect();
    const style = getComputedStyle(grid.current);
    const extent = axis === "column"
      ? bounds.width - parseFloat(style.paddingLeft || "0") - parseFloat(style.paddingRight || "0") - handle.width
      : bounds.height - parseFloat(style.paddingTop || "0") - parseFloat(style.paddingBottom || "0") - handle.height;
    if (extent <= 0) return;
    event.preventDefault(); event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { axis, pointer: event.pointerId, handle: event.currentTarget, extent,
      start: axis === "column" ? event.clientX : event.clientY, initial: sizes.current[axis], value: sizes.current[axis] };
    grid.current.dataset.resizing = axis;
  }
  function move(event: PointerEvent<HTMLDivElement>, commit = false) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointer) return;
    current.value = limit(current.initial + ((current.axis === "column" ? event.clientX : event.clientY) - current.start) / current.extent * 100);
    if (commit) { finish(false); return; }
    if (frame.current === undefined) frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      if (drag.current) paint(drag.current.axis, drag.current.value);
    });
  }
  function resize(axis: Axis, value: number) {
    finish(true, false); paint(axis, value); setValues({ ...sizes.current });
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>, axis: Axis) {
    if (event.key === "Escape" && finish(true)) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing) return;
    const [less, more] = axis === "column" ? ["ArrowLeft", "ArrowRight"] : ["ArrowUp", "ArrowDown"];
    const step = event.shiftKey ? 10 : 2;
    const value = event.key === less ? sizes.current[axis] - step : event.key === more ? sizes.current[axis] + step
      : event.key === "Home" ? 20 : event.key === "End" ? 80 : event.key === "Enter" ? 50 : undefined;
    if (value === undefined) return;
    event.preventDefault(); event.stopPropagation(); resize(axis, value);
  }
  function separator(axis: Axis) {
    return <div key={axis} role="separator" tabIndex={0} hidden={focused} className="kb-workspace-splitter" data-axis={axis}
      aria-label={axis === "column" ? "调整左右窗格宽度" : "调整上下窗格高度"}
      aria-orientation={axis === "column" ? "vertical" : "horizontal"}
      aria-valuemin={20} aria-valuemax={80} aria-valuenow={Math.round(values[axis])}
      aria-valuetext={`${axis === "column" ? "左侧" : "上方"} ${Math.round(values[axis])}%`}
      title="拖动调整 · 方向键微调 · Shift加速 · 双击或Enter均分 · Esc取消拖动"
      onPointerDown={event => begin(event, axis)} onPointerMove={event => move(event)}
      onPointerUp={event => move(event, true)}
      onPointerCancel={event => { if (drag.current?.pointer === event.pointerId) finish(true); }}
      onLostPointerCapture={event => { if (drag.current?.pointer === event.pointerId) finish(true); }}
      onKeyDown={event => keyDown(event, axis)} onDoubleClick={() => resize(axis, 50)} />;
  }
  return {
    values,
    handles: <>{separator("column")}{layout === 4 && separator("row")}</>,
    cancel: () => finish(true),
    reset: () => { finish(true, false); paint("column", 50); paint("row", 50); setValues({ ...sizes.current }); },
  };
}
