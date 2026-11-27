import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import { insertCompletionText, pickedCompletion, snippet, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { LSPPlugin, type LSPClient } from "@codemirror/lsp-client";
import { codeOffset } from "./code-position";
export { codeOffset } from "./code-position";

type Position = { line: number; character: number };
type Range = { start: Position; end: Position };
type Edit = { range: Range; newText: string };
type Item = { label: string; filterText?: string; kind?: number; sortText?: string; detail?: string;
  labelDetails?: { description?: string }; documentation?: string | { value: string };
  insertText?: string; insertTextFormat?: number; textEdit?: Edit | { insert: Range; replace: Range; newText: string };
  additionalTextEdits?: Edit[]; requiresCommand?: boolean; data: { token: string } };

export function applyLanguageCompletion(view: EditorView, item: Item, option: Completion, from: number, to: number) {
  if (view.state.readOnly) return;
  if (item.requiresCommand) throw new Error("此补全需要额外工程命令，未应用；请在原 IDE 操作");
  if (view.state.selection.ranges.length !== 1) throw new Error("请使用单个光标选择代码补全");
  const state = view.state, range = item.textEdit && ("range" in item.textEdit ? item.textEdit.range : item.textEdit.replace);
  if (range) { from = codeOffset(state.doc, range.start); to = codeOffset(state.doc, range.end); }
  if (to < from) throw new Error("补全编辑位置无效，请重新选择");
  const extras = (item.additionalTextEdits || []).map(edit => ({ from: codeOffset(state.doc, edit.range.start), to: codeOffset(state.doc, edit.range.end), insert: edit.newText })).sort((a, b) => a.from - b.from);
  for (let i = 0; i < extras.length; i++) {
    const edit = extras[i]!;
    if (edit.to < edit.from || edit.from < to && edit.to > from || i > 0 && extras[i - 1]!.to >= edit.from)
      throw new Error("补全编辑位置冲突，未应用，请重新选择");
  }
  // Official snippet machinery runs on the post-import state, then both edits
  // are composed into ONE transaction so undo never leaves a half-applied import.
  const imports = state.update({ changes: extras });
  const insertFrom = imports.changes.mapPos(from, 1), insertTo = imports.changes.mapPos(to, 1);
  const text = item.textEdit?.newText ?? item.insertText ?? item.label;
  const dispatch = (insert: Transaction) => view.dispatch({ changes: imports.changes.compose(insert.changes),
    selection: insert.state.selection, effects: insert.effects, scrollIntoView: true,
    annotations: [pickedCompletion.of(option), Transaction.userEvent.of("input.complete"), isolateHistory.of("full")] });
  if (item.insertTextFormat === 2) {
    const template = text.replace(/\\([$}\\])|\$(\d+)/g, (_match, escape, field) => escape || `\${${field}}`);
    snippet(template)({ state: imports.state, dispatch }, option, insertFrom, insertTo);
  } else dispatch(imports.state.update(insertCompletionText(imports.state, text, insertFrom, insertTo)));
}

const kinds: Record<number, string> = { 2: "method", 3: "function", 5: "property", 6: "variable", 7: "class", 8: "interface", 9: "namespace", 10: "property", 13: "enum", 14: "keyword", 21: "constant" };
export function projectCompletionSource(client: LSPClient, owns: (view: EditorView) => boolean, status: (text: string) => void): CompletionSource {
  let generation = 0;
  return async context => {
    const view = context.view, plugin = view && LSPPlugin.get(view);
    if (!view || !plugin || view.state.readOnly || !owns(view) || !client.serverCapabilities?.completionProvider) return null;
    const trigger = context.state.sliceDoc(Math.max(0, context.pos - 1), context.pos);
    const triggers = client.serverCapabilities.completionProvider.triggerCharacters || [];
    if (!context.explicit && !triggers.includes(trigger) && !/[\p{L}\p{N}_$]/u.test(trigger)) return null;
    const requestGeneration = ++generation, doc = context.state.doc, head = context.pos;
    const current = () => owns(view) && !view.state.readOnly && requestGeneration === generation && view.state.doc === doc && view.state.selection.main.head === head;
    client.sync();
    const params = { textDocument: { uri: plugin.uri }, position: plugin.toPosition(head),
      context: triggers.includes(trigger) ? { triggerKind: 2, triggerCharacter: trigger } : { triggerKind: 1 } };
    context.addEventListener("abort", () => client.cancelRequest(params), { onDocChange: true });
    try {
      const result = await client.request<unknown, { items: Item[] }>("textDocument/completion", params);
      if (context.aborted || !current() || !result?.items.length) return null;
      const first = result.items[0]!, range = first.textEdit && ("range" in first.textEdit ? first.textEdit.range : first.textEdit.insert);
      const word = context.matchBefore(/[\p{L}\p{N}_$]+/u);
      return { from: range ? codeOffset(doc, range.start) : word?.from ?? head, to: range ? codeOffset(doc, range.end) : head,
        options: result.items.map(item => ({ label: item.filterText || item.label, displayLabel: item.label,
          type: kinds[item.kind || 0], sortText: item.sortText, detail: item.labelDetails?.description || item.detail,
          info: typeof item.documentation === "string" ? item.documentation : item.documentation?.value,
          apply: (_view: EditorView, option: Completion, from: number, to: number) => {
            // Mouse acceptance does not check CM's readOnly facet; check here too.
            if (!current()) return;
            void client.request<unknown, Item>("completionItem/resolve", { data: item.data }).then(resolved => {
              if (!current()) return;
              applyLanguageCompletion(view, resolved, option, from, to);
              status("补全已写入草稿 · 尚未保存");
            }).catch(error => { if (current()) status(error instanceof Error ? error.message : "补全暂不可用，请重新选择"); });
          },
        })),
        // No validFor reuse: resolve data is tied to the exact document version.
      };
    } catch (error) {
      if (!context.aborted && current()) status(error instanceof Error ? error.message : "补全暂不可用");
      return null;
    }
  };
}
