import { createContext, memo, useContext, useId, useLayoutEffect, useMemo, useRef } from "react";
import remarkGfm from "remark-gfm";
import { Block, Streamdown, StreamdownContext, type BlockProps } from "streamdown";
import { markdownComponents, conversationUrlTransform } from "./MarkdownComponents";

const remarkPlugins = [remarkGfm], rehypePlugins: [] = [];
const remend = { linkMode: "text-only" } as const;
const ReplyHasBaseline = createContext<{ current: boolean } | null>(null);

function ReplyBlock(props: BlockProps) {
  const { isAnimating } = useContext(StreamdownContext);
  const seen = useContext(ReplyHasBaseline);
  const block = useRef<HTMLDivElement>(null);
  const previousContent = useRef<string>(undefined);
  const { content } = props;
  useLayoutEffect(() => {
    const node = block.current;
    const changed = previousContent.current !== content;
    previousContent.current = content;
    if (!changed || !seen?.current || !isAnimating || !node || node.nextElementSibling || document.hidden
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const prose = node.querySelector<HTMLElement>(":scope > :is(p, ul, ol, blockquote), :scope > [dir] > :is(p, ul, ol, blockquote)");
    if (!prose?.animate) return;
    const animation = prose.animate([
      { backgroundColor: "color-mix(in srgb, var(--vibe-accent) 16%, transparent)" },
      { backgroundColor: "transparent" },
    ], { duration: 260, easing: "ease-out" });
    return () => animation.cancel();
  }, [content, isAnimating, seen]);
  return <div className="kb-stream-block" ref={block}><Block {...props} /></div>;
}

export default memo(function StreamingMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const id = useId();
  const seen = useRef(false);
  useLayoutEffect(() => { if (text.trim()) seen.current = true; }, [text]);
  const remarkRehypeOptions = useMemo(() => ({ clobberPrefix: `kb-stream-${id}-`, footnoteLabel: "注释", footnoteBackLabel: "返回引用" }), [id]);
  // Keep the same block tree when the turn ends. No raw HTML, remote images,
  // diagrams, auto-fetching or default URL transform from the external library.
  return <div className="kb-markdown kb-streaming-markdown" data-streaming={streaming || undefined}>
    <ReplyHasBaseline.Provider value={seen}>
      <Streamdown mode="streaming" isAnimating={streaming} parseIncompleteMarkdown={streaming} BlockComponent={ReplyBlock}
        remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} skipHtml
        urlTransform={conversationUrlTransform} components={markdownComponents} controls={false} animated={false}
        remend={remend} remarkRehypeOptions={remarkRehypeOptions}>{text}</Streamdown>
    </ReplyHasBaseline.Provider>
  </div>;
});
