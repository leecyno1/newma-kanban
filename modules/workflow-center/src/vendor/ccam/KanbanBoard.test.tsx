import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { KanbanBoard, COLUMN_PAGE_SIZE } from "./KanbanBoard";

describe("CCAM Desk kanban adapter", () => {
  it("bounds initial rendering while keeping total and show-all accessible", () => {
    const rows = Array.from({ length: 75 }, (_, index) => ({ id: String(index) }));
    const html = renderToStaticMarkup(<KanbanBoard lanes={[{ id: "todo", title: "未完成", number: "01", hint: "等待继续", rows }]}
      emptyLabel="暂无会话" renderCard={row => <button data-card={row.id}>会话 {row.id}</button>} />);
    expect(html.match(/data-card=/g)).toHaveLength(COLUMN_PAGE_SIZE);
    expect(html).toContain("已显示 30 / 75");
    expect(html).toContain('aria-label="显示未完成全部会话"');
    expect(html).toContain("再显示 30 个");
  });
  it("renders every lane and a truthful empty state", () => {
    const html = renderToStaticMarkup(<KanbanBoard lanes={[{ id: "unknown", title: "待确认", number: "05", hint: "状态未知", rows: [] as { id: string }[] }]}
      emptyLabel="暂无匹配会话" renderCard={row => <button>{row.id}</button>} />);
    expect(html).toContain("暂无匹配会话");
    expect(html).toContain("已显示 0 / 0");
    expect(html).not.toContain("显示全部</button>");
  });
});
