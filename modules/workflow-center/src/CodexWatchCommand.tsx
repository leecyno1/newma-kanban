import { memo, useState } from "react";
import type { CodexWatchCommandItem } from "./codex-watch-model";
import { ToolTextOutput } from "./ToolTextOutput";

const statusText = { inProgress: "运行中", completed: "已完成", failed: "失败", declined: "已拒绝" } as const;

/** Keep command output out of the DOM until the user opens it. */
export const CodexWatchCommand = memo(function CodexWatchCommand({ item }: { item: CodexWatchCommandItem }) {
  const [open, setOpen] = useState(false);
  const status = item.stale && !item.complete ? "结果未确认" : statusText[item.status];
  return <article className="kb-codex-command" aria-label="Codex 命令执行">
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>命令 · {status} <small>{item.recovered ? "原会话回读 · " : item.recordOutput ? "已找回输出 · " : ""}详情可能包含敏感信息</small></summary>
      {open && <div className="kb-source-tool-output">
        {item.partial && <small className="kb-history-note">接入前的内容可能缺失，请以原端为准。</small>}
        {item.stale && !item.complete && <small className="kb-history-note">实时更新已停止，执行结果未确认。</small>}
        {item.command ? <ToolTextOutput label="命令" text={item.command} note={item.metadataTruncated ? "（信息已截断）" : undefined} />
          : <small>未收到命令内容。</small>}
        {item.cwd && <p>工作目录：<code>{item.cwd}</code></p>}
        {(item.exitCode !== null || item.durationMs !== null) && <p>{item.exitCode !== null && `退出码 ${item.exitCode}`}
          {item.exitCode !== null && item.durationMs !== null && " · "}{item.durationMs !== null && `耗时 ${item.durationMs} ms`}</p>}
        {item.priorOutput && <><small className="kb-history-note">先前片段与最终快照无法对齐，分别显示；内容可能重叠。</small>
          <ToolTextOutput label="先前实时片段" text={item.priorOutput} /></>}
        {item.output ? <ToolTextOutput label="命令输出" text={item.output} note={item.outputTruncated ? "（仅保留末尾片段）" : undefined} />
          : <small>{item.complete ? "未收到文本输出。" : "等待输出…"}</small>}
        <small className="kb-history-note">原端推送的输出可能不完整，完整记录请在原端核对。</small>
        {item.outputUnavailable && <small className="kb-history-note">原端未提供最终输出快照，以上仅为接收到的片段。</small>}
        {item.recordOutput && <><ToolTextOutput label="原记录输出" text={item.recordOutput.text}
          note={item.recordOutput.truncated ? "（已截断）" : undefined} />
          <small className="kb-history-note">原记录输出与实时片段分别显示，可能重叠；未据文本推断退出状态。</small></>}
      </div>}
    </details>
  </article>;
});
