type NativeTerminal = typeof import("./NativeAgentTerminal")["NativeAgentTerminal"];
let prepared: NativeTerminal | undefined;
let pending: Promise<NativeTerminal> | undefined;

/** Code only; loading this module does not inspect or start a CLI session. */
export function loadNativeTerminal() {
  if (!pending) {
    if (prepared) return Promise.resolve(prepared);
    const download = new Promise<NativeTerminal>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("原生 CLI 界面加载超时")), 15_000);
      // Loading code never owns the CLI. Late code only warms explicit retries.
      void import("./NativeAgentTerminal").then(module => {
        clearTimeout(deadline); prepared = module.NativeAgentTerminal; resolve(prepared);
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
export const preparedNativeTerminal = () => prepared;
