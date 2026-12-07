import { ArrowUpRight, MessageSquare, Pin } from "lucide-react";
import { SESSION_LANES, type SessionCard } from "./session-board-model";

interface ColumnProps {
  rows: SessionCard[];
  lanes?: ReadonlyArray<(typeof SESSION_LANES)[number]>;
  loaded: boolean;
  canOpen: boolean;
  busy?: boolean;
  opened?: string;
  opening?: string;
  openLabel: "在右侧打开" | "打开原会话";
  openConversation: (id: string) => void;
}

export function SessionBoardColumns({ rows, lanes = SESSION_LANES, loaded, canOpen, busy, opened, opening, openLabel, openConversation }: ColumnProps) {
  const readOnlyLabel = openLabel === "在右侧打开" ? "在右侧查看（只读）" : "查看原会话（只读）";
  return <section className="session-board-columns" id="session-board" aria-label="会话看板">{lanes.map((lane) => {
      const cards = rows.filter((row) => row.status === lane.id);
      return <section key={lane.id} className={`session-board-lane lane-${lane.id}`} data-filled={cards.length > 0} data-loaded={loaded} aria-label={lane.title} aria-description={lane.hint}>
        <header title={lane.hint}><h2><span />{lane.title}</h2><b>{loaded ? cards.length : "—"}</b></header>
        <div className="session-board-cards">{cards.map((card) => <article key={card.id} className={`session-board-card${opened === card.id ? " is-selected" : ""}`}>
          <button className="session-board-card-open" disabled={busy} onClick={() => void openConversation(card.id)} aria-label={`${openLabel}：${card.title}`} aria-pressed={opened === card.id} aria-busy={opening === card.id}>
            <span className="session-board-card-meta"><span>{card.projectName}</span>{card.pinned && <Pin size={13} aria-label="已置顶" />}</span>
            <h3>{card.title}</h3>{card.attention && <p className="session-board-attention">{card.attention}</p>}
            <span className="session-board-card-details"><span>{card.model || "模型未提供"}</span><time>{card.updatedAt ? new Date(card.updatedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "时间未知"}</time></span>
            <span className="session-board-card-action">{opening === card.id ? "打开中…" : opened === card.id ? "已在右侧打开" : card.readOnly ? readOnlyLabel : openLabel}<MessageSquare size={14} /></span>
          </button>
          {!canOpen && card.url && <a href={card.url} target="_blank" rel="noopener noreferrer">打开原会话页面<ArrowUpRight size={15} /></a>}
        </article>)}{cards.length === 0 && <div className="session-board-empty"><MessageSquare size={20} /><span>{loaded ? "暂无匹配会话" : "等待连接"}</span></div>}</div>
      </section>;
    })}</section>;
}
