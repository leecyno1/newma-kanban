import type { LocalMessages, createLocalSessionClient } from "./local-session-client";

type Client = ReturnType<typeof createLocalSessionClient>;
type Receive = (value: LocalMessages) => void;
type Failure = (message: string) => void;

/** One selected conversation's read channel; hiding or closing always aborts it. */
export function observeConversationHistory(client: Client, sid: string, receive: Receive, fail: Failure) {
  let busy: AbortSignal | undefined, stopped = false;
  let controller: AbortController;
  let stream: AbortController | undefined, stopRead: (() => void) | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let firstSnapshot: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined, retryDelay = 1000;
  function accept(value: LocalMessages) {
    if (!stopped && !controller.signal.aborted && value.session.id === sid) receive(value);
  }
  async function read() {
    const owner = controller.signal;
    if (busy && !busy.aborted) return;
    const request = new AbortController(), signal = request.signal;
    busy = signal;
    const cancel = () => { request.abort(); clearTimeout(deadline); owner.removeEventListener("abort", cancel); if (busy === signal) busy = undefined; if (stopRead === cancel) stopRead = undefined; };
    stopRead = cancel;
    const deadline = setTimeout(() => {
      cancel();
      if (!owner.aborted && !stopped) fail("原会话读取超时，正在继续核验");
    }, 15000);
    owner.addEventListener("abort", cancel, { once: true });
    try {
      const result = await client.messages(sid, signal);
      if (!signal.aborted) accept(result);
    } catch (error) {
      if (!signal.aborted && !stopped) fail(error instanceof Error ? error.message : "读取失败；缓存内容可能不是最新");
    } finally { clearTimeout(deadline); owner.removeEventListener("abort", cancel); if (busy === signal) busy = undefined; if (stopRead === cancel) stopRead = undefined; }
  }
  function poll() {
    if (!timer) { void read(); timer = setInterval(() => void read(), 5000); }
  }
  function fallback() {
    stream?.abort(); clearTimeout(watchdog); clearTimeout(firstSnapshot);
    poll();
    if (typeof client.watchMessages === "function" && !retry) {
      retry = setTimeout(() => { retry = undefined; watch(); }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 30000);
    }
  }
  function watch() {
    if (stopped || document.hidden || controller.signal.aborted || typeof client.watchMessages !== "function") return;
    stream = new AbortController();
    const signal = stream.signal;
    const activity = () => {
      if (signal.aborted || stopped) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (signal.aborted || stopped) return;
        fallback();
      }, 30000);
    };
    activity();
    void client.watchMessages(sid, value => {
      if (signal.aborted || stopped || value.session.id !== sid) return;
      // Keep fallback reads alive until a matching live snapshot arrives.
      // Its older in-flight response must not overwrite that newer snapshot.
      clearTimeout(firstSnapshot);
      stopRead?.(); clearInterval(timer); timer = undefined; retryDelay = 1000;
      accept(value);
    }, signal, activity)
      .then(() => { if (!signal.aborted && !stopped) fallback(); })
      .catch(() => { if (!signal.aborted && !stopped) fallback(); });
  }
  function start() {
    if (stopped || document.hidden) return;
    controller = new AbortController(); retryDelay = 1000;
    if (typeof client.watchMessages === "function") {
      // A connected/heartbeating stream may still have no usable snapshot.
      // Recover the initial body without tearing down that live connection.
      firstSnapshot = setTimeout(poll, 1200);
      watch();
    } else fallback();
  }
  function pause() { controller?.abort(); stream?.abort(); clearInterval(timer); timer = undefined; clearTimeout(watchdog); clearTimeout(firstSnapshot); clearTimeout(retry); retry = undefined; }
  const visible = () => { pause(); if (!document.hidden) start(); };
  start();
  document.addEventListener("visibilitychange", visible);
  return () => { stopped = true; pause(); document.removeEventListener("visibilitychange", visible); };
}

/** Created by the selected surface, never by card hover. The lazy view takes over the same stream. */
export function createConversationHistory(client: Client, sid: string) {
  let latest: LocalMessages | undefined, error: string | undefined;
  let listener: { receive: Receive; fail: Failure } | undefined;
  let stop: (() => void) | undefined, claimed = false;
  function start() {
    if (stop) return;
    stop = observeConversationHistory(client, sid, value => {
      latest = value; error = undefined; listener?.receive(value);
    }, message => { error = message; listener?.fail(message); });
  }
  function cancel() { stop?.(); stop = undefined; latest = undefined; error = undefined; listener = undefined; }
  return {
    prepare() { if (!claimed) start(); },
    claim(receive: Receive, fail: Failure) {
      claimed = true; listener = { receive, fail };
      if (latest) receive(latest);
      if (error) fail(error);
      start();
      return cancel;
    },
    stop: cancel,
  };
}
export type ConversationHistory = ReturnType<typeof createConversationHistory>;
