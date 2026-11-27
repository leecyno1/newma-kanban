import { expect, it, vi } from "vitest";
import { readBoardEvents } from "./board-events";

it("reports heartbeat bytes as activity without creating a board event", async () => {
  const controller = new AbortController(), activity: string[] = [], events: string[] = [];
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode(": keepalive\n\n"));
  } });
  await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    event => { events.push(event); }, controller.signal, () => { activity.push("received"); controller.abort(); });
  expect(activity).toEqual(["received"]); expect(events).toEqual([]);
});

it("reads chunked Chinese board updates, skips heartbeats and closes on abort", async () => {
  const encoder = new TextEncoder(), controller = new AbortController();
  const bytes = encoder.encode(': keepalive\n\nevent: board\ndata: {"title":"任务"}\n\nevent: board\ndata: {"title":"待确认"}\n\n');
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(output) { for (let i = 0; i < bytes.length; i += 3) output.enqueue(bytes.slice(i, i + 3)); },
    cancel() { closed = true; },
  });
  const events: unknown[] = [];
  await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), (event, data) => {
    events.push([event, JSON.parse(data)]);
    if (events.length === 2) controller.abort();
  }, controller.signal);
  expect(events).toEqual([["board", { title: "任务" }], ["board", { title: "待确认" }]]);
  expect(closed).toBe(true);
});

it("reports a closed or unsupported stream for polling fallback", async () => {
  const stream = new ReadableStream({ start(output) { output.close(); } });
  await expect(readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), () => {}, new AbortController().signal)).rejects.toThrow("已断开");
  await expect(readBoardEvents(new Response("not found", { status: 404 }), () => {}, new AbortController().signal)).rejects.toThrow("暂不可用");
});

it("ends a finite execution replay without reporting a disconnect", async () => {
  const body = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: end\ndata: {}\n\n'));
  } });
  await expect(readBoardEvents(new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    event => event !== "end", new AbortController().signal)).resolves.toBeUndefined();
});

it("accepts split CRLF and CR event boundaries without removing meaningful data spaces", async () => {
  const text = ': keepalive\r\n\r\nevent: board\r\ndata:  前缀\r\ndata: 尾\r\n\r\nevent: end\rdata: {}\r\r';
  const bytes = new TextEncoder().encode(text), events: string[][] = [];
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    for (const byte of bytes) output.enqueue(Uint8Array.of(byte));
    output.close();
  } });
  await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), (event, data) => {
    events.push([event, data]); return event !== "end";
  }, new AbortController().signal);
  expect(events).toEqual([["board", " 前缀\n尾"], ["end", "{}"]]);
});

it("does not dispatch a truncated event after disconnection", async () => {
  const events: string[][] = [];
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode('event: run\r\ndata: {"text":"partial"}\r\n'));
    output.close();
  } });
  await expect(readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }),
    (event, data) => { events.push([event, data]); }, new AbortController().signal)).rejects.toThrow("已断开");
  expect(events).toEqual([]);
});

it.each(["single chunk", "queued chunks"])("yields during a large replay (%s) without reordering events", async mode => {
  const received: string[] = [], encoder = new TextEncoder();
  const frames = Array.from({ length: 2000 }, (_, i) => `event: run\ndata: ${i}\n\n`);
  frames.push("event: synced\ndata: {}\n\n", "event: end\ndata: {}\n\n");
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    for (const chunk of mode === "single chunk" ? [frames.join("")] : frames) output.enqueue(encoder.encode(chunk));
  } });
  let countAtInteraction = -1;
  const interaction = new Promise<void>(resolve => setTimeout(() => { countAtInteraction = received.length; resolve(); }, 0));
  await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), (event, data) => {
    received.push(event === "run" ? data : event); return event !== "end";
  }, new AbortController().signal);
  await interaction;
  expect(countAtInteraction).toBeGreaterThan(0);
  expect(countAtInteraction).toBeLessThan(2000);
  expect(received).toEqual([...Array.from({ length: 2000 }, (_, i) => String(i)), "synced", "end"]);
});

it("stops a buffered replay when the user switches away between batches", async () => {
  const controller = new AbortController(), received: string[] = [];
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode("event: run\ndata: message\n\n".repeat(2000) + "event: end\ndata: {}\n\n"));
  }, cancel() { cancelled = true; } });
  const interaction = new Promise<void>(resolve => setTimeout(() => { controller.abort(); resolve(); }, 0));
  await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), event => {
    received.push(event); return event !== "end";
  }, controller.signal);
  await interaction;
  expect(received.length).toBeGreaterThan(0);
  expect(received.length).toBeLessThan(2000);
  expect(received).not.toContain("end");
  expect(cancelled).toBe(true);
});

it("delivers a small live approval and terminal event without adding a timer", async () => {
  const timer = vi.spyOn(globalThis, "setTimeout"), received: string[] = [];
  const stream = new ReadableStream<Uint8Array>({ start(output) {
    output.enqueue(new TextEncoder().encode("event: approval\ndata: {}\n\nevent: end\ndata: {}\n\n"));
  } });
  try {
    await readBoardEvents(new Response(stream, { headers: { "Content-Type": "text/event-stream" } }), event => {
      received.push(event); return event !== "end";
    }, new AbortController().signal);
    expect(received).toEqual(["approval", "end"]);
    expect(timer).not.toHaveBeenCalled();
  } finally { timer.mockRestore(); }
});
