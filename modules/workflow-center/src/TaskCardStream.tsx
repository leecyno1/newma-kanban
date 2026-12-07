import { useEffect, useState, type RefObject } from "react";
import type { BoardTask, LocalMessages, createLocalSessionClient } from "./local-session-client";

const MAX_STREAMS = 3;
const TEXT_WINDOW = 220;
const PAINT_INTERVAL = 80;
type Client = ReturnType<typeof createLocalSessionClient>;
type OutputSource = { kind: "run"; id: string; gatewayId: string } | { kind: "receipt" | "history"; id: string };

export function createCardStreamSlots() {
  const waiting = new Map<(finish: () => void) => (() => void), (() => void) | undefined>();
  let scheduled = false;
  function fill() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      let available = MAX_STREAMS - [...waiting.values()].filter(Boolean).length;
      for (const [start, stop] of waiting) {
        if (!available) break;
        if (stop) continue;
        waiting.set(start, start(() => { waiting.delete(start); fill(); }));
        available--;
      }
    });
  }
  return (start: (finish: () => void) => (() => void)) => {
    waiting.set(start, undefined);
    fill();
    return () => {
      const stop = waiting.get(start);
      waiting.delete(start);
      stop?.();
      fill();
    };
  };
}

export type CardStreamSlots = ReturnType<typeof createCardStreamSlots>;

export function cardOutputSource(task: BoardTask, client: Client): OutputSource | undefined {
  if (!task.running || task.disposition !== "active") return;
  const run = task.currentRun;
  if (run && ["submitting", "queued", "running"].includes(run.status)) {
    if (run.gatewayTaskId && typeof client.watchRun === "function") return { kind: "run", id: run.id, gatewayId: run.gatewayTaskId };
    return;
  }
  const session = task.session;
  if (!session || !task.sessionId || session.id !== task.sessionId || task.nativeSource || task.branchSource) return;
  if (session.lastReply?.status === "running" && session.lastReply.sessionId === session.id && typeof client.watchReceipt === "function") {
    return { kind: "receipt", id: session.lastReply.id };
  }
  if (session.status === "running" && typeof client.watchMessages === "function") return { kind: "history", id: session.id };
}

function outputTail(text: string) {
  return text.slice(-TEXT_WINDOW - 32).replace(/^[\uDC00-\uDFFF]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(-TEXT_WINDOW).replace(/^[\uDC00-\uDFFF]/, "");
}

function latestAssistant(history: LocalMessages) {
  for (let i = history.messages.length - 1; i >= 0; i--) {
    const message = history.messages[i]!;
    if (message.role === "user") break;
    if (message.role === "assistant" && message.text) return message;
  }
}

function followOutput(client: Client, source: OutputSource, taskId: string, sessionId: string | null,
  publish: (text: string) => void, signal: AbortSignal) {
  if (source.kind === "receipt") return client.watchReceipt(source.id, value => {
    if (!signal.aborted && value.id === source.id && value.sessionId === sessionId) publish(outputTail(value.answer || ""));
  }, signal);
  if (source.kind === "history") {
    // The opening snapshot can include the prior answer while the new turn is
    // already running. Only show changes observed after accepting this source.
    let previous: { source?: string; id?: string; text?: string } | undefined;
    return client.watchMessages(source.id, history => {
      if (signal.aborted || history.session.id !== source.id) return;
      const message = latestAssistant(history);
      const next = { source: history.sourceId, id: message?.id, text: message?.text };
      if (!previous || previous.source !== next.source || history.resetNote) publish("");
      else if (previous.id !== next.id || previous.text !== next.text) publish(outputTail(next.text || ""));
      previous = next;
    }, signal, undefined, 4);
  }
  if (source.kind !== "run") return Promise.resolve();
  let sequence = 0, synced = false;
  const texts = new Map<string, string>();
  const current = () => [...texts.values()].at(-1) || "";
  return client.watchRun(taskId, source.id, 0, event => {
    if (signal.aborted || event.taskId !== source.gatewayId || event.sequence <= sequence) return;
    if (event.sequence !== sequence + 1) throw new Error("执行输出顺序中断");
    sequence = event.sequence;
    if (event.type !== "progress") return;
    const { kind, itemId, text, delta } = event.data;
    if (kind === "turn" && typeof event.data.turnId === "string") {
      texts.clear();
    } else if (typeof itemId === "string" && kind === "text" && typeof text === "string") {
      texts.set(itemId, outputTail(text));
    } else if (typeof itemId === "string" && kind === "text-delta" && typeof delta === "string") {
      texts.set(itemId, outputTail((texts.get(itemId) || "") + delta));
    } else return;
    if (texts.size > 8) texts.delete(texts.keys().next().value!);
    if (synced) publish(current());
  }, signal, () => { synced = true; publish(current()); });
}

export function TaskCardStream({ client, source, taskId, sessionId, card, slots }: {
  client: Client; source: OutputSource; taskId: string; sessionId: string | null; card: RefObject<HTMLElement | null>; slots: CardStreamSlots;
}) {
  const [text, setText] = useState("");
  const [receiving, setReceiving] = useState(false);
  const { kind, id } = source;
  const gatewayId = source.kind === "run" ? source.gatewayId : undefined;
  useEffect(() => {
    if (!card.current || typeof IntersectionObserver === "undefined") return;
    let visible = false, release: (() => void) | undefined;
    function start(finish: () => void) {
      const controller = new AbortController();
      let pending = "", painted = "";
      let paint: ReturnType<typeof setTimeout> | undefined, settle: ReturnType<typeof setTimeout> | undefined;
      function flush() {
        clearTimeout(paint); paint = undefined;
        if (controller.signal.aborted || pending === painted) return;
        painted = pending;
        setText(painted);
        setReceiving(!!painted);
        clearTimeout(settle);
        if (painted) settle = setTimeout(() => setReceiving(false), 1400);
      }
      const input: OutputSource = kind === "run" ? { kind, id, gatewayId: gatewayId! } : { kind, id };
      void followOutput(client, input, taskId, sessionId, value => {
        if (controller.signal.aborted) return;
        pending = value.trimEnd();
        if (!pending) flush();
        else paint ??= setTimeout(flush, PAINT_INTERVAL);
      }, controller.signal).then(() => {
        if (controller.signal.aborted) return;
        flush(); clearTimeout(settle); setReceiving(false);
      }).catch(() => {
        if (controller.signal.aborted) return;
        clearTimeout(paint); clearTimeout(settle); setText(""); setReceiving(false);
      }).finally(() => { if (!controller.signal.aborted) finish(); });
      return () => { controller.abort(); clearTimeout(paint); clearTimeout(settle); };
    }
    function update() {
      if (visible && !document.hidden) release ??= slots(start);
      else if (release) { release(); release = undefined; setText(""); setReceiving(false); }
    }
    const observer = new IntersectionObserver(entries => { visible = entries.some(entry => entry.isIntersecting); update(); });
    observer.observe(card.current);
    document.addEventListener("visibilitychange", update);
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", update); release?.(); };
  }, [card, client, gatewayId, id, kind, sessionId, slots, taskId]);

  if (!text) return null;
  return <div className="kb-card-stream" role="group" aria-label="助手输出预览" data-receiving={receiving || undefined}>
    <span className="kb-stream-prompt" aria-hidden="true">&gt;_</span>
    <div className="kb-stream-window"><code>{text}</code></div>
  </div>;
}
