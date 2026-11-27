"""Small, explicit display projection; never forward arbitrary tool arguments."""
from __future__ import annotations


def _text(value):
    if not isinstance(value, str) or not value:
        return None
    return value if len(value) <= 16000 else value[:16000] + "\n…（内容已截断）"


def codex_tool_details(item: dict) -> dict:
    details = {}
    if item.get("type") == "commandExecution":
        for key in ("command", "cwd"):
            if value := _text(item.get(key)):
                details[key] = value
        code = item.get("exitCode")
        if type(code) is int:
            details["exitCode"] = code
    elif item.get("type") == "webSearch":
        action = item.get("action") if isinstance(item.get("action"), dict) else {}
        if action.get("type") in (None, "search"):
            queries = [action.get("query")]
            if isinstance(action.get("queries"), list):
                queries.extend(action["queries"])
            queries = list(dict.fromkeys(value for query in queries if (value := _text(query)) and value.strip()))
            if not queries and (query := _text(item.get("query"))):
                queries = [query]
            if queries:
                details.update(kind="search", queries=queries[:32])
                if len(queries) > 32:
                    details["queriesTruncated"] = True
        elif action.get("type") in ("openPage", "findInPage"):
            details["kind"] = "fetch"
            if value := _text(action.get("url")):
                details["url"] = value
            if action["type"] == "findInPage" and (value := _text(action.get("pattern"))):
                details["pattern"] = value
    elif item.get("type") == "imageView":
        if value := _text(item.get("path")):
            details.update(kind="read", path=value)
    elif item.get("type") == "sleep":
        duration = item.get("durationMs")
        if type(duration) is int and duration >= 0:
            details["plannedWaitMs"] = duration
    elif item.get("type") == "imageGeneration":
        if value := _text(item.get("savedPath")):
            details.update(kind="read", path=value)
        if value := _text(item.get("revisedPrompt")):
            details["operation"] = value
            if len(item["revisedPrompt"]) > 16000:
                details["operationTruncated"] = True
    duration = item.get("durationMs")
    if item.get("type") != "sleep" and type(duration) is int and duration >= 0:
        details["durationMs"] = duration
    return details


def claude_tool_details(name: str, arguments: object) -> dict:
    if not isinstance(arguments, dict):
        return {}
    if name == "WebSearch" and (query := _text(arguments.get("query"))):
        return {"kind": "search", "queries": [query]}
    if name == "WebFetch" and (url := _text(arguments.get("url"))):
        return {"kind": "fetch", "url": url}
    # File contents, replacements, MCP payloads and environment are not a
    # tool summary. They keep their existing result/approval paths.
    fields = {
        "Read": {"path": "file_path"}, "Edit": {"path": "file_path"},
        "Write": {"path": "file_path"}, "Glob": {"path": "path", "pattern": "pattern"},
        "Grep": {"path": "path", "pattern": "pattern"}, "Bash": {"command": "command"},
    }
    return {target: value for target, source in fields.get(name, {}).items()
            if (value := _text(arguments.get(source))) is not None}


def opencode_tool_details(name: str, arguments: object) -> dict:
    if not isinstance(name, str) or not isinstance(arguments, dict):
        return {}
    # Project only stable built-in tool targets, not file contents, arbitrary
    # MCP arguments, environment variables or input from unknown plugins.
    fields = {
        "bash": ("execute", {"command": "command", "cwd": "workdir"}),
        "read": ("read", {"path": "filePath"}),
        "edit": ("edit", {"path": "filePath"}),
        "write": ("edit", {"path": "filePath"}),
        "glob": ("search", {"path": "path", "pattern": "pattern"}),
        "grep": ("search", {"path": "path", "pattern": "pattern"}),
    }
    if name not in fields:
        return {}
    kind, keys = fields[name]
    values = {target: value for target, source in keys.items()
              if (value := _text(arguments.get(source))) is not None}
    return {"kind": kind, **values} if values else {}
