/** Memory only; a new connection never inherits another connection's content. */
export function connectionRecords<T>() {
  const connections = new WeakMap<object, Map<string | undefined, Map<string, T>>>();
  return (client: object) => {
    let scopes = connections.get(client);
    if (!scopes) { scopes = new Map(); connections.set(client, scopes); }
    const scope = (client as { draftScope?: () => string | undefined }).draftScope?.();
    let records = scopes.get(scope);
    if (!records) { records = new Map(); scopes.set(scope, records); }
    return records;
  };
}

/** Live connections own their drafts; weak entries only bridge reconnects in this tab. */
export function scopedComposerRecords<T extends object>() {
  const isolated = connectionRecords<T>();
  const shared = new Map<string, WeakRef<T>>();
  return (client: object) => {
    const scope = (client as { draftScope?: () => string | undefined }).draftScope?.();
    const local = isolated(client);
    if (!scope) return local;
    const lookup = (key: string) => JSON.stringify([scope, key]);
    const read = (key: string) => {
      const record = local.get(key) || shared.get(lookup(key))?.deref();
      if (record) local.set(key, record);
      return record;
    };
    return {
      has: (key: string) => !!read(key),
      get: read,
      set: (key: string, value: T) => {
        local.set(key, value);
        if (shared.size > 256) for (const [id, ref] of shared) if (!ref.deref()) shared.delete(id);
        shared.set(lookup(key), new WeakRef(value));
      },
    };
  };
}

/** Bound display snapshots, never unsent drafts or unconfirmed write receipts. */
export function rememberConversation<T>(records: Map<string, T>, key: string, value: T, limit = 24) {
  records.delete(key);
  records.set(key, value);
  while (records.size > limit) records.delete(records.keys().next().value!);
}
