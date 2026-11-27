import { classHighlighter, highlightTree } from "@lezer/highlight";

export type CodeToken = { from: number; to: number; classes: string };
type Language = { parser: { parse: (text: string) => Parameters<typeof highlightTree>[0] } };
type Highlight = (text: string) => CodeToken[];
const languages = new Map<string, Promise<Highlight | undefined>>();
// Match the actual token colours in task-board.css. Unstyled syntax remains
// in ConversationCode's plain-text gaps instead of thousands of inert spans.
const colouredToken = /(?:^| )tok-(?:keyword|typeName|className|string|string2|inserted|number|bool|atom|comment|meta|invalid|deleted)(?: |$)/;

/** Reuse the editor grammars, but never create an editor view per message. */
export function codeHighlighter(name: string): Promise<Highlight | undefined> {
  const existing = languages.get(name);
  if (existing) return existing;
  let language: Promise<Language> | undefined;
  if (["js", "javascript", "jsx", "ts", "typescript", "tsx"].includes(name)) {
    language = import("@codemirror/lang-javascript").then(module => name === "tsx" ? module.tsxLanguage
      : name === "jsx" ? module.jsxLanguage : ["ts", "typescript"].includes(name) ? module.typescriptLanguage : module.javascriptLanguage);
  } else if (["py", "python"].includes(name)) language = import("@codemirror/lang-python").then(module => module.pythonLanguage);
  else if (name === "json") language = import("@codemirror/lang-json").then(module => module.jsonLanguage);
  else if (name === "css") language = import("@codemirror/lang-css").then(module => module.cssLanguage);
  else if (name === "html") language = import("@codemirror/lang-html").then(module => module.htmlLanguage);
  if (!language) return Promise.resolve(undefined);
  const result = language.then(value => (text: string) => {
    const tokens: CodeToken[] = [];
    highlightTree(value.parser.parse(text), classHighlighter, (from, to, classes) => {
      if (colouredToken.test(classes)) tokens.push({ from, to, classes });
    });
    return tokens;
  });
  languages.set(name, result);
  void result.catch(() => languages.delete(name)); // A failed optional chunk can be retried on another message.
  return result;
}
