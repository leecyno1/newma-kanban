import { version as boardVersion } from "../package.json";
export const KANBAN_HOSTS = {
  desk: "Desk",
  dsh: "DSH", "hermes-webui": "Hermes WebUI", "hermes-desktop": "Hermes Desktop",
  codex: "Codex", claude: "Claude Code",
} as const;
type Host = keyof typeof KANBAN_HOSTS;
const loopback = (hostname: string) => ["127.0.0.1", "localhost", "[::1]"].includes(hostname);

/** Presentation identity only. Host selection never enables replies or tools. */
export function kanbanHost(href: string) {
  const url = new URL(href), host = url.searchParams.get("host") as Host;
  if (!Object.hasOwn(KANBAN_HOSTS, host) || !loopback(url.hostname)) return;
  try {
    const origin = url.searchParams.get("parentOrigin") || "", parent = new URL(origin);
    const desktop = host === "dsh" && origin === "dsh-app://app";
    if (!desktop && (!["http:", "https:"].includes(parent.protocol) || !loopback(parent.hostname)
      || parent.origin !== origin || parent.origin === url.origin)) return;
    return { host, parentOrigin: origin, label: KANBAN_HOSTS[host] };
  } catch { return; }
}

/** A theme/ready channel; session operations remain on the original local API. */
export function connectKanbanAppearance(onHostReady?: () => void, onHostProbe?: () => void) {
  const identity = kanbanHost(window.location.href);
  if (!identity || window.parent === window) return;
  const root = document.documentElement;
  const previousHost = root.getAttribute("data-kanban-host"), previousTheme = root.getAttribute("data-theme");
  root.setAttribute("data-kanban-host", identity.host);
  const ready = () => window.parent.postMessage({ protocol: "kanban:host:v1", type: "ready", host: identity.host,
    ...(identity.host === "dsh" ? { board: { version: boardVersion, attentionSummary: true } } : {}) }, identity.parentOrigin);
  let acknowledged = false;
  const acknowledge = () => {
    if (acknowledged) return;
    acknowledged = true;
    onHostReady?.();
  };
  const receive = (event: MessageEvent) => {
    if (event.source !== window.parent || event.origin !== identity.parentOrigin
      || event.data?.protocol !== "kanban:host:v1") return;
    if (event.data.type === "probe") {
      ready();
      if (acknowledged) onHostProbe?.(); else acknowledge();
    }
    else if (event.data.type === "appearance" && ["light", "dark"].includes(event.data.theme)) {
      root.setAttribute("data-theme", event.data.theme);
      acknowledge();
    }
  };
  window.addEventListener("message", receive); ready();
  return () => {
    window.removeEventListener("message", receive);
    if (previousHost === null) root.removeAttribute("data-kanban-host"); else root.setAttribute("data-kanban-host", previousHost);
    if (previousTheme === null) root.removeAttribute("data-theme"); else root.setAttribute("data-theme", previousTheme);
  };
}
