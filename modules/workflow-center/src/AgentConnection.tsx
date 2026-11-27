import { useEffect, useId, useState } from "react";
import type { AgentConnectionInfo, createLocalSessionClient } from "./local-session-client";

export function AgentConnection({ client, adapter, active }: {
  client: Pick<ReturnType<typeof createLocalSessionClient>, "executionConnectionInfo">;
  adapter: string; active: boolean;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [info, setInfo] = useState<AgentConnectionInfo>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => { setOpen(false); setInfo(undefined); setError(""); }, [client, adapter, active]);
  useEffect(() => {
    if (!open || !active) return;
    const request = new AbortController();
    setBusy(true); setInfo(undefined); setError("");
    const deadline = setTimeout(() => {
      request.abort(); setBusy(false); setError("读取超时，可重试；不会启动对话或切换 CLI。");
    }, 10000);
    void client.executionConnectionInfo(adapter, request.signal).then(result => {
      if (request.signal.aborted) return;
      if (result.adapter !== adapter) throw new Error("Mismatched adapter");
      setInfo(result);
    }).catch(() => {
      if (!request.signal.aborted) setError("连接信息暂不可读，可重试；现有草稿和运行不变。");
    }).finally(() => {
      clearTimeout(deadline);
      if (!request.signal.aborted) setBusy(false);
    });
    return () => { request.abort(); clearTimeout(deadline); };
  }, [client, adapter, open, active, attempt]);

  return <div className="kb-native">
    <button type="button" disabled={!active} aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      {open ? "收起 CLI 连接信息" : "查看 CLI 连接信息"}
    </button>
    {open && <div id={id} role="region" aria-label="CLI 连接信息" aria-busy={busy}>
      {busy && <small role="status">正在读取程序与版本…</small>}
      {info && <>
        <div>{info.available ? `本机版本：${info.version || "未读到版本"}` : "未找到当前配置的 CLI 程序"}</div>
        {info.executable && <code>{info.executable}</code>}
        <small className="kb-history-note">仅核对程序与版本，不代表模型、登录或对话协议已连通。不会自动升级或切换 CLI。</small>
      </>}
      {error && <small role="alert">{error}</small>}
      {!busy && <button type="button" onClick={() => setAttempt(value => value + 1)}>重新读取连接信息</button>}
    </div>}
  </div>;
}
