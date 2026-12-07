import { afterEach, describe, expect, it, vi } from "vitest";
import { createLocalSessionClient, matchesOpenCodeReceipt, filterLocalSessions, LocalSessionError, type LocalSession, type ProjectDocument } from "./local-session-client";

afterEach(() => vi.unstubAllGlobals());

it("reads a child message body through its original card and run without starting a turn", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ messageId: '["turn","reply"]', text: "body" }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().readCodexChildText("card/one", "run/one", "item/one", "child/one", '["turn","reply"]', "text-ref", signal);
  const [address, options] = fetchMock.mock.calls[0]!, url = new URL(address, "http://localhost");
  expect(url.pathname).toBe("/api/local-sessions/tasks/card%2Fone/runs/run%2Fone/children/child%2Fone");
  expect(Object.fromEntries(url.searchParams)).toEqual({ itemId: "item/one", messageId: '["turn","reply"]', textCursor: "text-ref" });
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": "" } });
  expect(options.method).toBeUndefined();
});

it("reads an earlier child page using the same scoped, abortable GET", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ messages: [], hasMore: false }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal, cursor = '{"page":"opaque?x=&中","before":null}';
  await createLocalSessionClient().readCodexChild("card/one", "run/one", "item/one", "child/one", signal, cursor);
  const [address, options] = fetchMock.mock.calls[0]!, url = new URL(address, "http://localhost");
  expect(url.pathname).toBe("/api/local-sessions/tasks/card%2Fone/runs/run%2Fone/children/child%2Fone");
  expect(Object.fromEntries(url.searchParams)).toEqual({ itemId: "item/one", cursor });
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": "" } });
  expect(options.method).toBeUndefined();
});

it("reads CLI identity without changing execution options or sending a task", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ adapter: "codex-native" }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().executionConnectionInfo("codex/native", signal);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [address, options] = fetchMock.mock.calls[0]!;
  expect(address).toBe("/api/local-sessions/execution-options/adapters/codex%2Fnative/connection");
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": "" } });
  expect(options.method).toBeUndefined();
});

it("cancels only the selected run with an abortable HTTP wait", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "run/one", status: "cancelled" }) });
  vi.stubGlobal("fetch", fetchMock);
  const controller = new AbortController();
  await createLocalSessionClient().cancelRun("task/one", "run/one", controller.signal);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/task%2Fone/runs/run%2Fone/cancel");
  expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "POST", signal: controller.signal,
    body: JSON.stringify({ confirm: true }), cache: "no-store", credentials: "same-origin" });
});

it("reads a selected native message page through the existing authenticated task route", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ messageId: "msg_long", role: "assistant", text: "正文", nextCursor: null }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().sourceLiveMessageText("task/one", "msg_long", signal, "cursor_one");
  const [address, options] = fetchMock.mock.calls[0]!;
  const url = new URL(address, "http://localhost");
  expect(url.pathname).toBe("/api/local-sessions/tasks/task%2Fone/source-live/message-text");
  expect(Object.fromEntries(url.searchParams)).toEqual({ messageId: "msg_long", cursor: "cursor_one" });
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": "" } });
  expect(options.method).toBeUndefined();
});

it.each([false, true])("watches only one document through header-authenticated SSE (source=%s)", async source => {
  const response = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(': file-watch\n\nevent: changed\ndata: {}\n\nevent: unavailable\ndata: {}\n\n'));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
  const fetchMock = vi.fn().mockResolvedValue(response), changed = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await expect((source ? client.watchSourceProjectDocument : client.watchProjectDocument)(
    "task/one", "project/a", "src/中文 a.ts", "42:10", changed, signal)).rejects.toThrow("文件监测已停止");
  expect(changed).toHaveBeenCalledTimes(1); expect(fetchMock).toHaveBeenCalledTimes(1);
  const [address, init] = fetchMock.mock.calls[0]!;
  const url = new URL(address, "http://localhost");
  expect(url.pathname).toBe(`/api/local-sessions/tasks/task%2Fone/${source ? "source-project-document" : "project-document"}/events`);
  expect(Object.fromEntries(url.searchParams)).toEqual({ [source ? "expectedTargetId" : "targetId"]: "project/a", path: "src/中文 a.ts", modified: "42:10" });
  expect(init).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { Accept: "text/event-stream", "X-Local-Session-Token": "" } });
  expect(init.method).toBeUndefined();
});

it("reads directory pages through the original authenticated file routes, including an empty root path", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ directory: "", entries: [], total: 0, nextOffset: null }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.projectDirectory("task/one", "project/a", "", 100, signal);
  await client.sourceProjectDirectory("task/one", "project/a", "src/中文 a", 0, signal);
  const urls = fetchMock.mock.calls.map(([address]) => new URL(address, "http://localhost"));
  expect(urls[0]!.pathname).toBe("/api/local-sessions/tasks/task%2Fone/project-files");
  expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ targetId: "project/a", directory: "", offset: "100" });
  expect(urls[1]!.pathname).toBe("/api/local-sessions/tasks/task%2Fone/source-project-files");
  expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({ expectedTargetId: "project/a", directory: "src/中文 a", offset: "0" });
  for (const [, init] of fetchMock.mock.calls) { expect(init.method).toBeUndefined(); expect(init.signal).toBe(signal); expect(init.cache).toBe("no-store"); }
});

it("reads the selected task's branch catalog without performing a Git mutation", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ targetId: "project/a", branches: [] }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().projectBranches("task/one", "project/a", signal);
  const [address, options] = fetchMock.mock.calls[0]!;
  const url = new URL(address, "http://localhost");
  expect(url.pathname).toBe("/api/local-sessions/tasks/task%2Fone/project-branches");
  expect(Object.fromEntries(url.searchParams)).toEqual({ targetId: "project/a" });
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin" });
  expect(options.method).toBeUndefined();
});

it("attaches only requested recovery identities to the original watch handshake", () => {
  class Socket extends EventTarget {
    sent: string[] = [];
    constructor(public url: string) { super(); }
    send(value: string) { this.sent.push(value); }
  }
  vi.stubGlobal("window", { location: { origin: "http://127.0.0.1:1234" } });
  vi.stubGlobal("WebSocket", Socket);
  const client = createLocalSessionClient();
  const socket = client.codexWatchSocket("task/one", "codex:native", [{ turnId: "turn", itemId: "item", kind: "message" }]) as unknown as Socket;
  socket.dispatchEvent(new Event("open"));
  expect(new URL(socket.url).pathname).toBe("/api/local-sessions/tasks/task%2Fone/codex-live/stream");
  expect(JSON.parse(socket.sent[0]!)).toEqual({ token: "", sessionId: "codex:native", confirm: true,
    recover: [{ turnId: "turn", itemId: "item", kind: "message" }] });
});

it("reads artifacts only through the authenticated task reference endpoint", async () => {
  const blob = new Blob(["%PDF-1.4"], { type: "application/pdf" });
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, headers: new Headers({ "Content-Type": "application/pdf" }), blob: async () => blob });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  const result = await createLocalSessionClient().projectArtifactReference("task/one", "/project/报告.pdf", "run/one", signal, "original");
  expect(result).toBe(blob);
  const [address, options] = fetchMock.mock.calls[0]!;
  const url = new URL(address, "http://localhost");
  expect(url.pathname).toBe("/api/local-sessions/tasks/task%2Fone/project-artifact");
  expect(Object.fromEntries(url.searchParams)).toEqual({ reference: "/project/报告.pdf", runId: "run/one", expectedTargetId: "original" });
  expect(options).toMatchObject({ signal, cache: "no-store", credentials: "same-origin", headers: { "X-Local-Session-Token": "" } });
  fetchMock.mockResolvedValueOnce({ ok: true, headers: new Headers({ "Content-Type": "text/html" }) });
  await expect(createLocalSessionClient().projectArtifactReference("task", "report.pdf")).rejects.toThrow("不支持的成果文件格式");
});

it("keeps source Git mutations on original-project routes with explicit confirmation and exact snapshots", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ targetId: "project/a" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.changeSourceProjectIndex("task/one", "project/a", "src/中文 a.ts", "stage", "reviewed diff");
  await client.sourceProjectCommitPreview("task/one", "project/a", signal);
  await client.commitSourceProject("task/one", "project/a", { head: null, tree: "b".repeat(40), branch: "refs/heads/main" }, "Reviewed source");
  const urls = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost"));
  expect(urls.map(url => url.pathname)).toEqual(["/api/local-sessions/tasks/task%2Fone/source-project-index",
    "/api/local-sessions/tasks/task%2Fone/source-project-commit-preview", "/api/local-sessions/tasks/task%2Fone/source-project-commits"]);
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ targetId: "project/a", path: "src/中文 a.ts", action: "stage", expectedDiff: "reviewed diff", confirm: true });
  expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({ expectedTargetId: "project/a" });
  expect(fetchMock.mock.calls[1]![1].signal).toBe(signal);
  expect(JSON.parse(fetchMock.mock.calls[2]![1].body)).toEqual({ targetId: "project/a", expectedHead: null, expectedTree: "b".repeat(40), expectedBranch: "refs/heads/main", message: "Reviewed source", confirm: true });
});

it("changes only the reviewed card's native workspace permission, without starting a terminal", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ supported: true, terminal: null }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient();
  await client.setAgentTerminalWorkspaceAccess("card/one", 7, "/original/project with spaces", true);
  await client.setAgentTerminalWorkspaceAccess("card/one", 8, "/original/project with spaces", false);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("/api/local-sessions/tasks/card%2Fone/agent-terminal/workspace-access"));
  expect(fetchMock.mock.calls.map(([, init]) => [init.method, JSON.parse(init.body)])).toEqual([
    ["POST", { revision: 7, workspace: "/original/project with spaces", allow: true, confirm: true }],
    ["POST", { revision: 8, workspace: "/original/project with spaces", allow: false, confirm: true }],
  ]);
});

it("reads original session Git changes with filters and an expected project, without writes", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ targetId: "project/a" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.sourceProjectChanges("task/one", signal, { q: "src/中文", status: "staged", offset: 200 });
  await client.sourceProjectChange("task/one", "project/a", "src/a b.ts", "staged", signal);
  const urls = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost"));
  expect(urls[0]!.pathname).toBe("/api/local-sessions/tasks/task%2Fone/source-project-changes");
  expect(Object.fromEntries(urls[0]!.searchParams)).toEqual({ q: "src/中文", status: "staged", offset: "200" });
  expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({ expectedTargetId: "project/a", path: "src/a b.ts", stage: "staged" });
  expect(fetchMock.mock.calls.every(([, init]) => init.method === undefined && init.signal === signal)).toBe(true);
});

it("reads source Git history and commit diffs with their original project and pagination anchor", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ targetId: "project/a" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal, sha = "a".repeat(40);
  await client.sourceProjectHistory("task/one", "project/a", sha, 25, signal);
  await client.sourceProjectCommit("task/one", "project/a", sha, 200, signal);
  await client.sourceProjectCommitDiff("task/one", "project/a", sha, "src/中文 a.ts", signal);
  const urls = fetchMock.mock.calls.map(([url]) => new URL(url, "http://localhost"));
  expect(urls.map(url => url.pathname)).toEqual(["/api/local-sessions/tasks/task%2Fone/source-project-history",
    `/api/local-sessions/tasks/task%2Fone/source-project-commits/${sha}`, `/api/local-sessions/tasks/task%2Fone/source-project-commits/${sha}/diff`]);
  expect(urls.map(url => Object.fromEntries(url.searchParams))).toEqual([
    { expectedTargetId: "project/a", anchor: sha, offset: "25" }, { expectedTargetId: "project/a", offset: "200" },
    { expectedTargetId: "project/a", path: "src/中文 a.ts" }]);
  expect(fetchMock.mock.calls.every(([, init]) => init.method === undefined && init.signal === signal)).toBe(true);
});

it("uploads selected native files only to the current task, target and terminal", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "snapshot" }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal, file = new Blob(["SYNTHETIC"]) as File;
  Object.defineProperty(file, "name", { value: "a b.txt" });
  await createLocalSessionClient().uploadTerminalAttachment("task/one", "project/a", "term/one", file, signal);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/task%2Fone/terminals/term%2Fone/attachments?targetId=project%2Fa&name=a+b.txt");
  expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: "POST", body: file, signal,
    headers: { "Content-Type": "application/octet-stream" } });
});

it("cancels connection refresh without adopting a late token or conversation scope", async () => {
  let finish!: (value: object) => void;
  const fetchMock = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ token: "current-token", draftScope: "current-scope" }) })
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ sessions: [] }) });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), controller = new AbortController();
  await client.connect();
  const pending = client.connect(controller.signal);
  expect(fetchMock.mock.calls[1]![1].signal).toBe(controller.signal);
  controller.abort();
  finish({ ok: true, json: async () => ({ token: "late-token", draftScope: "late-scope", sourceLiveEnabled: true }) });
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(client.draftScope()).toBe("current-scope"); expect(client.sourceLiveConfigured()).toBe(false);
  await client.snapshot();
  expect(fetchMock.mock.calls[2]![1].headers["X-Local-Session-Token"]).toBe("current-token");
});

it('reads historical tool details and output pages from the selected source, with no write', async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ name: 'bash', status: 'completed', output: 'synthetic' }) });
  vi.stubGlobal('fetch', fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.historyToolDetail('claude:one', 'line:42', 'hist_one', signal, 'head', 'older');
  await client.sourceHistoryToolDetail('card/one', 'line:42', 'hist_fixed', signal);
  expect(fetchMock.mock.calls[0]![0]).toBe('/api/local-sessions/claude%3Aone/tool-detail?messageId=line%3A42&partId=hist_one&window=head&cursor=older');
  expect(fetchMock.mock.calls[1]![0]).toBe('/api/local-sessions/tasks/card%2Fone/source-history/tool-detail?messageId=line%3A42&partId=hist_fixed&window=tail');
  expect(fetchMock.mock.calls.every(([, init]) => init.method === undefined && init.signal === signal)).toBe(true);
});

it("accepts source change notices only for the selected card and keeps its token in the header", async () => {
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: change\ndata: {"taskId":"card/one"}\n\n'));
  } });
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "local-token", sourceLiveEnabled: true }) })
    .mockResolvedValueOnce(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), controller = new AbortController(), receive = vi.fn(() => controller.abort());
  await client.connect();
  await client.watchSourceLive("card/one", receive, controller.signal);
  expect(receive).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Fone/source-live/events");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("local-token");
});

it("rejects a source change for another card", async () => {
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: change\ndata: {"taskId":"other"}\n\n')); output.close();
  } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(stream, { headers: { "Content-Type": "text/event-stream" } })));
  const receive = vi.fn();
  await expect(createLocalSessionClient().watchSourceLive("selected", receive, new AbortController().signal)).rejects.toThrow("不一致");
  expect(receive).not.toHaveBeenCalled();
});

it("acknowledges only the selected card's uncertain question with explicit confirmation", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "acknowledged", sessionId: "ses_1", operation: "question", targetId: "que_1" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().sourceLiveAcknowledge("card/1", 4, "question", "que_1");
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2F1/source-live/unknown/question/que_1/acknowledge");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision: 4, confirm: true });
});

it("answers only the selected card's original question with its reviewed snapshot", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "delivered", sessionId: "ses_1", questionId: "que_1" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().sourceLiveQuestion("card/1", 4, "que_1", "request-123", [["A"]], false, "a".repeat(64));
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2F1/source-live/questions/que_1");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision: 4, requestId: "request-123", answers: [["A"]], reject: false, reviewToken: "a".repeat(64), confirm: true });
});

it("submits one reviewed original approval for the selected card only", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "unconfirmed", sessionId: "ses_1", permissionId: "per_1" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().sourceLivePermission("card/1", 4, "per_1", "request-123", "reject", "a".repeat(64));
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2F1/source-live/permissions/per_1");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision: 4, requestId: "request-123", decision: "reject", reviewToken: "a".repeat(64), confirm: true });
});

it("sends and checks an original OpenCode message by task and stable request, not client native identity", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "unconfirmed", sessionId: "ses_one", messageId: "msg_one" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient();
  await client.sourceLiveSend("card/one", 3, "request-123", "继续", "");
  await client.sourceLiveReconcile("card/one", "request-123");
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Fone/source-live/messages");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ revision: 3, requestId: "request-123", text: "继续", model: "", confirm: true });
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Fone/source-live/messages/request-123");
  expect(fetchMock.mock.calls[1]![1].method).toBeUndefined();
});

it("reports configured original OpenCode and reads only the selected card without writing", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "local-token", sourceLiveEnabled: true }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "idle", messages: [], permissions: [], pendingQuestions: 0 }) });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient();
  expect(client.sourceLiveConfigured()).toBe(false);
  await client.connect();
  expect(client.sourceLiveConfigured()).toBe(true);
  const signal = new AbortController().signal;
  await client.sourceLiveView("card/one", signal);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Fone/source-live");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("local-token");
  expect(fetchMock.mock.calls[1]![1].method).toBeUndefined();
  expect(fetchMock.mock.calls[1]![1].signal).toBe(signal);
  fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ supported: true, models: [], note: "" }) });
  await client.sourceLiveModels("card/one", signal);
  expect(fetchMock.mock.calls[2]![0]).toBe("/api/local-sessions/tasks/card%2Fone/source-live/models");
  expect(fetchMock.mock.calls[2]![1].method).toBeUndefined();
});

it("receives the selected task and stops without sending a write", async () => {
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: board\ndata: {"task":{"id":"card"}}\n\n'));
  } });
  const fetchMock = vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("fetch", fetchMock);
  const controller = new AbortController(), received: unknown[] = [];
  await createLocalSessionClient().watchTask("card", task => { received.push(task); controller.abort(); }, controller.signal);
  expect(received).toEqual([{ id: "card" }]);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]![1].method).toBeUndefined();
});

it("subscribes to the selected task with a header token and rejects a different task", async () => {
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: board\ndata: {"task":{"id":"other"}}\n\n'));
  } });
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), controller = new AbortController(), receive = vi.fn();
  await client.connect();
  await expect(client.watchTask("card/one", receive, controller.signal)).rejects.toThrow();
  expect(receive).not.toHaveBeenCalled();
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Fone/events");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("synthetic-token");
  expect(fetchMock.mock.calls[1]![1].signal).toBe(controller.signal);
});

it("passes the attachment cancellation signal to the upload request", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "uploaded" }) });
  vi.stubGlobal("fetch", fetchMock);
  const controller = new AbortController(), file = new File(["x"], "note.txt");
  await createLocalSessionClient().uploadAttachment("card/one", file, controller.signal);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Fone/attachments?name=note.txt");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(controller.signal);
  expect(fetchMock.mock.calls[0]![1].body).toBe(file);
});

it("reads only the selected approval diff page", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ text: "page", offset: 32000, nextOffset: null, total: 32004 }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().approvalDiff("card/one", "run/one", "approval/one", 32000, signal);
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Fone/runs/run%2Fone/approvals/approval%2Fone/diff?offset=32000");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[0]![1].method).toBeUndefined();
});

it("sends a scoped read-only diff search in the request body", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ matchOffset: null, pageOffset: null }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().searchApprovalDiff("card/one", "run/one", "approval/one", "目标😀", 42, signal);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Fone/runs/run%2Fone/approvals/approval%2Fone/diff/search");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ query: "目标😀", start: 42 });
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
});

it("stops only the selected run subtask with explicit confirmation", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ subtaskId: "child/one", status: "requested" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().stopRunSubtask("card/one", "run/one", "child/one");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Fone/runs/run%2Fone/subtasks/child%2Fone/stop");
  expect(fetchMock.mock.calls[0]![1].method).toBe("POST");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ confirm: true });
  await createLocalSessionClient().stopRunSubtask("card/one", "run/one", "child/one", { itemId: "launch", subtaskRunId: "002" });
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ confirm: true, itemId: "launch", subtaskRunId: "002" });
});

it("reads filtered workspace pages without changing the existing default request", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ files: [] }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.projectChanges("card/test", "work", signal);
  await client.projectChanges("card/test", "work", signal, { q: "旧 名.ts", status: "staged", offset: 200 });
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Ftest/project-changes?targetId=work");
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Ftest/project-changes?targetId=work&q=%E6%97%A7+%E5%90%8D.ts&status=staged&offset=200");
  expect(fetchMock.mock.calls[1]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[1]![1].method).toBeUndefined();
});

it("resolves a source message and creates only its confirmed position, without supplying native anchors", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "branch" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.sourceBranchOptions("card/test", "line:40", "before", signal);
  await client.createSourceBranch("card/test", "line:40", "before", 3);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/card%2Ftest/source-branch-options?messageId=line%3A40&position=before");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Ftest/source-branches");
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ messageId: "line:40", position: "before", revision: 3, confirm: true });
});

it("creates a checkpoint branch only from a card/run position and revision, not native IDs", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "branch-card" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.checkpointOptions("source/card", "run/2", "before", signal);
  await client.createCheckpointBranch("source/card", "run/2", "before", 7);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/source%2Fcard/runs/run%2F2/branch-options?position=before");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/source%2Fcard/runs/run%2F2/branches");
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ position: "before", revision: 7, confirm: true });
});

it("stops only an explicitly selected receipt using a confirmed POST", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "reply", status: "running", stopRequested: true }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().cancelReply("reply/owned");
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions-replies/reply%2Fowned/cancel");
  expect(fetchMock.mock.calls[0]![1].method).toBe("POST");
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ confirm: true });
});

it("streams receipt snapshots with header authentication and stops on the end event", async () => {
  const receipt = { id: "reply-1", sessionId: "claude:original", status: "completed", answer: "hello" };
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode("event: receipt\ndata: " + JSON.stringify(receipt) + "\n\nevent: end\ndata: {}\n\n"));
  } });
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(); await client.connect();
  const received: unknown[] = [], signal = new AbortController().signal;
  await client.watchReceipt("reply-1", value => received.push(value), signal);
  expect(received).toEqual([receipt]);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions-replies/reply-1/events");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("synthetic-token");
  expect(fetchMock.mock.calls[1]![1].signal).toBe(signal);
});

it("reads MCP names with authentication and cancellation but never starts a tool", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ supported: true, servers: [] }) });
  vi.stubGlobal("fetch", fetchMock); vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } });
  const client = createLocalSessionClient(), signal = new AbortController().signal; await client.connect();
  await client.mcpOptions("card/test", "sample", "claude-native", signal);
  const [url, options] = fetchMock.mock.calls[1]!;
  expect(url).toBe("/api/local-sessions/tasks/card%2Ftest/mcp-options?targetId=sample&adapter=claude-native");
  expect(options.method).toBeUndefined(); expect(options.signal).toBe(signal);
  expect(options.headers["X-Local-Session-Token"]).toBe("synthetic-token");
});

it("loads the switcher task list with a cancellable read, never a mutation", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ tasks: [] }) });
  vi.stubGlobal("fetch", fetchMock);
  const signal = new AbortController().signal;
  await createLocalSessionClient().board(signal);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/board?compact=true");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[0]![1].method).toBeUndefined();
});

it("creates a branch using only the source card revision, never a client native ID or cwd", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "branch-card" }) });
  vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal;
  await client.branchOptions("source/card", signal); await client.createBranch("source/card", 7);
  expect(fetchMock.mock.calls[0]![0]).toBe("/api/local-sessions/tasks/source%2Fcard/branch-options");
  expect(fetchMock.mock.calls[0]![1].signal).toBe(signal);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/source%2Fcard/branches");
  expect(JSON.parse(fetchMock.mock.calls[1]![1].body)).toEqual({ revision: 7, confirm: true });
});

it("reads a full project document on demand and saves only the explicit version/text once", async () => {
  const document = { targetId: "sample", path: "src/a b.ts", modified: "123:5", text: "old\n", editable: true } as ProjectDocument;
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-editor-token" }) })
    .mockResolvedValueOnce({ ok: true, json: async () => document }).mockResolvedValueOnce({ ok: true, json: async () => ({ ...document, text: "new\n" }) });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal; await client.connect();
  expect(await client.projectDocument("card/test", "sample", document.path, signal)).toEqual(document);
  await client.saveProjectDocument("card/test", document, "new\n");
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card%2Ftest/project-document?targetId=sample&path=src%2Fa+b.ts");
  expect(fetchMock.mock.calls[1]![1].signal).toBe(signal);
  const [url, options] = fetchMock.mock.calls[2]!;
  expect(url).toBe("/api/local-sessions/tasks/card%2Ftest/project-document"); expect(options.method).toBe("PUT");
  expect(options.headers["X-Local-Session-Token"]).toBe("synthetic-editor-token");
  expect(JSON.parse(options.body)).toEqual({ targetId: "sample", path: document.path, modified: document.modified, text: "new\n", confirm: true });
});

it("creates and renames only explicitly with the header token and frozen file version", async () => {
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-file-token" }) })
    .mockResolvedValue({ ok: true, json: async () => ({ path: "new.ts" }) });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(); await client.connect();
  await client.createProjectDocument("card/test", "sample", "new.ts");
  await client.renameProjectDocument("card/test", { targetId: "sample", path: "new.ts", modified: "version-1" } as ProjectDocument, "renamed.ts");
  const [createUrl, createOptions] = fetchMock.mock.calls[1]!;
  expect(createUrl).toBe("/api/local-sessions/tasks/card%2Ftest/project-document");
  expect(createOptions.method).toBe("POST");
  expect(createOptions.headers["X-Local-Session-Token"]).toBe("synthetic-file-token");
  expect(JSON.parse(createOptions.body)).toEqual({ targetId: "sample", path: "new.ts", confirm: true });
  const [renameUrl, renameOptions] = fetchMock.mock.calls[2]!;
  expect(renameUrl).toBe(createUrl + "/rename"); expect(renameOptions.method).toBe("POST");
  expect(renameOptions.headers["X-Local-Session-Token"]).toBe("synthetic-file-token");
  expect(JSON.parse(renameOptions.body)).toEqual({ targetId: "sample", path: "new.ts", modified: "version-1", destination: "renamed.ts", confirm: true });
});

it("keeps save conflicts distinguishable and does not automatically retry", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ detail: "file changed" }) });
  vi.stubGlobal("fetch", fetchMock);
  await expect(createLocalSessionClient().saveProjectDocument("card", { targetId: "sample", path: "a.ts", modified: "stale" } as ProjectDocument, "draft"))
    .rejects.toMatchObject({ status: 409, message: "file changed" });
  expect(fetchMock).toHaveBeenCalledOnce(); expect(LocalSessionError.prototype).toBeInstanceOf(Error);
});

it("sends the explicitly confirmed live turn without a resume fallback", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "receipt", status: "delivered" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().reply("codex:original", "补充", "request-live", { mode: "steer", expectedTurnId: "turn-1" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toEqual({ text: "补充", requestId: "request-live", confirm: true, mode: "steer", expectedTurnId: "turn-1" });
});

it("passes an explicit next-turn model to the native reply API", async () => {
  const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: "receipt", status: "running", requestedModel: "model-small" }) });
  vi.stubGlobal("fetch", fetchMock);
  await createLocalSessionClient().reply("qoder:original", "test", "request-model", { mode: "resume", model: "model-small" });
  expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({ mode: "resume", model: "model-small", confirm: true });
});

it("subscribes to one native conversation with the connection token only in headers", async () => {
  const controller = new AbortController();
  const message = { session: { id: "codex:synthetic" }, messages: [{ role: "assistant", text: "更新内容" }], historyNote: "synthetic" };
  const body = new ReadableStream<Uint8Array>({ start(output) { output.enqueue(new TextEncoder().encode("event: messages\ndata: " + JSON.stringify(message) + "\n\n")); } });
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(); await client.connect();
  const received: unknown[] = [];
  await client.watchMessages("codex:synthetic", value => { received.push(value); controller.abort(); }, controller.signal);
  expect(received).toEqual([message]);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/codex%3Asynthetic/messages/events");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("synthetic-token");
});

it.each(["messages", "receipt"] as const)("reports %s heartbeats as activity", async kind => {
  const controller = new AbortController(), activity: string[] = [];
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode(': keepalive\n\n'));
    output.enqueue(new TextEncoder().encode(kind === "messages" ? 'event: messages\ndata: {}\n\n' : 'event: end\ndata: {}\n\n'));
  } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
  const client = createLocalSessionClient();
  if (kind === "messages") await client.watchMessages("id", () => controller.abort(), controller.signal, () => activity.push("chunk"));
  else await client.watchReceipt("id", () => {}, controller.signal, () => activity.push("chunk"));
  expect(activity).toEqual(["chunk", "chunk"]);
});

it("replays only the requested run after the saved sequence without sending a prompt", async () => {
  const event = { taskId: "gateway-owned", sequence: 9, type: "completed", data: { answer: "SYNTHETIC_OK" } };
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: run\ndata: ' + JSON.stringify(event) + '\n\nevent: end\ndata: {}\n\n'));
  } });
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(); await client.connect();
  const received: unknown[] = [];
  await client.watchRun("card-test", "run-test", 8, value => received.push(value), new AbortController().signal);
  expect(received).toEqual([event]);
  expect(fetchMock.mock.calls[1]![0]).toBe("/api/local-sessions/tasks/card-test/runs/run-test/events?after=8&compact=true");
  expect(fetchMock.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("synthetic-token");
  expect(fetchMock.mock.calls[1]![1].method).toBeUndefined();
});

it("signals replay completion only at the explicit sync boundary, after all preceding events", async () => {
  const order: string[] = [];
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: run\ndata: {"sequence":9}\n\n: keepalive\n\nevent: synced\ndata: {}\n\nevent: end\ndata: {}\n\n'));
  } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
  await createLocalSessionClient().watchRun("card", "run", 8, event => order.push("event:" + event.sequence), new AbortController().signal, () => order.push("synced"));
  expect(order).toEqual(["event:9", "synced"]);
});

it("reports execution heartbeats as activity without marking replay synchronized", async () => {
  const order: string[] = [];
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode(': keepalive\n\n'));
    output.enqueue(new TextEncoder().encode('event: synced\ndata: {}\n\nevent: end\ndata: {}\n\n'));
  } });
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body, { headers: { "Content-Type": "text/event-stream" } })));
  await createLocalSessionClient().watchRun("card", "run", 8, () => {}, new AbortController().signal,
    () => order.push("synced"), () => order.push("activity"));
  expect(order).toEqual(["activity", "activity", "synced"]);
});

it("searches only the selected task history with abortable GET and a header token", async () => {
  const result = { matches: [], hasMore: false, totalRuns: 0, scannedRuns: 0, unavailableRuns: 0 };
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-history-token" }) })
    .mockResolvedValue({ ok: true, json: async () => result });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(), signal = new AbortController().signal; await client.connect();
  expect(await client.searchTaskHistory("task/test", "显卡 & [价格]", signal)).toEqual(result);
  const [url, options] = fetchMock.mock.calls[1]!;
  expect(url).toBe("/api/local-sessions/tasks/task%2Ftest/history?q=%E6%98%BE%E5%8D%A1+%26+%5B%E4%BB%B7%E6%A0%BC%5D&paged=true");
  expect(options.signal).toBe(signal); expect(options.method).toBeUndefined();
  expect(options.headers["X-Local-Session-Token"]).toBe("synthetic-history-token");
  await client.searchTaskHistory("task/test", "显卡", signal, "cursor/1");
  expect(fetchMock.mock.calls[2]![0]).toBe("/api/local-sessions/tasks/task%2Ftest/history?q=%E6%98%BE%E5%8D%A1&paged=true&before=cursor%2F1");
});

it("changes only the confirmed project index patch with an authenticated POST", async () => {
  const receipt = { targetId: "sample", path: "src/a.ts", action: "stage", status: "applied" };
  const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic-token" }) })
    .mockResolvedValueOnce({ ok: true, json: async () => receipt });
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetchMock);
  const client = createLocalSessionClient(); await client.connect();
  expect(await client.changeProjectIndex("task/test", "sample", "src/a.ts", "stage", "synthetic patch")).toEqual(receipt);
  const [url, options] = fetchMock.mock.calls[1]!;
  expect(url).toBe("/api/local-sessions/tasks/task%2Ftest/project-index");
  expect(options.method).toBe("POST"); expect(options.headers["X-Local-Session-Token"]).toBe("synthetic-token");
  expect(JSON.parse(options.body)).toEqual({ targetId: "sample", path: "src/a.ts", action: "stage", expectedDiff: "synthetic patch", confirm: true });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

describe("local session selection", () => {
  const rows = [
    { id: "claude:1", tool: "claude", toolName: "Claude Code", title: "产品研究", cwd: "/projects/a", active: false, ownerDetected: true, status: "idle" },
    { id: "codex:1", tool: "codex", toolName: "Codex", title: "接口", cwd: "/projects/b", active: true, ownerDetected: true, status: "attention" },
  ] as LocalSession[];
  it("keeps provider identities separate and filters project paths", () => {
    expect(filterLocalSessions(rows, "/projects/a", "claude", "all").map(r => r.id)).toEqual(["claude:1"]);
    expect(filterLocalSessions(rows, "CODEX", "", "all").map(r => r.id)).toEqual(["codex:1"]);
  });
  it("keeps a background server with unverified ownership out of the process-associated view", () => {
    const unknown = { ...rows[1]!, active: false, ownerUnverified: true };
    expect(filterLocalSessions([unknown], "", "", "all")).toEqual([unknown]);
    expect(filterLocalSessions([unknown], "", "", "active")).toEqual([]);
  });
  it("separates process association from attention", () => {
    expect(filterLocalSessions(rows, "", "", "active")).toHaveLength(2);
    expect(filterLocalSessions(rows, "", "", "attention").map(r => r.id)).toEqual(["codex:1"]);
  });
});

it("requires the live receipt to belong to the card's exact OpenCode store", () => {
  const sessionId = "ses_same", storeScope = "a".repeat(64);
  const key = `opencode:store-${storeScope}:${sessionId}`;
  expect(matchesOpenCodeReceipt(key, { sessionId, storeScope })).toBe(true);
  expect(matchesOpenCodeReceipt(key, { sessionId, storeScope: "b".repeat(64) })).toBe(false);
  expect(matchesOpenCodeReceipt(key, { sessionId })).toBe(false);
  expect(matchesOpenCodeReceipt("opencode:" + sessionId, { sessionId })).toBe(true);
  expect(matchesOpenCodeReceipt("opencode:" + sessionId, { sessionId, storeScope })).toBe(false);
});
