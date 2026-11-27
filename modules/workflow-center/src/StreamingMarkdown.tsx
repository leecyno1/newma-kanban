import { memo, useId, useMemo } from "react";
import remarkGfm from "remark-gfm";
import { Streamdown } from "streamdown";
import { markdownComponents, conversationUrlTransform } from "./MarkdownComponents";

const remarkPlugins = [remarkGfm], rehypePlugins: [] = [];
const remend = { linkMode: "text-only" } as const;

export default memo(function StreamingMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const id = useId();
  const remarkRehypeOptions = useMemo(() => ({ clobberPrefix: `kb-stream-${id}-`, footnoteLabel: "注释", footnoteBackLabel: "返回引用" }), [id]);
  // Keep the same block tree when the turn ends. No raw HTML, remote images,
  // diagrams, auto-fetching or default URL transform from the external library.
  return <div className="kb-markdown kb-streaming-markdown" data-streaming={streaming || undefined}>
    <Streamdown mode="streaming" isAnimating={streaming} parseIncompleteMarkdown={streaming}
      remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} skipHtml
      urlTransform={conversationUrlTransform} components={markdownComponents} controls={false} animated={false}
      remend={remend} remarkRehypeOptions={remarkRehypeOptions}>{text}</Streamdown>
  </div>;
});
