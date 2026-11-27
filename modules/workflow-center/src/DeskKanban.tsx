import { useEffect, useRef, useState, type ReactNode } from "react";
import { connectModHost, MOD_SDK_VERSION } from "@newma-desk/mod-sdk";
import "./desk-kanban.css";

/** Deployment configuration, not a query-supplied URL or an execution grant. */
export function deskKanbanUrl(origin: string | undefined, href = window.location.href) {
  if (!origin) return;
  try {
    const page = new URL(href), target = new URL(origin);
    const local = (name: string) => ["127.0.0.1", "localhost", "[::1]"].includes(name);
    if (!local(page.hostname) || !local(target.hostname) || !["http:", "https:"].includes(target.protocol)
      || target.origin !== origin || target.origin === page.origin) return;
    const url = new URL("/mod-runtime/workflow-center/", target);
    url.search = new URLSearchParams({ workspace: "sessions", source: "local", host: "desk", parentOrigin: page.origin }).toString();
    return url.toString();
  } catch { return; }
}

export function DeskKanban({ url, cloud }: { url: string; cloud: ReactNode }) {
  const [local, setLocal] = useState(true);
  const [ready, setReady] = useState(false);
  const [delayed, setDelayed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const frame = useRef<HTMLIFrameElement>(null);
  const origin = new URL(url).origin;
  useEffect(() => {
    if (!local) return;
    let disposed = false;
    let close: (() => void) | undefined;
    void connectModHost({ modId: "workflow-sessions", parentOrigin: import.meta.env.VITE_PARENT_ORIGIN || "http://127.0.0.1:5888",
      sdkVersion: MOD_SDK_VERSION, capabilities: ["context", "theme"] }).then(host => {
      if (disposed) { host.close(); return; }
      const unsubscribe = host.embedded ? host.subscribe(config => setTheme(config.environment.theme)) : undefined;
      if (host.embedded) {
        setTheme(host.config.environment.theme);
        const context = { view: { id: "workflow-sessions", title: "newma看板" }, visibleBlocks: [{ id: "local-kanban", type: "kanban", title: "newma看板" }],
          selection: {}, filters: {}, data: { source: "local-connector", executionOwner: "original-agent", contentAvailable: false }, actions: [], tasks: [] };
        host.setContextProvider(() => context);
        host.publishContext(context);
      }
      close = () => { unsubscribe?.(); host.close(); };
    }).catch(() => { /* Catalog reads use the bound local frame, never host credentials. */ });
    return () => { disposed = true; close?.(); };
  }, [local]);
  useEffect(() => {
    setReady(false); setDelayed(false);
    const timer = window.setTimeout(() => setDelayed(true), 15000);
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin
        || event.data?.protocol !== "kanban:host:v1" || event.data?.type !== "ready" || event.data?.host !== "desk") return;
      setReady(true); setDelayed(false); window.clearTimeout(timer);
    };
    window.addEventListener("message", receive);
    return () => { window.clearTimeout(timer); window.removeEventListener("message", receive); };
  }, [url, origin, attempt]);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage({ protocol: "kanban:host:v1", type: "appearance", theme }, origin);
  }, [ready, theme, origin]);
  return <div className="desk-kanban">
    <nav className="desk-kanban-nav" aria-label="看板来源">
      <button type="button" aria-pressed={local} onClick={() => setLocal(true)}>本机</button>
      <button type="button" aria-pressed={!local} onClick={() => setLocal(false)}>云端</button>
    </nav>
    <section className="desk-kanban-local" hidden={!local}>
      {!ready && <div className="desk-kanban-status">
        <p role="status">{delayed ? "本机看板连接超时，请检查本机服务。" : "正在打开看板…"}</p>
        {delayed && <button type="button" onClick={() => {
          setDelayed(false);
          setAttempt(value => value + 1);
        }}>重试</button>}
      </div>}
      <iframe key={attempt} ref={frame} hidden={!ready} src={url} title="newma看板" onLoad={() => {
        frame.current?.contentWindow?.postMessage({ protocol: "kanban:host:v1", type: "probe" }, origin);
      }} />
    </section>
    {!local && cloud}
  </div>;
}
