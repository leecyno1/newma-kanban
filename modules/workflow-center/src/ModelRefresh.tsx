import { useEffect, useRef, useState } from "react";
import type { createLocalSessionClient, ExecutionOptions } from "./local-session-client";

type Client = ReturnType<typeof createLocalSessionClient>;

export function ModelRefresh({ client, adapter, loading, disabled, updated }: {
  client: Pick<Client, "refreshExecutionModels" | "executionOptions">;
  adapter: string; loading?: boolean; disabled?: boolean; updated: (options: ExecutionOptions) => void;
}) {
  const pending = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setBusy(false); setError("");
    return () => { pending.current?.abort(); pending.current = null; clearTimeout(timer.current); timer.current = undefined; };
  }, [client, adapter]);

  async function refresh() {
    if (pending.current || loading || disabled) return;
    const request = new AbortController();
    pending.current = request; setBusy(true); setError("");
    const deadline = setTimeout(() => {
      if (pending.current !== request) return;
      pending.current = null; timer.current = undefined; request.abort(); setBusy(false);
      setError("等待刷新超时，结果未确认；当前模型和草稿已保留，可手动重试。");
    }, 15000);
    timer.current = deadline;
    try {
      const receipt = await client.refreshExecutionModels(adapter, request.signal);
      if (request.signal.aborted) return;
      if (receipt.adapter !== adapter) throw new Error("Mismatched adapter");
      const options = await client.executionOptions(request.signal);
      if (!request.signal.aborted) updated(options);
    } catch {
      if (!request.signal.aborted) setError("刷新未确认；当前模型和草稿已保留，可再次读取目录。");
    } finally {
      clearTimeout(deadline);
      if (!request.signal.aborted && pending.current === request) { timer.current = undefined; pending.current = null; setBusy(false); }
    }
  }

  return <><button type="button" disabled={disabled || loading || busy} onClick={() => void refresh()}
    title="只读取模型目录，不切换模型或发送消息">{loading || busy ? "读取模型中…" : "刷新模型"}</button>
    {error && <small role="alert">{error}</small>}</>;
}
