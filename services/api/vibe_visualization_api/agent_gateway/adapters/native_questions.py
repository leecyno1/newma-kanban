"""Shared presentation/answer contract; native wire responses stay in adapters."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field


@dataclass
class NativeQuestion:
    native_id: object
    questions: list
    context: dict = field(default_factory=dict)
    answers: list = field(default_factory=list)
    rejected: bool = False
    status: str = "pending"
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    future: asyncio.Future | None = None


def question_prompts(items, *, claude=False):
    if not isinstance(items, list) or not 1 <= len(items) <= 8:
        raise ValueError("原生问题格式不可用")
    prompts, identities = [], set()
    for item in items:
        if not isinstance(item, dict) or item.get("isSecret"):
            raise ValueError("看板不接收需要保密输入的问题，请在原工具处理")
        text = item.get("question")
        identity = text if claude else item.get("id")
        if not isinstance(text, str) or not text.strip() or len(text) > 4000 or not isinstance(identity, str) or not identity or identity in identities:
            raise ValueError("原生问题内容或身份不可用")
        identities.add(identity)
        options = item.get("options") or []
        if not isinstance(options, list) or len(options) > 32 or any(
                not isinstance(o, dict) or not isinstance(o.get("label"), str) or not o["label"].strip() or len(o["label"]) > 4000
                or not isinstance(o.get("description", ""), str) for o in options):
            raise ValueError("原生问题选项不可用")
        if len({o["label"] for o in options}) != len(options):
            raise ValueError("原生问题选项重复")
        if not claude and item.get("isOther") and options and not any(o["label"] == "None of the above" for o in options):
            options = [*options, {"label": "None of the above", "description": "以上都不是，也可以输入自己的回答"}]
        prompts.append({"question": text, "header": str(item.get("header") or "")[:100],
                        "options": [{"label": o["label"], "description": o.get("description", "")[:4000]} for o in options],
                        "multiple": bool(item.get("multiSelect")) if claude else False, "custom": True})
    return prompts


def validate_answers(prompts, answers, reject=False):
    if reject:
        if answers != []:
            raise ValueError("跳过问题不能同时提交答案")
        return
    if not isinstance(answers, list) or len(answers) != len(prompts):
        raise ValueError("请逐题回答")
    for prompt, values in zip(prompts, answers):
        if isinstance(values, list) and not values and (prompt.get("required") is False
                or prompt.get("field", {}).get("type") == "array" and not prompt["field"].get("minItems")):
            continue
        if not isinstance(values, list) or not 1 <= len(values) <= 32 or (not prompt.get("multiple") and len(values) != 1):
            raise ValueError("请按问题要求选择单个或多个答案")
        exact_text = prompt.get("field", {}).get("type") == "string" and prompt.get("custom") is not False
        if any(not isinstance(v, str) or not (v if exact_text else v.strip()) or len(v) > 4000 for v in values) or len(set(values)) != len(values):
            raise ValueError("答案不能为空、重复或超过4000字")
        labels = {option["label"] for option in prompt["options"]}
        if prompt.get("custom") is False and any(v not in labels for v in values):
            raise ValueError("此题只接受提供的选项")
