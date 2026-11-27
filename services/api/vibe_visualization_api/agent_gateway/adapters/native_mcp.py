"""Explicitly selected native MCP definitions; never expose configuration secrets."""
from __future__ import annotations

import json
import os
import re
import tomllib
from pathlib import Path


class NativeMcpRegistry:
    def __init__(self, home=None):
        self.home = Path(home or Path.home())
        self.codex_home = Path(os.environ.get("CODEX_HOME", self.home / ".codex")) if home is None else self.home / ".codex"

    def _entries(self, workspace):
        root = Path(workspace).resolve()
        entries = {}
        try:
            codex_path = self.codex_home / "config.toml"
            codex = tomllib.loads(codex_path.read_text()) if codex_path.is_file() else {}
            claude_path = self.home / ".claude.json"
            claude = json.loads(claude_path.read_text()) if claude_path.is_file() else {}
            project_path = root / ".mcp.json"
            project = json.loads(project_path.read_text()) if project_path.is_file() else {}
            sources = [("codex", "Codex", codex.get("mcp_servers", {})),
                       ("claude", "Claude", claude.get("mcpServers", {})),
                       ("project", "Claude 工程", {**claude.get("projects", {}).get(str(root), {}).get("mcpServers", {}), **project.get("mcpServers", {})})]
            for source, label, servers in sources:
                for name, raw in servers.items():
                    if not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", name) or not isinstance(raw, dict) or raw.get("enabled") is False:
                        continue
                    native_name = "desk_" + source + "_" + name
                    if raw.get("command") and isinstance(raw["command"], str):
                        config = {key: raw[key] for key in ("command", "args", "env") if key in raw}
                        config["type"] = "stdio"
                        env = dict(config.get("env", {}))
                        for key in raw.get("env_vars", []):
                            if key in os.environ:
                                env[key] = os.environ[key]
                        if env:
                            config["env"] = env
                    elif isinstance(raw.get("url"), str) and raw["url"].startswith(("https://", "http://")):
                        headers = dict(raw.get("headers", raw.get("http_headers", {})))
                        if key := raw.get("bearer_token_env_var"):
                            if key not in os.environ:
                                continue
                            headers["Authorization"] = "Bearer " + os.environ[key]
                        config = {"type": "sse" if raw.get("type") == "sse" else "http", "url": raw["url"], **({"headers": headers} if headers else {})}
                    else:
                        continue
                    # cwd/tool filters/remote-managed entries need explicit adaptation,
                    # not a silent change of semantics when importing another CLI.
                    if any(raw.get(key) for key in ("cwd", "enabled_tools", "disabled_tools")):
                        continue
                    entries[source + ":" + name] = {"name": native_name, "label": name, "source": label, "config": config}
        except (OSError, ValueError, TypeError, AttributeError):
            raise ValueError("本机 MCP 配置暂不可读，请在原 CLI 核验配置；未启动工具") from None
        return entries

    def options(self, workspace):
        return [{"id": key, "label": value["label"], "source": value["source"], "transport": value["config"]["type"]}
                for key, value in self._entries(workspace).items()]

    def resolve(self, workspace, selected):
        if not isinstance(selected, list) or len(selected) > 16 or any(not isinstance(name, str) for name in selected) or len(set(selected)) != len(selected):
            raise ValueError("MCP 选择无效，请重新选择本机已配置工具")
        entries = self._entries(workspace)
        if any(key not in entries for key in selected):
            raise ValueError("所选 MCP 配置已变化或不可用，未启动工具；请刷新选择")
        return {entries[key]["name"]: entries[key]["config"] for key in selected}
