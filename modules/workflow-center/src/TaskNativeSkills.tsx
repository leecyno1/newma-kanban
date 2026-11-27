import { useCallback } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { NativePicker } from "./NativePicker";

export function TaskNativeSkills({ taskId, targetId, adapter, client, selected, select, disabled, onDismiss, onQueryChange }: {
  taskId: string; targetId: string; adapter: string; client: ReturnType<typeof createLocalSessionClient>;
  selected: string[]; select: (ids: string[], argumentText?: string) => void; disabled: boolean; onDismiss?: (query: string) => void; onQueryChange?: (query: string) => void;
}) {
  const scope = JSON.stringify(["skills", taskId, targetId, adapter]);
  const load = useCallback(async (signal: AbortSignal) => {
    const options = await client.skillOptions(taskId, targetId, adapter, signal);
    return { ...options, items: options.skills.map(item => ({ ...item,
      reason: item.enabled ? undefined : "已禁用", source: ({ repo: "工程", user: "用户", system: "内置", admin: "管理" }[item.scope] || item.scope) })) };
  }, [taskId, targetId, adapter, client]);
  return <NativePicker key={scope} kind="技能" owner={client} scope={scope} load={load} selected={selected} select={select} disabled={disabled} onDismiss={onDismiss} onQueryChange={onQueryChange} />;
}
