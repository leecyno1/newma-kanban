import { memo, useState } from "react";
import type { CodexWatchFile } from "./local-session-client";
import type { CodexWatchFilesItem } from "./codex-watch-model";
import { CodeDiff } from "./CodeDiff";
import { ToolTextOutput } from "./ToolTextOutput";

const statuses = { inProgress: "处理中", completed: "已完成", failed: "失败", declined: "已拒绝" } as const;
const kinds = { add: "新增", update: "修改", delete: "删除" } as const;

export const CodexFileDetail = memo(function CodexFileDetail({ file }: { file: CodexWatchFile }) {
  const [open, setOpen] = useState(false);
  const numberedDiff = file.kind === "update" && !file.truncated && /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(file.diff);
  const label = file.kind === "add" ? "新增内容" : file.kind === "delete" ? "删除前内容" : "变更原文";
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{kinds[file.kind]} · <code>{file.path}</code>{file.movePath && <> → <code>{file.movePath}</code></>}{file.truncated && <small> 路径或内容已截断</small>}</summary>
    {open && (file.diff ? numberedDiff ? <CodeDiff diff={file.diff} stableViewport /> : <ToolTextOutput label={label} text={file.diff}
      note={file.truncated ? "（已截断）" : undefined} /> : <small>{file.truncated ? "内容超出展示上限，请在原端查看。" : "原端未提供文本内容。"}</small>)}
  </details>;
});

export const CodexWatchFiles = memo(function CodexWatchFiles({ item }: { item: CodexWatchFilesItem }) {
  const [open, setOpen] = useState(false);
  const status = item.stale && !item.complete ? "结果未确认" : statuses[item.status];
  return <article className="kb-codex-command kb-codex-files" aria-label="Codex 文件变更">
    <details onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>文件变更 · {status} · {item.files.length}{item.filesTruncated ? "+" : ""} 个文件 <small>{item.recovered ? "原会话回读 · " : ""}详情可能包含敏感信息</small></summary>
      {open && <div className="kb-source-tool-output">
        {item.partial && <small className="kb-history-note">接入前的状态未显示。</small>}
        {item.stale && !item.complete && <small className="kb-history-note">实时更新已停止，执行结果未确认。</small>}
        {item.status === "inProgress" && <small className="kb-history-note">变更仍在处理，尚不能认定已应用。</small>}
        {item.filesTruncated && <small className="kb-history-note">部分文件未展示，请在原端查看。</small>}
        {item.files.map((file, index) => <CodexFileDetail key={JSON.stringify([file.path, index])} file={file} />)}
        {!item.files.length && <small>原端未提供文件清单。</small>}
        <small className="kb-history-note">这是原端事件记录，不代表文件当前状态。</small>
      </div>}
    </details>
  </article>;
});
