import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardRun, BoardTask, RunHistoryPage, createLocalSessionClient } from "./local-session-client";
import { connectionRecords, rememberConversation } from "./conversation-cache";
import { sameSnapshotValue } from "./snapshot-equality";

type Client = ReturnType<typeof createLocalSessionClient>;
type History = RunHistoryPage & { focusedRun?: BoardRun; note?: string };
export type EnsureHistoryRun = (runId: string, signal: AbortSignal) => Promise<void>;
const records = connectionRecords<History>();

export function mergeRunHistory(previous: History | undefined, page: RunHistoryPage, older = false): History {
  if (!previous) return page;
  if (older) {
    const ids = new Set(previous.runs.map(run => run.id));
    return { ...previous, runs: [...previous.runs, ...page.runs.filter(run => !ids.has(run.id))], nextCursor: page.nextCursor };
  }
  // Reuse unchanged run objects: composing a draft should not re-render old rounds.
  const old = new Map(previous.runs.map(run => [run.id, run]));
  const incoming = page.runs.map(run => {
    const previousRun = old.get(run.id);
    if (sameSnapshotValue(previousRun, run)) return previousRun!;
    if (!previousRun?.inputs || !run.inputs) return run;
    // A changed summary must not replace every unchanged inline message.
    const previousInputs = previousRun.inputs;
    const entries = Object.entries(run.inputs).map(([id, input]) =>
      [id, sameSnapshotValue(previousInputs[id], input) ? previousInputs[id]! : input] as const);
    const unchanged = entries.length === Object.keys(previousInputs).length
      && entries.every(([id, input]) => input === previousInputs[id]);
    return { ...run, inputs: unchanged ? previousInputs : Object.fromEntries(entries) };
  });
  const reuse = (runs: BoardRun[]) => runs.length === previous.runs.length && runs.every((run, i) => run === previous.runs[i]) ? previous.runs : runs;
  if (!page.nextCursor) return { ...page, runs: reuse(incoming), focusedRun: previous.focusedRun };
  const ids = new Set(page.runs.map(run => run.id));
  const overlap = previous.runs.reduce((last, run, i) => ids.has(run.id) ? i : last, -1);
  if (overlap < 0) return { ...page, runs: incoming, focusedRun: previous.focusedRun, note: "轮次已有较多更新，已载入最近记录；更早内容可继续加载。" };
  return { ...page, runs: reuse([...incoming, ...previous.runs.slice(overlap + 1)]), nextCursor: previous.nextCursor,
    focusedRun: previous.focusedRun, note: previous.note };
}

/** Display history is independent of execution permission and latest-round verification. */
export function useTaskRunHistory(task: BoardTask, client: Client, preserveReading?: () => void, active = true) {
  const cache = records(client);
  const [history, setHistory] = useState<History>(() => cache.get(task.id) || { runs: [] });
  const [loaded, setLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const [olderError, setOlderError] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const alive = useRef(true), generation = useRef(0);
  const viewing = useRef(active); viewing.current = active;
  const olderRequest = useRef<AbortController | null>(null);
  const currentTask = useRef(task); currentTask.current = task;
  const preserve = useRef(preserveReading); preserve.current = preserveReading;
  const put = useCallback((value: History) => {
    rememberConversation(records(client), task.id, value);
    if (alive.current) setHistory(value);
  }, [client, task.id]);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; olderRequest.current?.abort(); olderRequest.current = null; };
  }, [client, task.id]);
  useEffect(() => {
    if (!active) {
      olderRequest.current?.abort(); olderRequest.current = null;
      setLoaded(false); setLoading(false); setLoadingOlder(false);
      return;
    }
    const controller = new AbortController(), version = generation.current;
    setLoaded(false); setLoading(true);
    const deadline = setTimeout(() => {
      controller.abort();
      if (version === generation.current) {
        setError("执行记录读取超时，暂不能启动；可重试核验");
        setLoading(false);
      } else setAttempt(value => value + 1);
    }, 10000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    void client.taskRuns(task.id, controller.signal).then(page => {
      if (controller.signal.aborted || version !== generation.current) return;
      put(mergeRunHistory(cache.get(task.id), page)); setLoaded(true); setError("");
    }).catch(() => {
      if (!controller.signal.aborted && version === generation.current) setError("执行记录读取失败，暂不能启动；可重试核验");
    }).finally(() => {
      clearTimeout(deadline);
      if (!controller.signal.aborted) {
        // A start/stop receipt can arrive during a revision-triggered read.
        // Discard that old page, but recheck instead of leaving loaded=false.
        if (version !== generation.current) setAttempt(value => value + 1);
        else setLoading(false);
      }
    });
    return () => controller.abort();
  }, [client, task.id, task.revision, put, attempt, active]);

  const retry = () => setAttempt(value => value + 1);

  const recordRun = (run: BoardRun) => {
    generation.current += 1;
    const previous = cache.get(task.id) || { runs: [] };
    // A delayed start receipt must not roll back an already observed terminal
    // state, whether it arrived through the card stream or the history read.
    const current = currentTask.current.currentRun;
    const observed = current?.id === run.id && ["completed", "failed", "cancelled"].includes(current.status)
      ? current : previous.runs.find(row => row.id === run.id);
    if (observed && ["completed", "failed", "cancelled"].includes(observed.status)
      && ["submitting", "queued", "running"].includes(run.status)) run = observed;
    const fresh = !previous.runs.some(row => row.id === run.id);
    put({ ...previous, runs: fresh ? [run, ...previous.runs] : previous.runs.map(row => row.id === run.id ? run : row),
      totalRuns: previous.totalRuns === undefined ? undefined : previous.totalRuns + Number(fresh) });
  };
  async function loadOlder() {
    const previous = cache.get(task.id), before = previous?.nextCursor;
    if (!viewing.current || !before || olderRequest.current) return;
    const controller = new AbortController(); olderRequest.current = controller;
    setLoadingOlder(true); setOlderError("");
    const deadline = setTimeout(() => {
      controller.abort();
      if (olderRequest.current === controller) {
        olderRequest.current = null;
        setLoadingOlder(false);
        setOlderError("旧轮次读取超时，请重试");
      }
    }, 10000);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const page = await client.taskRuns(task.id, controller.signal, before);
      if (controller.signal.aborted || cache.get(task.id)?.nextCursor !== before) return;
      preserve.current?.(); put(mergeRunHistory(cache.get(task.id), page, true));
    } catch (e) {
      if (!controller.signal.aborted) setOlderError(e instanceof Error ? e.message : "旧轮次读取失败，请重试");
    } finally {
      clearTimeout(deadline);
      if (olderRequest.current === controller) { olderRequest.current = null; setLoadingOlder(false); }
    }
  }
  const ensureRun: EnsureHistoryRun = useCallback(async (runId, signal) => {
    if (!viewing.current || signal.aborted) return;
    const scope = client.draftScope?.();
    const existing = records(client).get(task.id);
    if (existing?.runs.some(run => run.id === runId)) return;
    if (existing?.focusedRun?.id === runId) return;
    const run = await client.taskRun(task.id, runId, signal);
    if (signal.aborted || !viewing.current || !alive.current || client.draftScope?.() !== scope) return;
    if (run.taskId !== task.id || run.id !== runId) throw new Error("返回的记录不属于本卡");
    const latest = records(client).get(task.id) || { runs: [] };
    if (latest.runs.some(row => row.id === runId)) return; // A newer page already owns this value.
    if (currentTask.current.currentRun?.id === runId) put({ ...latest, runs: [run, ...latest.runs] });
    else put({ ...latest, focusedRun: run }); // Do not move the normal page cursor or current composer.
  }, [client, task.id, put]);
  return { ...history, loaded, loading, retry, error, olderError, loadingOlder, loadOlder, recordRun, ensureRun };
}
