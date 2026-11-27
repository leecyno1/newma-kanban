import { afterEach, expect, it, vi } from "vitest";
import { createLocalSessionClient, type ProjectDocument } from "./local-session-client";

afterEach(() => vi.unstubAllGlobals());

it("binds original-project reads, search and explicit save to the same target and connection", async () => {
  const document: ProjectDocument = { targetId: "original /中文", path: "src/a b.ts", modified: "baseline:24", text: "original\n",
    size: 9, editable: true, newline: "lf", bom: false, note: "" };
  const fetch = vi.fn(async (path: string) => ({ ok: true, json: async () => path === "/api/local-session-connection" ? { token: "synthetic-token" } : document }));
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } });
  const client = createLocalSessionClient(), controller = new AbortController(), id = "card/a";
  await client.connect();
  await client.sourceProjectFiles(id, "a b", controller.signal, document.targetId);
  await client.searchSourceProjectContent(id, "value", true, controller.signal, document.targetId);
  await expect(client.sourceProjectDocument(id, document.targetId, document.path, controller.signal)).resolves.toEqual(document);
  await expect(client.saveSourceProjectDocument(id, document, "new draft\n")).resolves.toEqual(document);
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [path, options] of fetch.mock.calls.slice(1) as unknown as [string, RequestInit][]) {
    expect(path).toContain("/tasks/card%2Fa/source-project-");
    expect(options.headers).toEqual(expect.objectContaining({ "X-Local-Session-Token": "synthetic-token" }));
    expect(options.cache).toBe("no-store"); expect(options.credentials).toBe("same-origin");
    if (options.method !== "PUT") {
      expect(new URL(path, "http://127.0.0.1").searchParams.get("expectedTargetId")).toBe(document.targetId);
      expect(options.signal).toBe(controller.signal);
    } else expect(JSON.parse(options.body as string)).toEqual({ targetId: document.targetId, path: document.path,
      modified: document.modified, text: "new draft\n", confirm: true });
  }
});

it("opens source code analysis only on the bound source route and sends its token in the first frame", async () => {
  const sockets: Socket[] = [];
  class Socket extends EventTarget {
    sent: string[] = [];
    constructor(readonly url: URL) { super(); sockets.push(this); }
    send(message: string) { this.sent.push(message); }
  }
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1", origin: "http://127.0.0.1:18989" } });
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ token: "synthetic-token" }) }));
  vi.stubGlobal("fetch", fetch);
  const client = createLocalSessionClient(); await client.connect();
  const source = client.languageSocket("card/a", "原工程 /a", true);
  client.languageSocket("managed/a", "sample");
  expect(sockets[0]!.url.pathname).toBe("/api/local-sessions/tasks/card%2Fa/source-project-language");
  expect(sockets[0]!.url.searchParams.get("targetId")).toBe("原工程 /a");
  expect(sockets[0]!.url.protocol).toBe("ws:");
  expect(sockets[1]!.url.pathname).toBe("/api/local-sessions/tasks/managed%2Fa/project-language");
  for (const socket of sockets) { expect(socket.url.href).not.toContain("synthetic-token"); expect(socket.sent).toEqual([]); }
  source.dispatchEvent(new Event("open"));
  expect(sockets[0]!.sent.map(raw => JSON.parse(raw))).toEqual([{ type: "auth", token: "synthetic-token" }]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("keeps source file creation and versioned rename on the explicit original-project routes", async () => {
  const document: ProjectDocument = { targetId: "original", path: "src/a b.ts", modified: "original:2", text: "keep\n",
    size: 5, editable: true, newline: "lf", bom: false, note: "" };
  const fetch = vi.fn(async (path: string) => ({ ok: true, json: async () => path === "/api/local-session-connection" ? { token: "synthetic-token" } : document }));
  vi.stubGlobal("fetch", fetch); vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } });
  const client = createLocalSessionClient(); await client.connect();
  await client.createSourceProjectDocument("source/a", document.targetId, document.path);
  await client.renameSourceProjectDocument("source/a", document, "src/renamed.ts");
  expect(fetch).toHaveBeenCalledTimes(3);
  const requests = fetch.mock.calls.slice(1) as unknown as [string, RequestInit][];
  expect(requests.map(([path]) => path)).toEqual(["/api/local-sessions/tasks/source%2Fa/source-project-document",
    "/api/local-sessions/tasks/source%2Fa/source-project-document/rename"]);
  expect(requests.map(([, options]) => JSON.parse(options.body as string))).toEqual([
    { targetId: "original", path: document.path, confirm: true },
    { targetId: "original", path: document.path, modified: document.modified, destination: "src/renamed.ts", confirm: true },
  ]);
  for (const [, options] of requests) {
    expect(options.method).toBe("POST");
    expect(options.headers).toEqual(expect.objectContaining({ "X-Local-Session-Token": "synthetic-token" }));
    expect(options.cache).toBe("no-store"); expect(options.credentials).toBe("same-origin");
  }
});
