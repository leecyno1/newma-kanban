import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

export function TaskQuadrant({ id, title, count, active, children }: {
  id: string; title: string; count?: number; active: boolean; children: ReactElement;
}) {
  const section = useRef<HTMLElement>(null);
  const [edges, setEdges] = useState({ above: false, below: false });
  const list = () => section.current?.querySelector<HTMLElement>(":scope > .kb-cards");
  useLayoutEffect(() => {
    const viewport = list();
    if (!viewport) return;
    function measure() {
      if (!viewport) return;
      const above = viewport.scrollTop > 1;
      const below = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop > 1;
      setEdges(old => old.above === above && old.below === below ? old : { above, below });
    }
    measure();
    viewport.addEventListener("scroll", measure, { passive: true });
    const size = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : undefined;
    size?.observe(viewport);
    for (const child of viewport.children) size?.observe(child);
    const changes = new MutationObserver(records => {
      for (const record of records) {
        for (const node of record.removedNodes) if (node instanceof Element) size?.unobserve(node);
        for (const node of record.addedNodes) if (node instanceof Element) size?.observe(node);
      }
      measure();
    });
    changes.observe(viewport, { childList: true });
    return () => { viewport.removeEventListener("scroll", measure); size?.disconnect(); changes.disconnect(); };
  }, []);
  function page(direction: number) {
    const viewport = list();
    if (viewport) viewport.scrollTop += direction * Math.max(1, viewport.clientHeight - 24);
  }
  return <section ref={section} className={"kb-quadrant" + (active ? " drop-active" : "")} aria-label={title} data-kb-drop={id}>
    <header><h2>{title}</h2><span>{count ?? "—"}</span>
      {(edges.above || edges.below) && <div className="kb-quadrant-pages">
        <button type="button" aria-label={title + "向上翻页"} title="向上翻页" aria-disabled={!edges.above} onClick={() => edges.above && page(-1)}><ChevronUp size={14} /></button>
        <button type="button" aria-label={title + "向下翻页"} title="向下翻页" aria-disabled={!edges.below} onClick={() => edges.below && page(1)}><ChevronDown size={14} /></button>
      </div>}
    </header>{children}
  </section>;
}
