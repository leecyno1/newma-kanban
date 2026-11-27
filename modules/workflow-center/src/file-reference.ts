export function isImageReference(href: string) {
  let path: string;
  try { path = decodeURIComponent(href); } catch { return false; }
  if (path.startsWith("file:")) {
    try {
      const url = new URL(href);
      if (url.hostname && url.hostname !== "localhost" || url.search || url.hash) return false;
      path = decodeURIComponent(url.pathname);
    } catch { return false; }
  }
  return !path.startsWith("//") && !/^[a-z][a-z\d+.-]*:/i.test(path) && !/[?#\x00-\x1f]/.test(path)
    && /\.(?:png|jpe?g|gif|webp)$/i.test(path);
}

export function isArtifactReference(href: string) {
  let path: string;
  try { path = decodeURIComponent(href); } catch { return false; }
  if (path.startsWith("file:")) {
    try {
      const url = new URL(href);
      if (url.hostname && url.hostname !== "localhost" || url.search || url.hash) return false;
      path = decodeURIComponent(url.pathname);
    } catch { return false; }
  }
  return !path.startsWith("//") && !/^[a-z][a-z\d+.-]*:/i.test(path) && !/[?#\x00-\x1f]/.test(path)
    && /\.(?:pdf|pptx|docx|xlsx)$/i.test(path);
}

// Inline code is literal, not a Markdown URL. Do not mistake shell snippets for paths.
export function inlineFileReference(text: string) {
  if (text !== text.trim() || /[\r\n]/.test(text) || /\s/.test(text) && !/^(?:\/|\.\.?\/|file:\/\/)/.test(text)) return;
  if (text.startsWith("file:")) {
    try {
      const url = new URL(text);
      if (url.hostname && url.hostname !== "localhost" || url.search) return;
      text = decodeURIComponent(url.pathname) + url.hash;
    } catch { return; }
  }
  // Native review text also uses file.ts:12-15; the existing reader accepts #L ranges.
  const reference = text.replace(/:(\d+)-(\d+)$/, "#L$1-L$2");
  return isFileReference(encodeURIComponent(reference)) ? reference : undefined;
}

// Classification only: actual path/ownership checks remain on the server.
export function isFileReference(href: string) {
  if (isImageReference(href) || isArtifactReference(href)) return true;
  let path: string;
  try { path = decodeURIComponent(href); } catch { return false; }
  if (path.startsWith("file:")) return true;
  if (path.startsWith("//") || path.startsWith("#")) return false;
  path = path.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/, "");
  if (/^[a-z][a-z\d+.-]*:/i.test(path) || /[?#]/.test(path)) return false;
  return /\.(?:txt|md|csv|jsonl?|ya?ml|toml|xml|html|css|[jt]sx?|py|sh|sql|rs|go|java|c|h|cpp|log)$/i.test(path);
}
