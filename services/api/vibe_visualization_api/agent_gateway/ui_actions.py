import json
import re
from typing import Any


ACTION_BLOCK = re.compile(
    r"<vibedesk_actions>\s*(\[.*?\])\s*</vibedesk_actions>",
    re.DOTALL,
)
ACTION_ID = re.compile(r"^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$")

UI_ACTION_PROMPT = """7. 页面动作使用返回协议，不是需要你查找或直接调用的 CLI/MCP 工具。用户明确要求执行当前页面的业务操作（包括分析、核对、查询、刷新或修改），且页面 actions 中对应动作可用时，在正常中文回答末尾返回：
<vibedesk_actions>[{"actionId":"动作ID","input":{}}]</vibedesk_actions>
Desk 会解析此标签，检查权限并调用当前页面 handler；不需要你打开、接管浏览器或直接请求后端。问答模式禁止你直接写文件/外部系统，不妨碍返回用户明确要求的页面动作请求；执行与确认仍由 Desk 和页面负责。
只允许使用当前页面 actions 中真实存在且 available 不为 false 的 id 作为 actionId；input 必须符合其 inputSchema，复用当前可见条件时优先传 {}，不得捏造隐藏参数；最多 8 个。动作请求不代表执行成功，执行前只能说明将请求执行，不得声称已经核对、修改或完成；后续依据页面回传的新状态判断结果。
只读分析、缺少授权意图或没有可用对应动作时不要输出标签，并说明必要的缺口。不要把动作标签放进 Markdown 代码块。"""


def _normalize_action_input(
    action_id: str,
    input_data: dict[str, Any],
) -> dict[str, Any]:
    if (
        action_id == "creator.editor.review-proposal"
        and input_data.get("decision") == "approved"
    ):
        return {**input_data, "decision": "applied"}
    return input_data


def extract_ui_actions(answer: str) -> tuple[str, list[dict[str, Any]]]:
    matches = list(ACTION_BLOCK.finditer(answer))
    if not matches:
        return answer.strip(), []
    actions: list[dict[str, Any]] = []
    for match in matches[-2:]:
        try:
            parsed = json.loads(match.group(1))
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(parsed, list):
            continue
        for item in parsed:
            if not isinstance(item, dict):
                continue
            action_id = item.get("actionId")
            input_data = item.get("input", {})
            if (
                isinstance(action_id, str)
                and ACTION_ID.fullmatch(action_id)
                and isinstance(input_data, dict)
            ):
                actions.append(
                    {
                        "actionId": action_id,
                        "input": _normalize_action_input(action_id, input_data),
                    }
                )
            if len(actions) >= 8:
                break
    clean = ACTION_BLOCK.sub("", answer).strip()
    return clean, actions
