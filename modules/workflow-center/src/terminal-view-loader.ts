type View = typeof import("./TerminalView")["default"];
let prepared: View | undefined;
let pending: Promise<View> | undefined;

/** Code only: preparing the renderer never connects to or starts a terminal. */
export function loadTerminalView() {
  if (!pending) {
    if (prepared) return Promise.resolve(prepared);
    const download = new Promise<View>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("终端界面加载超时")), 15_000);
      // Late code may prepare an explicit retry, never revive a failed view.
      void import("./TerminalView").then(module => {
        clearTimeout(deadline); prepared = module.default; resolve(prepared);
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
export const preparedTerminalView = () => prepared;
