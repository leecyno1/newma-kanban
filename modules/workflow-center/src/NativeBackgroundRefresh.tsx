import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { createLocalSessionClient } from "./local-session-client";

type Client = Pick<ReturnType<typeof createLocalSessionClient>, "refreshBackgroundTasks">;

type RefreshOptions = { client: Client; taskId: string; runId: string; available: boolean; automatic?: boolean };

export function useNativeBackgroundRefresh({ client, taskId, runId, available, automatic = false }: RefreshOptions) {
  const [note, setNote] = useState(""), [busy, setBusy] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const flight = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    setNote(""); setBusy(false); setUnconfirmed(false);
    return () => { flight.current?.abort(); flight.current = undefined; };
  }, [client, taskId, runId, available]);
  const refresh = useCallback(async () => {
    if (!available || flight.current) return;
    const controller = new AbortController();
    flight.current = controller; setBusy(true); setNote(""); setUnconfirmed(false);
    try {
      const result = await client.refreshBackgroundTasks(taskId, runId, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
      if (controller.signal.aborted) return;
      const observed = result.status === "observed" && Number.isInteger(result.taskCount) && result.taskCount >= 0;
      setUnconfirmed(!observed);
      setNote(observed
        ? `原端核对完成：${result.taskCount} 项；清单按执行记录同步。` : "原端状态仍未确认，请稍后手动核对。");
    } catch (error) {
      if (!controller.signal.aborted) {
        setUnconfirmed(true); setNote(error instanceof Error ? error.message : "原端状态未确认；不会重发任务。");
      }
    } finally {
      if (flight.current === controller) { flight.current = undefined; setBusy(false); }
    }
  }, [client, taskId, runId, available]);
  // One read per synchronized connection, independent of expansion or new
  // inventory events. A failed check never retries on a timer or starts a turn.
  useEffect(() => { if (automatic && available) void refresh(); }, [automatic, available, refresh]);
  return { note, busy, unconfirmed, refresh, available };
}

export const NativeBackgroundRefreshControl = memo(function NativeBackgroundRefreshControl({ state }: {
  state: ReturnType<typeof useNativeBackgroundRefresh>;
}) {
  const { note, busy, refresh, available } = state;
  return <div>
    <button type="button" disabled={!available || busy} onClick={() => void refresh()}
      title="向当前 CLI 读取完整后台快照，不发送需求、不启动其他进程">{busy ? "正在核对…" : "核对后台任务"}</button>
    {note && <p role="status">{note}</p>}
  </div>;
});

export const NativeBackgroundRefresh = memo(function NativeBackgroundRefresh(props: RefreshOptions) {
  const state = useNativeBackgroundRefresh(props);
  return <NativeBackgroundRefreshControl state={state} />;
});
