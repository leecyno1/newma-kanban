const DEFAULT_KANBAN_URL = 'http://127.0.0.1:18989/mod-runtime/workflow-center/'

/** Shared runtime location. It selects a page, never grants Agent permissions. */
export function normalizeKanbanUrl(value) {
  if (!value) return ''
  const url = URL.parse(String(value).trim())
  if (!url || url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.search || url.hash) {
    throw new Error('请填写不含查询参数的本机 Kanban 地址')
  }
  return url.href
}

export function dshKanbanFrameUrl(value, parentOrigin, tryDefault) {
  if (value || !tryDefault) return kanbanFrameUrl(value, 'dsh', parentOrigin)
  // On remote or same-origin DSH, keep the existing legacy entry available.
  try { return kanbanFrameUrl(DEFAULT_KANBAN_URL, 'dsh', parentOrigin) }
  catch { return '' }
}

/** Builds the embedded board URL without forwarding host tokens or messages. */
export function kanbanFrameUrl(value, host, parentOrigin) {
  const normalized = normalizeKanbanUrl(value)
  if (!normalized) return ''
  if (!['dsh', 'hermes-webui', 'hermes-desktop', 'codex', 'claude'].includes(host)) throw new Error('未知宿主')
  const parent = new URL(parentOrigin)
  const desktop = host === 'dsh' && parentOrigin === 'dsh-app://app'
  if (!desktop && (!['http:', 'https:'].includes(parent.protocol) || parent.origin !== parentOrigin
      || !['127.0.0.1', 'localhost', '[::1]'].includes(parent.hostname)
      || parent.origin === new URL(normalized).origin)) throw new Error('宿主需使用 DSH 桌面或不同端口的本机地址')
  const url = new URL(normalized)
  url.search = new URLSearchParams({ workspace: 'sessions', source: 'local', host, parentOrigin }).toString()
  return url.href
}
