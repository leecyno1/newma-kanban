import { useRef, useState } from "react";
import type { CodeReviewTarget, createLocalSessionClient } from "./local-session-client";
import { ProjectHistory } from "./ProjectHistory";
import { ProjectBranchPicker } from "./ProjectBranchPicker";

export function reviewScopeLabel(target?: CodeReviewTarget) {
  return target?.type === "custom" ? "自定义审查" : target?.type === "baseBranch" ? "对比基准分支 " + target.branch : target?.type === "commit" ? "提交 " + target.sha : "全部未提交改动（含已暂存及未跟踪文件）";
}

export function TaskCodeReview({ disabled, project, model, submit, history, branches }: {
  disabled: boolean; project: string; model: string; submit: (target: CodeReviewTarget) => Promise<boolean | undefined>;
  history?: { taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient> };
  branches?: { taskId: string; targetId: string; client: ReturnType<typeof createLocalSessionClient> };
}) {
  const [open, setOpen] = useState(false), [type, setType] = useState<CodeReviewTarget["type"]>("uncommittedChanges");
  const [reference, setReference] = useState(""), [instructions, setInstructions] = useState("");
  const [selectedCommit, setSelectedCommit] = useState<{ sha: string; subject: string }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const referenceInput = useRef<HTMLInputElement>(null);
  const value = reference.trim();
  const valid = type === "custom" ? !!instructions.trim() && instructions.length <= 8000
    : type === "uncommittedChanges" || (type === "commit" ? /^[a-fA-F0-9]{7,64}$/.test(value) : !!value && !value.startsWith("-") && !/[\s\x00-\x1f]/.test(value));
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  return <div className="kb-context-control">
    <button ref={trigger} type="button" data-kb-review-trigger disabled={disabled} aria-expanded={open} onClick={() => setOpen(value => !value)}>代码审查</button>
    {open && <div role="group" aria-label="代码审查设置" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
      <small>{project} · {model || "Codex 审查默认模型"} · 只读审查，可能计费；保留未发草稿，不自动修复或提交。</small>
      <label>审查范围<select aria-label="审查范围" value={type} disabled={disabled} onChange={event => { setType(event.target.value as CodeReviewTarget["type"]); setReference(""); }}>
        <option value="uncommittedChanges">全部未提交改动</option><option value="baseBranch">对比基准分支</option><option value="commit">指定提交</option><option value="custom">自定义审查</option>
      </select></label>
      {type === "custom" && <textarea aria-label="审查要求" autoFocus rows={3} value={instructions} maxLength={8000} disabled={disabled}
        placeholder="例如：检查 src/api 的并发问题；对比 main，重点检查接口兼容性。" onChange={event => setInstructions(event.target.value)} />}
      {(type === "baseBranch" || type === "commit") && <input ref={referenceInput} aria-label={type === "commit" ? "审查提交编号" : "审查基准分支"} value={reference} maxLength={200} disabled={disabled}
        placeholder={type === "commit" ? "提交 SHA，至少7位" : "填写已有基准分支"} onChange={event => setReference(event.target.value)} />}
      {type === "commit" && selectedCommit?.sha === value && <small>已选提交：{selectedCommit.subject || "（无提交标题）"}</small>}
      {type === "baseBranch" && branches && <ProjectBranchPicker {...branches} disabled={disabled} selected={value}
        select={setReference} returnFocus={() => referenceInput.current?.focus({ preventScroll: true })} />}
      {type === "commit" && history && <ProjectHistory {...history} active={!disabled} chooseCommit={(sha, subject) => {
        setReference(sha); setSelectedCommit({ sha, subject }); referenceInput.current?.focus({ preventScroll: true });
      }} />}
      <small>{type === "custom" ? "请写明文件、比较范围和关注点；不会自动叠加其他审查范围。只读，不自动修复。" : type === "uncommittedChanges" ? "包括已暂存、未暂存和未跟踪文件；包含其他工具的改动，不只本卡成果。" : "仅审查当前所选工程，不切换 Git 分支或改动文件。"}</small>
      <button type="button" disabled={disabled || !valid} onClick={() => {
        const target: CodeReviewTarget = type === "custom" ? { type, instructions: instructions.trim() } : type === "uncommittedChanges" ? { type } : type === "commit" ? { type, sha: value } : { type, branch: value };
        void submit(target).then(accepted => { if (accepted) setOpen(false); });
      }}>确认开始审查</button><button type="button" data-kb-operation-close disabled={disabled} onClick={close}>取消审查</button>
    </div>}
  </div>;
}
