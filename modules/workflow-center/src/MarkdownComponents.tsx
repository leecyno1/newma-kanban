import { createContext, isValidElement, useContext, type ReactNode } from "react";
import type { Components } from "react-markdown";
import { defaultUrlTransform } from "react-markdown";
import { FileReferenceLink, isFileReference, isImageReference, useFileReference } from "./FileReferences";
import { ConversationCode } from "./ConversationCode";
import { inlineFileReference } from "./file-reference";

const InLinkLabel = createContext(false);
const MarkdownCode: Components["code"] = ({ node: _node, children, ...props }) => {
  const inLink = useContext(InLinkLabel), open = useFileReference();
  const reference = !inLink && open && !props.className && typeof children === "string" ? inlineFileReference(children) : undefined;
  const code = <code {...props}>{children}</code>;
  return reference ? <FileReferenceLink href={reference} literal>{code}</FileReferenceLink> : code;
};

const MarkdownLink: Components["a"] = ({ node: _node, href, children, ...props }) => {
  const label = <InLinkLabel.Provider value>{children}</InLinkLabel.Provider>;
  return href ? isFileReference(href) ? <FileReferenceLink href={href}>{label}</FileReferenceLink>
    : <a {...props} href={href} target={href.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{label}</a> : <span>{label}</span>;
};

export const conversationUrlTransform = (url: string) => isFileReference(url) ? url : defaultUrlTransform(url);

// Stable component identities preserve code selection, scroll and copy controls
// while the current Markdown block receives more tokens.
export const markdownComponents: Components = {
  // Use semantic elements styled by Desk, not the renderer's Tailwind classes.
  p: "p", strong: "strong", em: "em", del: "del", h1: "h1", h2: "h2", h3: "h3", h4: "h4", h5: "h5", h6: "h6",
  ul: "ul", ol: "ol", li: "li", blockquote: "blockquote", hr: "hr", thead: "thead", tbody: "tbody", tr: "tr", th: "th", td: "td",
  a: MarkdownLink,
  img: ({ alt, src }) => src && isImageReference(src)
    ? <FileReferenceLink href={src}>查看图片：{alt || src.split("/").pop()}</FileReferenceLink>
    : <span className="kb-muted">[图片：{alt || "请查看原会话"}]</span>,
  table: ({ children }) => <div className="kb-table-scroll" tabIndex={0} role="region" aria-label="对话表格，可横向滚动"><table>{children}</table></div>,
  code: MarkdownCode,
  pre: ({ children }) => {
    const code = isValidElement<{ children?: ReactNode; className?: string }>(children) ? children : undefined;
    const text = String(code?.props.children ?? "");
    const language = code?.props.className?.replace(/^language-/, "") || "text";
    return <ConversationCode text={text} language={language} />;
  },
};
