import { connectionRecords } from "./conversation-cache";
import { composerStorage } from "./composer-storage";

const preferences = connectionRecords<boolean>();

/** Presentation only, scoped to this tab and task database; never a CLI start/claim confirmation. */
export function prefersNativeConversation(client: object, taskId: string) {
  const records = preferences(client);
  if (!records.has(taskId)) {
    const { value } = composerStorage(client, "conversation-view", taskId).read<{ native?: unknown }>();
    records.set(taskId, value?.native === true);
  }
  return records.get(taskId) === true;
}

export function setNativeConversationPreference(client: object, taskId: string, native: boolean) {
  preferences(client).set(taskId, native);
  composerStorage(client, "conversation-view", taskId).save(native ? { native: true } : undefined);
}
