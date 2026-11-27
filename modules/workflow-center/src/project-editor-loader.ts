type Editor = typeof import("./ProjectEditor")["ProjectEditor"];
let prepared: Editor | undefined;
let pending: Promise<Editor> | undefined;

/** Download code only; never read files, start a CLI or save a draft. */
export function loadProjectEditor() {
  if (!pending) {
    const download = new Promise<Editor>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("工程编辑器加载超时")), 15_000);
      void import("./ProjectEditor").then(module => {
        clearTimeout(deadline); prepared = module.ProjectEditor; resolve(prepared);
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
export const preparedProjectEditor = () => prepared;
