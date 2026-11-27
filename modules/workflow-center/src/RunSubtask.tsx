import { memo, useState } from "react";
import type { createLocalSessionClient } from "./local-session-client";
import { connectionRecords, rememberConversation } from "./conversation-cache";

const stops = connectionRecords<string>();

export const RunSubtask = memo(function RunSubtask({ client, taskId, runId, subtaskId, itemId, subtaskRunId, name, available }: {
  client: ReturnType<typeof createLocalSessionClient>; taskId: string; runId: string; subtaskId: string; itemId: string; subtaskRunId?: string; name: string; available: boolean;
}) {
  const key = JSON.stringify([taskId, runId, subtaskId, itemId, subtaskRunId]), records = stops(client);
  const [local, setLocal] = useState(() => ({ client, key, label: records.get(key) || "" }));
  const label = local.client === client && local.key === key ? local.label : records.get(key) || "";
  async function stop() {
    if (!available || records.has(key)) return;
    const update = (label: string) => { rememberConversation(records, key, label); setLocal({ client, key, label }); };
    update("停止中…");
    try {
      const receipt = await client.stopRunSubtask(taskId, runId, subtaskId, { itemId, ...(subtaskRunId ? { subtaskRunId } : {}) });
      update(receipt.subtaskId === subtaskId && ["requested", "cancelled", "completed", "failed"].includes(receipt.status) ? "等待停止回读" : "停止待核验");
    } catch {
      update("停止待核验");
    }
  }
  return <button className="kb-subtask-stop" disabled={!available || !!label}
    aria-label={`停止子任务：${name}`} title={label ? "以任务状态回读为准，不会自动重复发送" : "仅停止此子任务，其他任务继续"}
    onClick={event => { event.preventDefault(); event.stopPropagation(); void stop(); }}>{label || "停止子任务"}</button>;
});
