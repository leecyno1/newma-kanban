import { composerStorage } from "./composer-storage";
import type { TerminalInfo } from "./local-session-client";

export type NativeFollowRequest = {
  requestId: string; revision: number; authorizeTarget: boolean; targetId: string;
  terminal: { id: string; cwd: string; agent: { tool: "claude" | "opencode"; nativeId: string } };
  observation: NonNullable<TerminalInfo["nativeSession"]>;
};
const unreadable = "上次跟随恢复记录不可读，请先在原卡片或目标卡片核验；不会自动提交或启动 CLI。";

function restoredRequest(value: unknown): NativeFollowRequest | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Partial<NativeFollowRequest>, terminal = v.terminal, observation = v.observation;
  if (typeof v.requestId !== "string" || !/^[a-zA-Z0-9-]{8,100}$/.test(v.requestId)
    || !Number.isSafeInteger(v.revision) || v.revision! < 1 || typeof v.authorizeTarget !== "boolean"
    || typeof v.targetId !== "string" || !v.targetId || !terminal || typeof terminal.id !== "string" || !terminal.id
    || typeof terminal.cwd !== "string" || !terminal.cwd || !["claude", "opencode"].includes(terminal.agent?.tool)
    || typeof terminal.agent.nativeId !== "string" || !terminal.agent.nativeId || !observation
    || typeof observation.nativeId !== "string" || !observation.nativeId || observation.nativeId === terminal.agent.nativeId
    || observation.cwd !== terminal.cwd || !Number.isSafeInteger(observation.observedAt) || observation.observedAt < 0
    || observation.model !== undefined && typeof observation.model !== "string") return;
  // Persist only recovery identity, never the terminal's output, status or permissions.
  return { requestId: v.requestId, revision: v.revision!, authorizeTarget: v.authorizeTarget, targetId: v.targetId,
    terminal: { id: terminal.id, cwd: terminal.cwd, agent: { tool: terminal.agent.tool, nativeId: terminal.agent.nativeId } },
    observation: { nativeId: observation.nativeId, cwd: observation.cwd, observedAt: observation.observedAt,
      ...(observation.model !== undefined ? { model: observation.model } : {}) } };
}

/** This tab and database only. Restoring a confirmation never replays it. */
export function nativeFollowJournal(client: object, taskId: string) {
  const storage = composerStorage(client, "native-follow", taskId);
  function read(): { request?: NativeFollowRequest; error?: string } {
    const saved = storage.read<unknown>();
    if (saved.error) return { error: unreadable };
    if (!saved.value) return {};
    const request = restoredRequest(saved.value);
    return request ? { request } : { error: unreadable };
  }
  return {
    read,
    save(request: NativeFollowRequest) {
      const previous = read();
      if (previous.error) return previous.error;
      const value = restoredRequest(request);
      if (previous.request && previous.request.requestId !== request.requestId)
        return "本卡已有待核验的跟随请求；请重开卡片读取原结果，本次未提交。";
      if (previous.request && JSON.stringify(previous.request) !== JSON.stringify(value))
        return "原跟随确认内容已变化；请核验原请求，本次未提交。";
      return !storage.enabled || !value || storage.save(value)
        ? "跟随记录未能保存，本次未提交；请检查本标签页存储后重新确认。" : "";
    },
    clear(requestId: string) {
      const previous = read();
      if (previous.error || previous.request?.requestId !== requestId) return;
      storage.save(undefined);
    },
  };
}
