/**
 * Adapted from Claude-Code-Agent-Monitor, client/src/pages/KanbanBoard.tsx.
 * Copyright (c) 2026 - Now, Son Nguyen. MIT; see LICENSE.txt.
 * Upstream: 3cb22ae4a4e2ca31145351e1d73e05d0ff41f2dc.
 * Desk: generic rows/lanes, Desk theme, independent scrolling, 30-card pages,
 * show-all, accessible progress. No upstream API, hooks, telemetry or runner.
 */
import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

export const COLUMN_PAGE_SIZE = 30;

export interface KanbanLane<T> {
  id: string;
  title: string;
  number: string;
  hint: string;
  rows: T[];
}

export function KanbanBoard<T extends { id: string }>({ lanes, renderCard, emptyLabel }: {
  lanes: KanbanLane<T>[];
  renderCard: (row: T) => ReactNode;
  emptyLabel: string;
}) {
  const [expanded, setExpanded] = useState<Record<string, number>>({});
  return <section className="local-kanban" aria-label="本地会话状态看板">
    {lanes.map(lane => {
      const limit = expanded[lane.id] ?? COLUMN_PAGE_SIZE;
      const visible = Math.min(limit, lane.rows.length);
      const remaining = Math.max(0, lane.rows.length - limit);
      return <Column key={lane.id} lane={lane} visible={visible} remaining={remaining}
        emptyLabel={emptyLabel}
        onShowMore={() => setExpanded(old => ({ ...old, [lane.id]: limit + COLUMN_PAGE_SIZE }))}
        onShowAll={() => setExpanded(old => ({ ...old, [lane.id]: Infinity }))}>
        {lane.rows.slice(0, limit).map(row => <div className="local-card-slot" key={row.id}>{renderCard(row)}</div>)}
      </Column>;
    })}
  </section>;
}

function Column<T>({ lane, visible, remaining, emptyLabel, onShowMore, onShowAll, children }: {
  lane: KanbanLane<T>;
  visible: number;
  remaining: number;
  emptyLabel: string;
  onShowMore: () => void;
  onShowAll: () => void;
  children: ReactNode;
}) {
  return <section className={`local-lane lane-${lane.id}`} aria-label={lane.title}>
    <header><span className="local-lane-number">{lane.number}</span><h2>{lane.title}</h2><b>{lane.rows.length}</b><p>{lane.hint}</p></header>
    <div className="local-lane-cards" tabIndex={0} aria-label={`${lane.title}卡片`}>
      {lane.rows.length ? children : <div className="local-lane-empty">{emptyLabel}</div>}
      {remaining > 0 && <div className="local-lane-more">
        <button onClick={onShowMore}><ChevronDown size={12} />再显示 {Math.min(COLUMN_PAGE_SIZE, remaining)} 个</button>
      </div>}
    </div>
    <footer className="local-lane-progress"><span>已显示 {visible} / {lane.rows.length}</span>{remaining > 0 && <button onClick={onShowAll} aria-label={`显示${lane.title}全部会话`}>显示全部</button>}</footer>
  </section>;
}
