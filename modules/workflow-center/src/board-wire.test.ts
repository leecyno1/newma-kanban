import { afterEach, expect, it, vi } from "vitest";
import { createLocalSessionClient } from "./local-session-client";

afterEach(() => vi.unstubAllGlobals());

const session = { id: "codex:one", title: "Synthetic", status: "running", replySupported: false, active: true };
const task = { id: "task-one", sessionId: session.id, revision: 2, lane: "running", session };
const full = { fetchedAt: "2026-10-30", providers: [], sessions: [session], tasks: [task, { id: "manual", session: null }] };
const compact = { ...full, sessionEncoding: "references-v1", tasks: [{ ...task, session: session.id }, full.tasks[1]] };

it("decodes references without losing any fields and shares one session object", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => compact })));
  const result = await createLocalSessionClient().board();
  expect(result).toEqual(full);
  expect(result.tasks[0]!.session).toBe(result.sessions[0]);
  expect(compact.tasks[0]!.session).toBe(session.id);
});

it("accepts a full snapshot from an older server without another request", async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => full }));
  vi.stubGlobal("fetch", fetch);
  expect(await createLocalSessionClient().board()).toBe(full);
  expect(fetch).toHaveBeenCalledOnce();
});

it("does not replace missing live state with an idle card or retry automatically", async () => {
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ ...compact, sessions: [] }) }));
  vi.stubGlobal("fetch", fetch);
  await expect(createLocalSessionClient().board()).rejects.toThrow("会话资料不完整");
  expect(fetch).toHaveBeenCalledOnce();
});

it("decodes both stream formats and retains authentication, activity and disconnect detection", async () => {
  const nextSession = { ...session, status: "attention" };
  const next = { ...compact, sessions: [nextSession], tasks: [{ ...task, lane: "review", session: session.id }] };
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode(
      "event: board\ndata: " + JSON.stringify(full) + "\n\n: keepalive\n\n" +
      "event: board\ndata: " + JSON.stringify(next) + "\n\n"));
    output.close();
  } });
  const fetch = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ token: "synthetic" }) })
    .mockResolvedValueOnce(new Response(body, { headers: { "Content-Type": "text/event-stream" } }));
  vi.stubGlobal("window", { location: { hostname: "127.0.0.1" } }); vi.stubGlobal("fetch", fetch);
  const client = createLocalSessionClient(); await client.connect();
  const receive = vi.fn(), activity = vi.fn(), controller = new AbortController();
  await expect(client.watchBoard(receive, controller.signal, activity)).rejects.toThrow("状态连接已断开");
  expect(receive.mock.calls.map(args => args[0])).toEqual([full, {
    ...full, sessions: [nextSession], tasks: [{ ...task, lane: "review", session: nextSession }],
  }]);
  expect(fetch.mock.calls[1]![0]).toBe("/api/local-sessions/board/events?compact=true");
  expect(fetch.mock.calls[1]![1].headers["X-Local-Session-Token"]).toBe("synthetic");
  expect(fetch.mock.calls[1]![1].signal).toBe(controller.signal);
  expect(activity).toHaveBeenCalled();
});
