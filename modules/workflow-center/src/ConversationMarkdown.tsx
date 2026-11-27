import { memo, useId } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { markdownComponents, conversationUrlTransform } from "./MarkdownComponents";

const remarkPlugins = [remarkGfm];

export const ConversationMarkdown = memo(function ConversationMarkdown({ text }: { text: string }) {
  const prefix = `kb-${useId()}-`;
  return <div className="kb-markdown"><Markdown skipHtml remarkPlugins={remarkPlugins} urlTransform={conversationUrlTransform}
    remarkRehypeOptions={{ clobberPrefix: prefix, footnoteLabel: "注释", footnoteBackLabel: "返回引用" }}
    components={markdownComponents}>{text}</Markdown></div>;
});
