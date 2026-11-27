import type { EditorState } from "@codemirror/state";

export type CodeQuote = { path: string; unsaved: boolean; excerpts: { text: string; startLine: number; endLine: number }[];
  diagnostic?: { message: string; severity: number; source?: string; code?: string | number; line: number; column: number } };

/** Snapshot only the explicit selections, including unsaved editor text. */
export function selectedCode(state: EditorState, path: string, unsaved: boolean): CodeQuote | undefined {
  const excerpts = state.selection.ranges.filter(range => !range.empty).map(range => ({
    text: state.doc.sliceString(range.from, range.to),
    startLine: state.doc.lineAt(range.from).number,
    endLine: state.doc.lineAt(Math.max(range.from, range.to - 1)).number,
  }));
  return excerpts.length ? { path, unsaved, excerpts } : undefined;
}

export function appendCodeQuote(draft: string, quote: CodeQuote, project: string): { text: string } | { error: string } {
  if (!quote.excerpts.length) return { error: "请先选择要引用的代码。" };
  const overflow = { error: "加入后将超过 16000 字，请缩小选区或精简现有草稿；未截断、未加入。" };
  if (draft.length + (quote.diagnostic?.message.length || 0) + quote.excerpts.reduce((size, item) => size + item.text.length, 0) > 16000) return overflow;
  const literal = (text: string) => {
    // Code and diagnostic messages may themselves contain Markdown fences.
    const runs = text.match(/`+/g) || [];
    const fence = "`".repeat(Math.max(3, ...runs.map(run => run.length + 1)));
    return `${fence}\n${text}\n${fence}`;
  };
  const blocks = quote.excerpts.map(excerpt => {
    const location = `${excerpt.startLine}${excerpt.endLine === excerpt.startLine ? "" : "–" + excerpt.endLine}`;
    return `文件 ${JSON.stringify(quote.path)} · 第 ${location} 行\n${literal(excerpt.text)}`;
  });
  const problem = quote.diagnostic;
  const diagnostic = problem ? `诊断快照 · ${problem.severity === 1 ? "错误" : problem.severity === 2 ? "警告" : "提示"}${problem.source ? " · " + problem.source : ""}${problem.code !== undefined ? " " + problem.code : ""} · 第 ${problem.line} 行，第 ${problem.column} 列\n${literal(problem.message)}\n仅已打开文件的异步诊断，不是构建结果；下面仅附附近代码，不是完整文件。\n\n` : "";
  const text = `${draft}${draft ? "\n\n" : ""}代码引用 · 工程 ${JSON.stringify(project)}${quote.unsaved ? " · 未保存的编辑器快照" : " · 编辑器快照"}\n${diagnostic}${blocks.join("\n\n")}\n\n`;
  return text.length > 16000 ? overflow : { text };
}
