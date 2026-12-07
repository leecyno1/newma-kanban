import { Component, createRef, type KeyboardEventHandler, type ReactNode } from "react";
import type { BoardCard } from "./dsh-board-sessions";

const CARD_SELECTOR = ".kb-card[data-kb-task-id]";
const MOVE_DURATION = 240;
const MAX_MOVING_CARDS = 8;

type Props = {
  scope: string;
  cards: readonly BoardCard[];
  className: string;
  label?: string;
  groupOf?: (card: BoardCard) => string;
  tabIndex?: number;
  onKeyDown: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
};
type Move = { id: string; from: DOMRect };
type Flight = { copy: HTMLElement; stop: () => void };

function isVisible(rect: DOMRect, ...bounds: DOMRect[]) {
  if (!rect.width || !rect.height) return false;
  const x = rect.left + rect.width / 2, y = rect.top + Math.min(rect.height / 2, 28);
  return x >= 0 && x < window.innerWidth && y >= 0 && y < window.innerHeight
    && bounds.every(box => x >= box.left && x < box.right && y >= box.top && y < box.bottom);
}

// Capture the previous DOM before React moves a card between column parents.
// Animate on a separate layer so neither scrolling column clips the flight.
export class BoardLaneMotion extends Component<Props, object, Move[] | null> {
  private board = createRef<HTMLDivElement>();
  private layer = createRef<HTMLDivElement>();
  private flights = new Map<string, Flight>();
  private motionPreference?: MediaQueryList;

  componentDidMount() {
    this.motionPreference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    this.motionPreference?.addEventListener?.("change", this.stop);
  }

  getSnapshotBeforeUpdate(previous: Props): Move[] | null {
    const board = this.board.current;
    if (!board || previous.scope !== this.props.scope || previous.cards === this.props.cards
      || this.motionPreference?.matches || typeof board.animate !== "function" || document.hidden) return null;
    const groupOf = this.props.groupOf ?? ((card: BoardCard) => card.lane);
    const lanes = new Map(previous.cards.map(card => [card.id, groupOf(card)]));
    const changed = new Set(this.props.cards.filter(card => lanes.has(card.id) && lanes.get(card.id) !== groupOf(card)).map(card => card.id));
    if (!changed.size) return null;
    const bounds = board.getBoundingClientRect(), moves: Move[] = [];
    for (const card of board.querySelectorAll<HTMLElement>(CARD_SELECTOR)) {
      const id = card.dataset.kbTaskId!;
      if (!changed.has(id)) continue;
      const from = (this.flights.get(id)?.copy ?? card).getBoundingClientRect();
      const column = card.parentElement?.getBoundingClientRect();
      if (isVisible(from, bounds, ...(column && !this.flights.has(id) ? [column] : []))) moves.push({ id, from });
      if (moves.length >= MAX_MOVING_CARDS) break;
    }
    return moves;
  }

  componentDidUpdate(previous: Props, _state: object, moves: Move[] | null) {
    if (previous.scope !== this.props.scope) this.stop();
    const board = this.board.current, layer = this.layer.current;
    if (!board || !layer || !moves?.length) return;
    const bounds = board.getBoundingClientRect();
    const cards = new Map([...board.querySelectorAll<HTMLElement>(CARD_SELECTOR)].map(card => [card.dataset.kbTaskId, card]));
    for (const { id, from } of moves) {
      this.flights.get(id)?.stop();
      const card = cards.get(id), column = card?.parentElement?.getBoundingClientRect();
      if (!card || !column) continue;
      const to = card.getBoundingClientRect();
      if (!isVisible(to, bounds, column)) continue;
      const x = from.left - to.left, y = from.top - to.top;
      if (Math.abs(x) + Math.abs(y) < 2) continue;

      const copy = card.cloneNode(true) as HTMLElement;
      copy.classList.remove("dragging");
      copy.removeAttribute("data-kb-task-id");
      copy.querySelectorAll("[id]").forEach(node => node.removeAttribute("id"));
      copy.querySelector(".kb-card-menu")?.remove();
      copy.style.setProperty("--lane", getComputedStyle(card).getPropertyValue("--lane"));
      Object.assign(copy.style, { position: "absolute", margin: "0", left: `${to.left - bounds.left}px`, top: `${to.top - bounds.top}px`, width: `${to.width}px`, boxSizing: "border-box" });
      Object.assign(layer.style, { left: `${bounds.left}px`, top: `${bounds.top}px`, width: `${bounds.width}px`, height: `${bounds.height}px` });
      layer.append(copy);
      const flight = copy.animate([
        { transform: `translate(${x}px, ${y}px)` },
        { transform: "translate(0, 0)" },
      ], { duration: MOVE_DURATION, easing: "cubic-bezier(.2,.75,.22,1)" });
      const reveal = card.animate([{ opacity: 0 }, { opacity: 0 }], { duration: MOVE_DURATION });
      const stop = () => {
        this.flights.delete(id);
        copy.remove();
        flight.cancel();
        reveal.cancel();
      };
      this.flights.set(id, { copy, stop });
      void flight.finished.then(() => { if (copy.isConnected) stop(); }, () => { if (copy.isConnected) stop(); });
    }
  }

  componentWillUnmount() {
    this.motionPreference?.removeEventListener?.("change", this.stop);
    this.stop();
  }

  private stop = () => this.flights.forEach(flight => flight.stop());

  render() {
    const { className, label = "任务状态矩阵", tabIndex, onKeyDown, children } = this.props;
    return <>
      <div ref={this.board} className={className} role="region" aria-label={label} tabIndex={tabIndex}
        onKeyDown={onKeyDown} onScrollCapture={this.stop}>{children}</div>
      <div ref={this.layer} className="kb-card-motion-layer" aria-hidden="true" inert />
    </>;
  }
}
