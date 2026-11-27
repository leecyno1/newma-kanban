"""The board's explicit Claude tool boundary, optionally narrowed by a role."""
from .claude_tasks import TASK_TOOLS


ROLE_TOOLS = frozenset(("Read", "Glob", "Grep", "AskUserQuestion", "Edit", "Write", "Bash",
    "Agent", "SendMessage", "WebSearch", "WebFetch", *TASK_TOOLS))


def role_tools(value):
    tools = [part.strip() for part in value.split(",")] if isinstance(value, str) else value
    if not isinstance(tools, list) or not tools or any(not isinstance(tool, str) or tool not in ROLE_TOOLS for tool in tools):
        raise ValueError("角色工具须为已接入工具名称的非空列表或逗号分隔文本；暂不支持通配符、MCP名称或授权规则")
    return list(dict.fromkeys(tools))


def mode_tools(*, editable=False, planning=False, web_tools=False, native_agent=None):
    tools = ["Read", "Glob", "Grep", "AskUserQuestion"]
    if planning:
        tools += ["Edit", "Write", "ExitPlanMode"]
    elif editable:
        tools += ["Edit", "Write", "Bash"]
    if editable:
        tools += ["Agent", "SendMessage"]
    if web_tools:
        tools += ["WebSearch", "WebFetch"]
    tools += TASK_TOOLS
    if native_agent is not None and "tools" in native_agent:
        requested = role_tools(native_agent["tools"])
        tools = [tool for tool in tools if tool in requested]
        if not tools:
            raise ValueError("角色工具与本轮模式没有交集，请切换角色或模式；未启动CLI")
    return tools
