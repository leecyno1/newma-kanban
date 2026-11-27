type ScopedClient = { draftScope?: () => string | undefined };
const prefix = "newma.kanban.composer.v1:";

/** This tab only. The public DB identity is not an auth token or a filesystem path. */
export function composerStorage(client: object, kind: string, id?: string) {
  const scope = (client as ScopedClient).draftScope?.();
  const key = scope && id ? prefix + JSON.stringify([scope, kind, id]) : undefined;
  return {
    scope,
    enabled: !!key,
    read<T>(): { value?: T; error?: string } {
      if (!key) return {};
      try {
        const raw = window.sessionStorage.getItem(key);
        if (!raw) return {};
        const stored = JSON.parse(raw);
        if (!stored || stored.version !== 1 || !stored.value || typeof stored.value !== "object") throw Error();
        return { value: stored.value as T };
      } catch { return { error: "本标签页草稿无法恢复，请先核验上次投递记录" }; }
    },
    save(value: unknown): string {
      if (!key) return "";
      try {
        if (value === undefined) window.sessionStorage.removeItem(key);
        else window.sessionStorage.setItem(key, JSON.stringify({ version: 1, value }));
        return "";
      } catch { return "浏览器未能保存草稿；刷新前请复制当前输入"; }
    },
  };
}
