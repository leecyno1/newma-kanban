import { useCallback } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { NativePicker, type NativeCatalog } from "./NativePicker";

export function ProjectBranchPicker({ taskId, targetId, client, disabled, selected, select, returnFocus }: {
  taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient>; disabled: boolean;
  selected: string; select: (ref: string) => void; returnFocus: () => void;
}) {
  const load = useCallback(async (signal: AbortSignal): Promise<NativeCatalog> => {
    const result = await client.projectBranches(taskId, targetId, signal);
    return { supported: true, note: result.note, items: result.branches.map(branch => ({
      id: branch.ref, name: branch.name, label: branch.name, description: branch.ref + (branch.current ? " · 当前分支" : ""),
      source: branch.kind === "local" ? "本地" : "远端", enabled: true,
    })) };
  }, [client, taskId, targetId]);
  return <NativePicker key={taskId + ":" + targetId} kind="分支" owner={client} scope={taskId + ":" + targetId}
    load={load} selected={selected ? [selected] : []} select={refs => { if (refs[0]) select(refs[0]); }}
    disabled={disabled} onReturnFocus={returnFocus} />;
}
