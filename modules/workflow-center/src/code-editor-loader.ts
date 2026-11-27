type Editor = typeof import("./CodeEditor")["default"];
type Loaded = { default: Editor };
let prepared: Editor | undefined;
let pending: Promise<Loaded> | undefined;

/** Code only. Retrying the editor must never reload or save its document. */
export function loadCodeEditor() {
  if (!pending) {
    const download = new Promise<Loaded>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("代码编辑器加载超时")), 15_000);
      // A late import may prepare code for an explicit retry, but cannot turn
      // a failed view into a new editor or replace its retained draft.
      void import("./CodeEditor").then(module => {
        clearTimeout(deadline); prepared = module.default;
        resolve({ default: prepared });
      }, error => { clearTimeout(deadline); reject(error); });
    });
    const current = download.catch(error => {
      if (pending === current) pending = undefined;
      throw error;
    });
    pending = current;
  }
  return pending;
}
export const preparedCodeEditor = () => prepared;
