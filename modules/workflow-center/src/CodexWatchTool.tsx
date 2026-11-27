import { memo, useState } from "react";
import type { CodexWatchToolItem } from "./codex-watch-model";
import { ToolTextOutput } from "./ToolTextOutput";

const kinds = { mcp: "MCP", dynamic: "动态工具", web: "网页" };

/** Tool payloads are plain text and mounted only when expanded. No tool is invoked here. */
export const CodexWatchTool = memo(function CodexWatchTool({ item }: { item: CodexWatchToolItem }) {
  const [open, setOpen] = useState(false);
  const unknown = item.stale && !item.complete || item.complete && item.status === "inProgress";
  const status = unknown ? "结果未确认" : item.status === "failed" ? "失败" : item.complete ? "已结束" : "运行中";
  return <article className="kb-codex-command kb-codex-tool" aria-label="Codex 工具调用">
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{kinds[item.toolKind]} · {item.name} · {status}{item.recovered && <small> · 原会话回读</small>}{item.recordOutput && <small> · 已找回输出</small>}</summary>
      {open && <div className="kb-source-tool-output">
        {item.partial && <small className="kb-history-note">接入前的工具信息可能缺失。</small>}
        {unknown && <small className="kb-history-note">尚未收到可确认的执行结果，不会自动重试。</small>}
        {item.durationMs !== null && <p>原端报告耗时 {item.durationMs} ms</p>}
        {item.arguments !== null && <ToolTextOutput label="工具参数" text={item.arguments} />}
        {item.progress && <ToolTextOutput label="最近工具进度" text={item.progress}
          note={item.progressTruncated ? "（已截断）" : undefined} />}
        {item.output !== null ? <ToolTextOutput label="工具结果" text={item.output} />
          : item.complete && <small>原端未提供可显示的文本结果。</small>}
        {item.error !== null && <ToolTextOutput label="工具错误" text={item.error} />}
        {item.recordOutput && <><ToolTextOutput label="原记录输出" text={item.recordOutput.text}
          note={item.recordOutput.truncated ? "（已截断）" : undefined} />
          <small className="kb-history-note">原记录未保存完整执行状态；已找回输出，但不能据此判定成功。</small></>}
        {item.truncated && <small className="kb-history-note">部分信息已截断，完整内容请在原端核对。</small>}
        {item.nonTextOmitted && <small className="kb-history-note">包含图片、音频或资源等非文本结果，当前未展开。</small>}
        <small className="kb-history-note">仅显示原端工具记录，可能包含敏感信息；不会自动打开链接或执行结果内容。</small>
      </div>}
    </details>
  </article>;
});
