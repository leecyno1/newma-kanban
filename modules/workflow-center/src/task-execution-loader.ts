type Execution = typeof import("./TaskExecution")["TaskExecution"];
let prepared: Execution | undefined;
let pending: Promise<Execution> | undefined;

/** Code only: no task history, configuration reads or CLI startup. */
export function loadTaskExecution() {
  if (!pending) {
    if (prepared) return Promise.resolve(prepared);
    const download = new Promise<Execution>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error("任务工具加载超时")), 15_000);
      // A late download may prepare a retry, but cannot revive a failed view.
      void import("./TaskExecution").then(module => {
        clearTimeout(deadline); prepared = module.TaskExecution; resolve(prepared);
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
export const preparedTaskExecution = () => prepared;
