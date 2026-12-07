// The exact persisted ID is first. Older DSH boards used the native ID without its database/profile.
export function dshMarkKeys(tool, key) {
  if (typeof key !== 'string' || !key.startsWith(tool + ':')) return []
  const scoped = /^(?:opencode:store-[a-f0-9]{64}|codex:profile-[a-f0-9]{24}):(.+)$/.exec(key)
  if (scoped) return [key, tool + ':' + scoped[1]]
  return key.startsWith('opencode:store-') || key.startsWith('codex:profile-') ? [] : [key]
}
