type Content = typeof import("./TaskConversationContent")["TaskConversationContent"];
type Loaded = { default: Content };
let prepared: Content | undefined;
let pending: Promise<Loaded> | undefined;

/** Code only. Loading the UI must never read sessions or start a CLI. */
export function loadConversationSurface() {
  if (!pending) {
    const download = new Promise<Loaded>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("对话界面加载超时")), 15_000);
      // Dynamic imports cannot be cancelled. Late code may warm the cache, but
      // an expired attempt stays rejected and cannot mount a closed card.
      void import("./TaskConversationContent").then(module => {
        clearTimeout(deadline);
        prepared = module.TaskConversationContent;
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
export const preparedConversationSurface = () => prepared;
