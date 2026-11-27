import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { closeHoverTooltips, EditorView, hasHoverTooltips, hoverTooltip, showTooltip, ViewPlugin, type Tooltip } from "@codemirror/view";
import { LSPPlugin } from "@codemirror/lsp-client";
import type { ProjectLanguage } from "./project-language";

type Hover = { contents: { kind: "plaintext"; value: string } };
type Signature = { label: string; documentation?: string; parameters?: { label: [number, number]; documentation?: string }[]; activeParameter?: number };
type Parameters = { signatures: Signature[]; activeSignature?: number; activeParameter?: number };
type Hint = { kind: "type"; value: Hover; pos: number } | { kind: "parameters"; value: Parameters; pos: number; index: number };

/** Read-only, plain-text hints. Requests follow the visible buffer, not the saved file. */
export class ProjectCodeHints {
  private update = StateEffect.define<Hint | null>();
  private generation = new WeakMap<EditorView, object>();
  private pending = new WeakSet<EditorView>();
  readonly field = StateField.define<Hint | null>({
    create: () => null,
    update: (value, transaction) => {
      for (const effect of transaction.effects) if (effect.is(this.update)) return effect.value;
      return transaction.docChanged || transaction.selection ? null : value;
    },
    provide: field => showTooltip.from(field, hint => hint ? this.tooltip(hint) : null),
  });
  constructor(private language: ProjectLanguage) {}
  get typeReady() { return this.language.ready && !!this.language.lsp.serverCapabilities?.hoverProvider
    && this.language.lsp.serverCapabilities?.experimental?.newmaCodeHints === true; }
  get parametersReady() { return this.language.ready && !!this.language.lsp.serverCapabilities?.signatureHelpProvider
    && this.language.lsp.serverCapabilities?.experimental?.newmaCodeHints === true; }
  private current(view: EditorView) {
    const plugin = LSPPlugin.get(view);
    return !!plugin && this.language.ready && this.language.workspace.getFile(plugin.uri)?.getView() === view
      && this.language.drafts.selected === this.language.filePath(plugin.uri);
  }
  private invalidate(view: EditorView) { this.generation.set(view, {}); this.pending.delete(view); }
  private async read<T>(view: EditorView, pos: number, method: string, explicit: boolean): Promise<T | null> {
    const plugin = LSPPlugin.get(view);
    if (!plugin || !this.current(view) || view.composing) return null;
    const token = {}, doc = view.state.doc, head = view.state.selection.main.head;
    this.generation.set(view, token); this.pending.add(view); this.language.lsp.sync();
    try {
      const result = await this.language.lsp.request<unknown, T>(method, {
        textDocument: { uri: plugin.uri }, position: plugin.toPosition(pos),
        ...(method.endsWith("signatureHelp") ? { context: { triggerKind: 1, isRetrigger: false } } : {}),
      });
      return this.generation.get(view) === token && this.current(view) && view.state.doc === doc
        && view.state.selection.main.head === head ? result : null;
    } catch (error) {
      if (explicit && this.generation.get(view) === token && this.current(view))
        this.language.status(error instanceof Error ? error.message : "代码提示暂不可读，请重试");
      return null;
    } finally {
      if (this.generation.get(view) === token) this.pending.delete(view);
    }
  }
  async showType(view: EditorView) {
    if (!this.typeReady) return;
    const pos = view.state.selection.main.head;
    const value = await this.read<Hover>(view, pos, "textDocument/hover", true);
    if (value?.contents.value) view.dispatch({ effects: [closeHoverTooltips, this.update.of({ kind: "type", value, pos })] });
  }
  async showParameters(view: EditorView, explicit = true) {
    if (!this.parametersReady) return;
    const pos = view.state.selection.main.head;
    const value = await this.read<Parameters>(view, pos, "textDocument/signatureHelp", explicit);
    if (value?.signatures.length) view.dispatch({ effects: [closeHoverTooltips, this.update.of({ kind: "parameters", value, pos,
      index: Math.min(value.activeSignature || 0, value.signatures.length - 1) })] });
  }
  close(view: EditorView) {
    const active = this.pending.has(view) || !!view.state.field(this.field, false) || hasHoverTooltips(view.state);
    this.invalidate(view);
    if (active) view.dispatch({ effects: [this.update.of(null), closeHoverTooltips] });
    return active;
  }
  private tooltip(hint: Hint): Tooltip {
    return { pos: hint.pos, above: true, create: view => {
      const dom = document.createElement("div"); dom.className = "cm-project-code-hint";
      dom.setAttribute("role", "tooltip"); dom.setAttribute("aria-label", hint.kind === "type" ? "代码类型说明" : "函数参数提示");
      const header = dom.appendChild(document.createElement("div")); header.className = "cm-project-hint-head";
      const title = header.appendChild(document.createElement("strong")); title.textContent = hint.kind === "type" ? "类型说明" : "参数提示";
      const addText = (text: string, className: string) => { const node = dom.appendChild(document.createElement("div")); node.className = className; node.textContent = text; return node; };
      if (hint.kind === "type") addText(hint.value.contents.value, "cm-project-hint-doc");
      else {
        const { value, index } = hint, signature = value.signatures[index]!;
        if (value.signatures.length > 1) {
          const count = header.appendChild(document.createElement("small")); count.textContent = `${index + 1}/${value.signatures.length}`;
          for (const [label, step] of [["上一个签名", -1], ["下一个签名", 1]] as const) {
            const button = header.appendChild(document.createElement("button")); button.type = "button"; button.textContent = step === -1 ? "↑" : "↓";
            button.setAttribute("aria-label", label); button.disabled = index + step < 0 || index + step >= value.signatures.length;
            button.onmousedown = event => event.preventDefault();
            button.onclick = () => { view.dispatch({ effects: this.update.of({ ...hint, index: index + step }) }); view.focus(); };
          }
        }
        const param = signature.parameters?.[signature.activeParameter ?? value.activeParameter ?? -1];
        const code = addText("", "cm-project-hint-signature");
        if (param) {
          const [from, to] = param.label; code.append(document.createTextNode(signature.label.slice(0, from)));
          const mark = code.appendChild(document.createElement("strong")); mark.className = "cm-lsp-active-parameter";
          mark.textContent = signature.label.slice(from, to); code.append(document.createTextNode(signature.label.slice(to)));
        } else code.textContent = signature.label;
        if (param?.documentation) addText(param.documentation, "cm-project-hint-doc");
        if (signature.documentation) addText(signature.documentation, "cm-project-hint-doc");
      }
      const close = header.appendChild(document.createElement("button")); close.type = "button"; close.textContent = "×";
      close.setAttribute("aria-label", "收起代码提示"); close.onmousedown = event => event.preventDefault(); close.onclick = () => { this.close(view); view.focus(); };
      return { dom };
    } };
  }
  extension(): Extension {
    const hints = this;
    return [this.field, hoverTooltip(async (view, pos) => {
      if (!hints.typeReady || view.state.field(hints.field)) return null;
      const value = await hints.read<Hover>(view, pos, "textDocument/hover", false);
      return value?.contents.value ? hints.tooltip({ kind: "type", value, pos }) : null;
    }, { hoverTime: 450, hideOn: transaction => transaction.docChanged || !!transaction.selection }),
    ViewPlugin.fromClass(class {
      timer?: ReturnType<typeof setTimeout>;
      parameterIntent?: object;
      constructor(readonly view: EditorView) {}
      update(update: import("@codemirror/view").ViewUpdate) {
        const ownsFocus = () => update.view.dom.contains(update.view.dom.ownerDocument.activeElement);
        if (update.focusChanged && !update.view.hasFocus && !ownsFocus()) {
          clearTimeout(this.timer); this.parameterIntent = undefined; hints.invalidate(update.view);
          queueMicrotask(() => { if (hints.current(update.view) && !update.view.hasFocus && !ownsFocus()) hints.close(update.view); });
        }
        if (!update.docChanged && !update.selectionSet) return;
        const pending = this.parameterIntent !== undefined && this.parameterIntent === hints.generation.get(this.view);
        hints.invalidate(update.view); clearTimeout(this.timer);
        this.parameterIntent = undefined;
        if (!update.view.hasFocus || update.view.composing) return;
        const active = update.startState.field(hints.field)?.kind === "parameters";
        let trigger = false;
        if (update.transactions.some(transaction => transaction.isUserEvent("input.type"))) {
          const characters = hints.language.lsp.serverCapabilities?.signatureHelpProvider?.triggerCharacters || [];
          update.changes.iterChanges((_a, _b, _c, _d, inserted) => { if (characters.some(char => inserted.toString().includes(char))) trigger = true; });
        }
        const token = hints.generation.get(this.view);
        if (active || trigger || pending) {
          this.parameterIntent = token;
          this.timer = setTimeout(() => {
            this.parameterIntent = undefined; this.timer = undefined;
            if (hints.generation.get(this.view) === token && hints.current(this.view) && this.view.hasFocus) {
              const reading = hints.showParameters(this.view, false), request = hints.generation.get(this.view);
              this.parameterIntent = request;
              void reading.finally(() => { if (this.parameterIntent === request) this.parameterIntent = undefined; });
            }
          }, 180);
        }
      }
      destroy() { clearTimeout(this.timer); hints.invalidate(this.view); }
    })];
  }
}
