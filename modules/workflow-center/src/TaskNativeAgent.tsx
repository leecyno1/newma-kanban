import { useCallback } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { NativePicker } from "./NativePicker";

export function TaskNativeAgent({ taskId, targetId, adapter, client, selected, select, disabled }: {
  taskId: string; targetId: string; adapter: string; client: ReturnType<typeof createLocalSessionClient>;
  selected: string; select: (id: string) => void; disabled: boolean;
}) {
  const scope = JSON.stringify(["agents", taskId, targetId, adapter]);
  const load = useCallback(async (signal: AbortSignal) => {
    const options = await client.agentOptions(taskId, targetId, adapter, signal);
    return { ...options, items: options.agents.map(item => ({ ...item, label: item.name,
      source: item.scope === "project" ? "工程角色" : "用户角色" })) };
  }, [taskId, targetId, adapter, client]);
  return <NativePicker key={scope} kind="角色" owner={client} scope={scope} load={load}
    selected={selected ? [selected] : []} select={ids => select(ids[0] || "")} disabled={disabled} />;
}
