export type TerminalQuote = { text: string; cwd: string; label: string };

/** Quote only an explicit terminal selection, not the scrollback or a file. */
export function appendTerminalQuote(draft: string, quote: TerminalQuote): { text: string } | { error: string } {
  if (!quote.text.trim()) return { error: "请先选择要引用的终端输出。" };
  const overflow = { error: "加入后将超过 16000 字，请缩小选区或精简现有草稿；未截断、未加入。" };
  if (draft.length + quote.text.length > 16000) return overflow;
  const runs = quote.text.match(/`+/g) || [];
  const fence = "`".repeat(Math.max(3, ...runs.map(run => run.length + 1)));
  const text = `${draft}${draft ? "\n\n" : ""}终端输出摘录 · ${JSON.stringify(quote.label)} · 工作目录 ${JSON.stringify(quote.cwd)}\n${fence}\n${quote.text}\n${fence}\n\n`;
  return text.length > 16000 ? overflow : { text };
}
