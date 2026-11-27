import { useSyncExternalStore, type KeyboardEvent } from "react";
import { composerStorage } from "./composer-storage";
import { scopedComposerRecords } from "./conversation-cache";

export type SendMode = "enter" | "mod-enter";
type Preference = "default" | SendMode;
type Entry = { value: { preference: Preference; error: string }; listeners: Set<() => void> };
const records = scopedComposerRecords<Entry>();

export function useSendShortcut(client: object, fallback: SendMode) {
  const storage = composerStorage(client, "preferences", "send-shortcut"), cache = records(client);
  if (!cache.has("send-shortcut")) {
    const saved = storage.read<{ preference: Preference }>();
    const preference = saved.value?.preference;
    cache.set("send-shortcut", { value: { preference: preference === "enter" || preference === "mod-enter" ? preference : "default", error: saved.error || "" }, listeners: new Set() });
  }
  const entry = cache.get("send-shortcut")!;
  const value = useSyncExternalStore(listener => { entry.listeners.add(listener); return () => { entry.listeners.delete(listener); }; }, () => entry.value);
  return { ...value, fallback, mode: value.preference === "default" ? fallback : value.preference,
    setPreference(preference: Preference) {
      const error = storage.save(preference === "default" ? undefined : { preference });
      entry.value = { preference, error };
      entry.listeners.forEach(listener => listener());
    } };
}

export function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>, mode: SendMode) {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || (event.ctrlKey && event.metaKey) || event.nativeEvent.isComposing || event.keyCode === 229) return false;
  const command = event.metaKey || event.ctrlKey;
  return mode === "enter" ? !command : command;
}

export function SendShortcutSelect({ value }: { value: ReturnType<typeof useSendShortcut> }) {
  return <label className="kb-send-shortcut" title={value.error || "设置本标签页的发送快捷键，不会发送当前草稿"}>
    <span>发送键</span><select aria-label="发送快捷键" value={value.preference} onChange={event => value.setPreference(event.target.value as Preference)}>
      <option value="default">默认 · {value.fallback === "enter" ? "Enter" : "⌘/Ctrl+Enter"}</option><option value="enter">Enter</option><option value="mod-enter">⌘/Ctrl+Enter</option>
    </select>{value.error && <small role="status">设置未保存</small>}
  </label>;
}
