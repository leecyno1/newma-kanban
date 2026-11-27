import { memo, type ReactElement } from "react";
import { ConversationMessage } from "./ConversationMessage";
import { SourceLiveToolSteps } from "./SourceLiveToolSteps";
import { SourceMessageText, type ReadMessageText } from "./SourceMessageText";
import type { LocalMessage, SourceLiveToolDetail } from "./local-session-client";

type Props = {
  message: LocalMessage; index: number; sourceId?: string; agentLabel: string;
  immediate: boolean; searchQuery: string; match: boolean; active: boolean; streaming?: boolean; deferLayout?: boolean;
  taskId?: string; sid?: string | null; fileTargetId?: string | null; live: boolean; historyTools?: boolean;
  loadToolDetail: (messageId: string, partId: string, signal: AbortSignal, window: "head" | "tail", cursor?: string) => Promise<SourceLiveToolDetail>;
  loadText?: ReadMessageText;
};

export const SourceConversationMessage = memo(function SourceConversationMessage({ message, index, sourceId, agentLabel, immediate,
  searchQuery, match, active, streaming = false, deferLayout = false, taskId, sid, fileTargetId, live, historyTools = false, loadToolDetail, loadText }: Props) {
  return <ConversationMessage {...message} index={index} immediate={immediate} searchQuery={searchQuery} streaming={streaming}
    deferLayout={deferLayout} windowed={deferLayout && !message.tools?.some(tool => tool.status === "running" || tool.status === "pending")}
    messageKey={message.id ? `${sourceId}:${message.id}` : message.timestamp ? JSON.stringify([message.role, message.timestamp]) : undefined}
      label={message.role === "user" ? "你" : !message.text && message.tools?.length ? "工具执行" : agentLabel} match={match} active={active}
      leading={controlsVisible => controlsVisible && live && message.truncated && message.textDetailAvailable && message.id && loadText && <SourceMessageText
        key={JSON.stringify([taskId, sid, fileTargetId, message.id])} messageId={message.id} preview={message.text} role={message.role} read={loadText} />}>
    {controlsVisible => !!message.tools?.length && <SourceLiveToolSteps key={`${taskId}:${sid}:${message.id}`} tools={message.tools} truncated={message.toolsTruncated} searchQuery={searchQuery}
      detailsVisible={controlsVisible} targetId={fileTargetId} messageId={message.id} loadDetail={live || historyTools ? loadToolDetail : undefined} />}
  </ConversationMessage>;
});

type SharedMessageProps = Omit<Props, "message" | "index" | "immediate" | "deferLayout" | "searchQuery" | "match" | "active" | "streaming">;

/** One renderer per source/context; old immutable messages do not need fresh JSX for each reply delta. */
export function createSourceMessageRenderer(shared: SharedMessageProps) {
  let previous: ReactElement<Props>[] = [];
  return (messages: LocalMessage[], query: string, highlighted: ReadonlySet<number>, streamingIndex: number) => {
    const next = messages.map((message, index) => {
      const immediate = index >= messages.length - 3, deferLayout = messages.length >= 60 && !immediate;
      const match = highlighted.has(index), searchQuery = match ? query : "", streaming = index === streamingIndex;
      const old = previous[index];
      if (old && old.props.message === message && old.props.immediate === immediate && old.props.deferLayout === deferLayout
        && old.props.searchQuery === searchQuery && old.props.match === match && old.props.streaming === streaming) return old;
      return <SourceConversationMessage key={message.id ? `${shared.sourceId}:${message.id}` : String(index) + message.timestamp}
        message={message} index={index} sourceId={shared.sourceId} agentLabel={shared.agentLabel}
        immediate={immediate} deferLayout={deferLayout} searchQuery={searchQuery} match={match} active={false} streaming={streaming}
        taskId={shared.taskId} sid={shared.sid} fileTargetId={shared.fileTargetId} live={shared.live} historyTools={shared.historyTools}
        loadToolDetail={shared.loadToolDetail} loadText={shared.loadText} />;
    });
    previous = next;
    return next;
  };
}
