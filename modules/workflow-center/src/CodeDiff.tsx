import { lazy, memo, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ConversationBody } from "./ConversationBody";
import { parseDiff, type DiffHunkContext } from "./diff-model";
import { diffSearchEvent, findDiffMatches, type DiffSearchRequest } from "./diff-search";
import type { DiffFeedback } from "./diff-feedback";

export type DiffReview = DiffFeedback & { diff: string; anchor: number; end: number };
export type CodeDiffProps = { diff: string; stableViewport?: boolean; reveal?: DiffSearchRequest; feedback?: (value: DiffFeedback) => string | undefined; onFeedbackEditingChange?: (editing: boolean) => void; initialReview?: DiffReview; onReviewChange?: (value: DiffReview | undefined) => void; copyLabel?: string; revealLine?: number; hunkContext?: DiffHunkContext | null; openNewLine?: (line: number) => void };

const DiffView = lazy(() => import("./CodeDiffView").then(module => ({ default: module.CodeDiffView })));

/** Keep optional diff tools out of ordinary conversations; search/navigation still reveals them immediately. */
export const CodeDiff = memo(function CodeDiff(props: CodeDiffProps) {
  const content = <ConversationBody immediate={!!props.reveal || props.revealLine !== undefined || !!props.initialReview}
    fallback={<pre className="kb-code-diff kb-diff-plain" aria-label="代码差异原文">{props.diff}</pre>}>
    <DiffView {...props} />
  </ConversationBody>;
  if (!props.stableViewport) return content;
  // Reserve the review viewport before the optional diff renderer arrives.
  // Toolbars/search stay inside it, so decisions below cannot jump on load.
  const rows = props.diff.split("\n").length - Number(props.diff.endsWith("\n"));
  const height = Math.min(14, Math.max(5, rows)) * 22 + 64;
  return <div className="kb-diff-stable" style={{ height: `min(50dvh, ${height}px)` }}>{content}</div>;
});

export function DiffBlock({ title, diff, initialOpen = false }: { title: ReactNode; diff: string; initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const block = useRef<HTMLDetailsElement>(null), [reveal, setReveal] = useState<DiffSearchRequest>();
  useLayoutEffect(() => {
    const element = block.current;
    if (!element) return;
    function search(event: Event) {
      const request = (event as CustomEvent<DiffSearchRequest>).detail;
      if (request.signal?.aborted || !findDiffMatches(parseDiff(diff).lines, request.query).matches.length) return;
      event.preventDefault(); element!.open = true; setOpen(true); setReveal(request);
    }
    element.addEventListener(diffSearchEvent, search);
    return () => element.removeEventListener(diffSearchEvent, search);
  }, [diff]);
  return <details ref={block} className="kb-diff" open={open} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>{title}</summary>{open && <CodeDiff diff={diff} reveal={reveal} />}
  </details>;
}
