import { useCallback } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { NativePicker } from "./NativePicker";

export function TaskNativeCommand({ taskId, targetId, adapter, client, selected, select, disabled, onDismiss, onQueryChange }: {
  taskId: string; targetId: string; adapter: string; client: ReturnType<typeof createLocalSessionClient>;
  selected: string; select: (id: string, argumentText?: string) => void; disabled: boolean; onDismiss?: (query: string) => void; onQueryChange?: (query: string) => void;
}) {
  const scope = JSON.stringify(["commands", taskId, targetId, adapter]);
  const load = useCallback(async (signal: AbortSignal) => {
    const options = await client.commandOptions(taskId, targetId, adapter, signal);
    return { ...options, items: options.commands.map(item => ({ ...item, label: item.name,
      source: `${item.scope?.includes("project") ? "工程 · " : item.scope ? "用户 · " : ""}${item.source === "skill" ? "技能" : item.source === "builtin" ? "内置" : "命令"}` })) };
  }, [taskId, targetId, adapter, client]);
  return <NativePicker key={scope} kind="命令" owner={client} scope={scope} load={load} selected={selected ? [selected] : []}
    select={(ids, argumentText) => argumentText === undefined ? select(ids[0] || "") : select(ids[0] || "", argumentText)}
    disabled={disabled} onDismiss={onDismiss} onQueryChange={onQueryChange} />;
}
