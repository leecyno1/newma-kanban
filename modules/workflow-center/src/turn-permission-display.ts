type PermissionView = { read: string[]; write: string[]; network: boolean };

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function keysWithin(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every(key => allowed.includes(key));
}

/** Never summarize a permission profile unless every granted field is understood. */
export function turnPermissionView(raw: string): PermissionView | undefined {
  if (!raw || raw.length > 10000) return;
  try {
    const profile: unknown = JSON.parse(raw);
    if (!object(profile) || !keysWithin(profile, ["network", "fileSystem"])) return;
    const network = profile.network;
    if (network != null && (!object(network) || !keysWithin(network, ["enabled"]) || network.enabled !== true)) return;
    const files = profile.fileSystem;
    if (!object(files) || !keysWithin(files, ["read", "write", "entries"]) || !Array.isArray(files.entries) || !files.entries.length || files.entries.length > 16) return;
    const result: PermissionView = { read: [], write: [], network: network != null };
    for (const entry of files.entries) {
      if (!object(entry) || !keysWithin(entry, ["path", "access"]) || (entry.access !== "read" && entry.access !== "write")) return;
      const path = entry.path;
      if (!object(path) || !keysWithin(path, ["type", "path"]) || path.type !== "path" || typeof path.path !== "string"
          || !path.path.startsWith("/") || [...path.path].length > 512 || /\p{C}/u.test(path.path)) return;
      result[entry.access].push(path.path);
    }
    for (const access of ["read", "write"] as const) {
      const legacy = files[access];
      if (legacy != null) {
        if (!Array.isArray(legacy) || legacy.some(path => typeof path !== "string")) return;
        const paths = new Set(result[access]);
        if (new Set(legacy).size !== paths.size || legacy.some(path => !paths.has(path))) return;
      }
    }
    return result;
  } catch { return; }
}
