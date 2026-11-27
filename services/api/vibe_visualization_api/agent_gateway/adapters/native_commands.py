"""Explicit local command definitions, never whole CLI settings or plugins."""
from __future__ import annotations

import os
import re
import tempfile
from pathlib import Path

import yaml

from . import opencode_agent_config
from .claude_tools import role_tools


def shell_preprocessing(text):
    return bool(re.search(r"!`[^`]+`|```!\s*\n?", text))


def validate_opencode_command(command, arguments, *, agent=None):
    """Preview pinned 1.19.4 substitution only to detect pre-model shell execution."""
    expected_agents = (agent,) if agent else (None, "desk")
    if command.get("agent") not in expected_agents or command.get("model") or command.get("subtask"):
        raise ValueError("原生命令会覆盖所选Agent/模型或建立子任务，尚未发送")
    template = command.get("template", "")
    if any(value in arguments for value in ("$$", "$&", "$`", "$'")):
        raise ValueError("参数包含原生替换控制符，请改写参数后发送")
    numbers = [int(n) for n in re.findall(r"\$(\d+)", template)]
    if 0 in numbers:
        raise ValueError("命令包含不支持的$0占位符，请在来源定义中调整")
    tokens = [re.sub(r"^[\"']|[\"']$", "", token) for token in re.findall(r'''(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)''', arguments, re.I)]
    highest = max(numbers, default=0)
    def positional(match):
        n = int(match[1])
        return " ".join(tokens[n - 1:]) if n == highest else tokens[n - 1] if n <= len(tokens) else ""
    preview = re.sub(r"\$(\d+)", positional, template).replace("$ARGUMENTS", arguments)
    if not numbers and "$ARGUMENTS" not in template and arguments.strip():
        preview += "\n\n" + arguments
    if shell_preprocessing(preview):
        raise ValueError("命令与参数组合后包含Shell预处理，尚未发送")


class NativeCommands:
    def __init__(self, kind, home=None):
        self.kind, self.home = kind, Path(home or Path.home())
        self.claude = Path(os.environ.get("CLAUDE_CONFIG_DIR", self.home / ".claude")) if home is None else self.home / ".claude"
        self.opencode = (Path(os.environ.get("XDG_CONFIG_HOME", self.home / ".config")) if home is None else self.home / ".config") / "opencode"

    def entries(self, workspace):
        root = Path(workspace).resolve()
        roots = [("user", self.claude if self.kind == "claude" else self.opencode),
                 ("project", root / (".claude" if self.kind == "claude" else ".opencode")),
                 ("shared-user", self.home / ".agents"), ("shared-project", root / ".agents")]
        if self.kind == "opencode":
            roots += [("claude-user", self.claude), ("claude-project", root / ".claude")]
        result, roles = {}, None
        for scope, directory in roots:
            folders = ("commands", "skills") if self.kind == "claude" else ("command", "commands", "skill", "skills")
            for folder in folders:
                source = "skill" if folder in {"skill", "skills"} else "command"
                base = directory / folder
                if scope.startswith("shared") and source != "skill":
                    continue
                for path in sorted(base.glob("**/SKILL.md" if source == "skill" else "**/*.md")):
                    relative = path.relative_to(base).as_posix()
                    key = scope + ":" + folder + ":" + relative
                    label = path.parent.name if source == "skill" else relative.removesuffix(".md")
                    entry = {"id": key, "name": label, "description": "", "argumentHint": "", "source": source,
                             "scope": scope, "enabled": True, "path": path, "metadata": {}, "body": "", "raw": ""}
                    try:
                        if path.stat().st_size > 512 * 1024:
                            raise ValueError("定义超过512KB，请在原CLI中使用")
                        raw = path.read_text(encoding="utf-8")
                        match = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)", raw, re.S)
                        meta = yaml.safe_load(match[1]) or {} if match else {}
                        if not isinstance(meta, dict):
                            raise ValueError("命令前置信息不是对象")
                        body = raw[match.end():] if match else raw
                        entry.update(raw=raw, body=body, metadata=meta, name=str(meta.get("name") or label) if source == "skill" else label,
                                     description=str(meta.get("description") or ""), argumentHint=str(meta.get("argument-hint") or ""))
                        reason = self.unsupported(meta, body)
                        if reason:
                            raise ValueError(reason)
                        if self.kind == "opencode" and meta.get("agent") not in (None, "desk"):
                            if source != "command":
                                raise ValueError("技能自带Agent尚未适配，请使用原生命令引用角色")
                            if roles is None:
                                roles = opencode_agent_config.agent_definitions(self.opencode, workspace)
                            entry["agentConfig"] = opencode_agent_config.select_agent(meta["agent"], roles)
                            entry["agentName"] = meta["agent"]
                            entry["description"] = f"Agent · {meta['agent']}" + (" · " + entry["description"] if entry["description"] else "")
                    except (OSError, UnicodeError, yaml.YAMLError, ValueError) as error:
                        entry.update(enabled=False, reason=str(error) if isinstance(error, ValueError) else "定义暂不可读，请在原CLI核验")
                    result[key] = entry
        return result

    def unsupported(self, meta, body):
        if shell_preprocessing(body):
            return "包含发送前Shell预处理，暂不绕过看板审批执行"
        if self.kind == "opencode" and re.search(r"\$0(?!\d)", body):
            return "包含不支持的$0占位符，请在来源定义中调整"
        if meta.get("user-invocable") is False:
            return "定义禁止用户直接调用"
        if meta.get("model") or meta.get("variant") or meta.get("effort"):
            return "定义会覆盖当前模型参数，请先在来源定义中调整"
        if meta.get("subtask") or meta.get("background") or meta.get("context") not in (None, "inline") or (self.kind != "opencode" and meta.get("agent") not in (None, "desk")):
            return "定义要求独立Agent或后台子任务，尚未适配"
        if self.kind == "claude" and any(meta.get(k) for k in ("allowed-tools", "hooks", "mcp-servers")):
            return "定义自带授权、Hook或服务，尚未接入逐次确认"
        return ""

    def agent(self, workspace, name):
        """Import one explicit role, not the user's full CLI configuration."""
        if self.kind == "opencode":
            return opencode_agent_config.select_agent(name, opencode_agent_config.agent_definitions(self.opencode, workspace))
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*", name):
            raise ValueError("命令的Agent名称未适配，请使用独立Markdown角色定义")
        selected = None
        roots, folders = self._agent_roots(workspace)
        for root in roots:
            matches = [path for folder in folders if (path := root / folder / (name + ".md")).is_file()]
            if len(matches) > 1:
                raise ValueError("同一范围有多个同名Agent定义，请先在原CLI中整理")
            if matches:
                selected = matches[0]
        if selected is None:
            raise ValueError("未找到命令引用的Agent Markdown定义；不继承整个CLI配置")
        if selected.stat().st_size > 512 * 1024:
            raise ValueError("Agent定义超过512KB，请在原CLI中使用")
        raw = selected.read_text(encoding="utf-8")
        match = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)", raw, re.S)
        meta = yaml.safe_load(match[1]) or {} if match else {}
        if not isinstance(meta, dict):
            raise ValueError("Agent前置信息不是对象")
        if set(meta) - {"name", "description", "model", "tools"} or meta.get("model") not in (None, "inherit"):
            raise ValueError("角色自带模型、权限或其他未适配配置，不能静默覆盖看板设置")
        if not isinstance(meta.get("description"), str) or not meta["description"].strip():
            raise ValueError("Claude角色缺少description，请先在来源定义中补充")
        return {"description": meta["description"], "prompt": raw[match.end():] if match else raw,
                **({"tools": role_tools(meta["tools"])} if "tools" in meta else {})}

    def _agent_roots(self, workspace):
        return ((self.claude, Path(workspace).resolve() / ".claude"), ("agents",)) if self.kind == "claude" else (
            (self.opencode, Path(workspace).resolve() / ".opencode"), ("agent", "agents"))

    def agent_options(self, workspace):
        if self.kind == "opencode":
            return opencode_agent_config.agent_options(self.opencode, workspace)
        roots, folders = self._agent_roots(workspace)
        names = {}
        for scope, root in zip(("user", "project"), roots):
            for folder in folders:
                base = root / folder
                for path in sorted(base.glob("**/*.md")):
                    names[path.relative_to(base).as_posix().removesuffix(".md")] = scope
        items = []
        for name, scope in sorted(names.items()):
            item = {"id": name, "name": name, "description": "", "scope": scope, "enabled": True}
            try:
                item["description"] = self.agent(workspace, name).get("description", "")
            except (OSError, UnicodeError, yaml.YAMLError, ValueError) as error:
                item.update(enabled=False, reason=str(error) if isinstance(error, ValueError) else "角色暂不可读，请在原CLI核验")
            items.append(item)
        return {"supported": True, "agents": items,
                "note": "只读当前工程和用户的Markdown角色；选择不发送消息，下次发送生效。角色工具与本轮模式取交集，不扩大权限；模型仍由看板设置，规划使用内置角色。"}

    def options(self, workspace):
        return {"supported": True, "commands": [{k: v for k, v in e.items() if k not in {"path", "metadata", "body", "raw", "agentConfig"}}
                for e in self.entries(workspace).values()],
                "note": "读取当前工程与用户的命令/技能定义；仅本轮选择进入原生CLI，不继承其他插件或全局授权。输入作为参数，下次发送生效。"}

    def select(self, workspace, key, arguments):
        entry = self.entries(workspace).get(key)
        if not entry or not entry["enabled"]:
            raise ValueError((entry or {}).get("reason") or "原生命令已变化或不存在，请刷新选择；尚未发送")
        if shell_preprocessing(arguments):
            raise ValueError("命令参数包含Shell预处理，尚未发送")
        return entry


class CommandSnapshot:
    """One selected definition only, with its relative resources available."""
    def __init__(self, entry):
        self.directory = tempfile.TemporaryDirectory(prefix="newma-native-command-")
        self.path = Path(self.directory.name)
        source = entry["path"]
        if entry["source"] == "skill":
            folder = self.path / "skills" / source.parent.name
            folder.mkdir(parents=True)
            (folder / "SKILL.md").write_text(entry["raw"], encoding="utf-8")
            for resource in source.parent.iterdir():
                if resource.name != "SKILL.md" and resource.name not in {".git", ".DS_Store"}:
                    (folder / resource.name).symlink_to(resource.resolve(), target_is_directory=resource.is_dir())
        else:
            folder = self.path / "commands"
            folder.mkdir()
            (folder / "selected.md").write_text(entry["raw"], encoding="utf-8")
        manifest = self.path / ".claude-plugin"
        manifest.mkdir()
        (manifest / "plugin.json").write_text('{"name":"desk-native"}', encoding="utf-8")

    def close(self):
        self.directory.cleanup()
