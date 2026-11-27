"""Native review targets; custom instructions stay in the read-only review RPC."""
import re


def review_target(value):
    if not isinstance(value, dict):
        raise ValueError("请选择代码审查范围")
    kind = value.get("type")
    if kind == "uncommittedChanges" and set(value) == {"type"}:
        return {"type": kind}
    if kind == "baseBranch" and set(value) == {"type", "branch"}:
        branch = value["branch"]
        if isinstance(branch, str) and 1 <= len(branch) <= 200 and not branch.startswith("-") and not re.search(r"[\s\x00-\x1f]", branch):
            return {"type": kind, "branch": branch}
    if kind == "commit" and set(value) == {"type", "sha"}:
        if isinstance(value["sha"], str) and re.fullmatch(r"[a-fA-F0-9]{7,64}", value["sha"]):
            return {"type": kind, "sha": value["sha"], "title": None}
    if kind == "custom" and set(value) == {"type", "instructions"}:
        instructions = value["instructions"]
        if isinstance(instructions, str) and instructions.strip() and len(instructions) <= 8000:
            return {"type": kind, "instructions": instructions}
    raise ValueError("审查范围无效，请选择未提交改动、基准分支、有效提交编号或填写审查要求")
