"""Owned Claude Code stream-json process; no attachment to an existing IDE."""
from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import tempfile
from functools import lru_cache
from pathlib import Path
from uuid import UUID, uuid4

from .claude_tasks import read_owned_tasks
from .claude_catalog import model_picker_settings
from .claude_tools import mode_tools
from .claude_ownership import assert_session_available


class ClaudeRequestError(RuntimeError):
    pass


@lru_cache(maxsize=16)
def _subagent_text_support(binary, stamp):
    result = subprocess.run([binary, "--help"], capture_output=True, text=True, timeout=3, check=False)
    return result.returncode == 0 and "--forward-subagent-text" in result.stdout


def supports_subagent_text(binary):
    try:
        info = os.stat(binary)
        return _subagent_text_support(binary, (info.st_ino, info.st_size, info.st_mtime_ns))
    except (OSError, subprocess.SubprocessError):
        return False


@lru_cache(maxsize=16)
def _native_role_support(binary, stamp):
    result = subprocess.run([binary, "--help"], capture_output=True, text=True, timeout=3, check=False)
    return result.returncode == 0 and all(flag in result.stdout for flag in ("--agents", "--agent ", "--system-prompt-snapshot"))


def supports_native_roles(binary):
    try:
        info = os.stat(binary)
        return _native_role_support(binary, (info.st_ino, info.st_size, info.st_mtime_ns))
    except (OSError, subprocess.SubprocessError):
        return False


class ClaudeStream:
    def __init__(self, binary, workspace, session_id, *, resume=False, editable=False, planning=False, model=None, fork_from=None, resume_at=None, mcp_servers=None, effort="low", plugin_dir=None, web_tools=False, file_checkpointing=False, native_agent=None):
        self.binary, self.workspace, self.session_id = binary, workspace, session_id
        self.resume, self.editable, self.model = resume, editable, model
        self.planning = planning
        self.web_tools = web_tools
        self.file_checkpointing = bool(editable or file_checkpointing)
        self.fork_from = fork_from
        self.resume_at = resume_at
        self.mcp_servers = mcp_servers or {}
        self.effort = effort
        self.plugin_dir = plugin_dir
        self.native_agent = native_agent
        self.process = self.reader = None
        self.events = asyncio.Queue()
        self.pending = {}
        self.initial_tasks = None
        self.task_restore_unavailable = False
        self.ownership_config = None
        self.user_input_started = False

    @staticmethod
    def validate_fork_source(source, workspace):
        """Check the installed CLI's saved source, never client-supplied paths."""
        UUID(source)
        root = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))) / "projects"
        matches = list(root.glob("*/" + source + ".jsonl"))
        if len(matches) != 1 or not matches[0].resolve().is_relative_to(root.resolve()):
            raise ValueError("Claude 来源记录不可读，未建立分支")
        with matches[0].open("rb") as stream:
            for line in stream.read(262144).splitlines():
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(row, dict) and row.get("sessionId") == source and row.get("cwd"):
                    if Path(row["cwd"]).resolve() != Path(workspace).resolve():
                        raise ValueError("Claude 来源会话的工程不一致，未建立分支")
                    return matches[0]
        raise ValueError("Claude 来源会话缺少工程身份，未建立分支")

    @staticmethod
    def checkpoint_anchor(source, workspace, field, message_id):
        """Resolve a native UUID to an assistant boundary; never edit the transcript."""
        UUID(message_id)
        if field not in {"beforeMessageId", "lastMessageId"}:
            raise ValueError("Claude 历史位置无效")
        path = ClaudeStream.validate_fork_source(source, workspace)
        rows = {}
        with path.open("rb") as stream:
            for line in stream:
                try:
                    row = json.loads(line)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(row, dict) and isinstance(row.get("uuid"), str):
                    rows[row["uuid"]] = (row.get("type"), row.get("parentUuid"), row.get("isSidechain", False))
        selected = rows.get(message_id)
        expected = "user" if field == "beforeMessageId" else "assistant"
        if not selected or selected[0] != expected or selected[2]:
            raise ValueError("Claude 历史消息已缺失或不属于主对话；不会改用最新历史")
        if field == "lastMessageId":
            return message_id
        visited = {message_id}
        parent = selected[1]
        while parent:
            if parent in visited or parent not in rows:
                raise ValueError("Claude 历史链不完整，未建立分支")
            visited.add(parent)
            kind, previous, sidechain = rows[parent]
            if kind == "assistant" and not sidechain:
                return parent
            parent = previous
        return None  # Editing the first prompt starts an empty independent conversation.

    async def start(self):
        if self.resume_at is not None:
            if not self.fork_from or self.resume:
                raise ValueError("历史定位仅能用于独立分支，不改写原会话")
            UUID(self.resume_at)
        if self.planning and (self.editable or self.mcp_servers or self.web_tools or self.native_agent):
            raise ValueError("Claude 规划不能同时启用工程编辑、MCP 或网页工具")
        native_roles = await asyncio.to_thread(supports_native_roles, self.binary)
        if self.native_agent and not native_roles:
            raise ValueError("当前Claude CLI未开放可逐轮切换的原生角色，请先升级CLI")
        environment, configured_model = self._provider_config()
        if self.file_checkpointing:
            environment["CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING"] = "true"
        if self.resume and not self.fork_from:
            self.ownership_config = environment.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))
            await asyncio.to_thread(assert_session_available, self.session_id, self.ownership_config)
        # Task tools persist internally, not in the project. Never inherit a
        # terminal's shared list or a fork source's task list into another card.
        environment["CLAUDE_CODE_TASK_LIST_ID"] = self.session_id
        if self.resume and not self.fork_from:
            root = environment.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude"))
            try:
                self.initial_tasks = await asyncio.to_thread(read_owned_tasks, root, self.session_id)
            except (OSError, ValueError):
                # A bad optional checklist must not prevent replying. Real tool
                # results can still restore it during the turn.
                self.task_restore_unavailable = True
        selected_tools = mode_tools(editable=self.editable, planning=self.planning,
            web_tools=self.web_tools, native_agent=self.native_agent)
        command = [self.binary, "--print", "--input-format", "stream-json", "--output-format", "stream-json",
            "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio",
            "--permission-mode", "manual" if self.editable or self.mcp_servers or self.web_tools else "plan", "--effort", self.effort,
            "--tools", ",".join(selected_tools),
            "--restricted", "--strict-mcp-config",
            "--settings", json.dumps({**model_picker_settings(environment), "disableAllHooks": True, "permissions": {"allow": [], "deny": [],
                "ask": ["SendMessage"] if self.editable else []}})]
        if native_roles:
            # Otherwise resume silently reuses the first role's saved prompt,
            # even after choosing another role or clearing the selection.
            command.extend(["--system-prompt-snapshot", "off"])
        if self.editable and await asyncio.to_thread(supports_subagent_text, self.binary):
            command.append("--forward-subagent-text")
        reader = writer = agent_file = None
        if self.plugin_dir:
            command.extend(["--plugin-dir", str(self.plugin_dir)])
        if self.native_agent:
            # Safe mode drops explicit roles; bare mode reduces native tools to
            # Read/Edit/Bash. Keep full tools under the existing restricted,
            # hook-disabled and strict-MCP boundary, without user/project settings.
            command.extend(["--setting-sources", ""])
            if not self.plugin_dir:
                command.append("--disable-slash-commands")
        elif self.mcp_servers or self.plugin_dir:
            # Bare keeps unrelated customizations off while permitting explicit MCP.
            # Use an inherited memory pipe: no secrets in argv or temporary files.
            command.append("--bare")
            if not self.plugin_dir:
                command.append("--disable-slash-commands")
        else:
            command.append("--safe-mode")
        if self.mcp_servers:
            reader, writer = os.pipe()
            command.extend(["--mcp-config", f"/dev/fd/{reader}"])
        else:
            command.extend(["--mcp-config", '{"mcpServers":{}}'])
        if self.fork_from:
            command.extend(["--resume", self.fork_from, "--fork-session", "--session-id", self.session_id])
            if self.resume_at:
                command.extend(["--resume-session-at", self.resume_at])
        else:
            command.extend(["--resume" if self.resume else "--session-id", self.session_id])
        if model := self.model or configured_model:
            command.extend(["--model", model])
        write_task = None
        try:
            if self.native_agent:
                # The prompt is not an argv value or a persistent user config.
                agent_file = tempfile.NamedTemporaryFile(mode="w+", encoding="utf-8", prefix="newma-claude-agent-", suffix=".json")
                json.dump({"desk-native-role": {**self.native_agent,
                    "tools": selected_tools}}, agent_file)
                agent_file.flush()
                command.extend(["--agents", agent_file.name, "--agent", "desk-native-role"])
            self.process = await asyncio.create_subprocess_exec(*command, cwd=self.workspace,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True, limit=16 * 1024 * 1024, env=environment,
                **({"pass_fds": (reader,)} if reader is not None else {}))
            if writer is not None:
                os.close(reader)
                reader = None
                data = json.dumps({"mcpServers": self.mcp_servers}).encode()
                def write_config(descriptor):
                    with os.fdopen(descriptor, "wb") as pipe:
                        pipe.write(data)
                write_task = asyncio.create_task(asyncio.to_thread(write_config, writer))
                writer = None  # The writer task owns this descriptor, including cancellation.
                await asyncio.shield(write_task)
        except BaseException:
            if agent_file:
                agent_file.close()
            await self.close()
            if write_task:
                await asyncio.gather(write_task, return_exceptions=True)
            raise
        finally:
            for descriptor in (reader, writer):
                if descriptor is not None:
                    os.close(descriptor)
        self.reader = asyncio.create_task(self._read())
        try:
            return await self.request("initialize", {"skills": [], "hooks": {}, "promptSuggestions": False})
        finally:
            if agent_file:
                agent_file.close()

    @staticmethod
    def _provider_config():
        # restricted ignores user settings. Retain only provider connection
        # values, never hooks/plugins, tool allow rules or arbitrary env code.
        environment = os.environ.copy()
        root = Path(environment.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
        try:
            settings = json.loads((root / "settings.json").read_text())
        except (OSError, ValueError):
            settings = {}
        allowed = {"ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL",
                   "ANTHROPIC_SMALL_FAST_MODEL"}
        allowed.update(f"ANTHROPIC_DEFAULT_{family}_{field}" for family in ("HAIKU", "SONNET", "OPUS", "FABLE")
                       for field in ("MODEL", "MODEL_NAME"))
        for key, value in settings.get("env", {}).items():
            if key in allowed and isinstance(value, str):
                environment.setdefault(key, value)
        model = settings.get("model")
        return environment, model if isinstance(model, str) else None

    async def send(self, message):
        if not self.process or self.process.returncode is not None:
            raise ConnectionError("Claude 原生连接已关闭")
        if message.get("type") == "user" and not self.user_input_started:
            if self.ownership_config:
                # Initialization/model discovery may take time. Recheck just
                # before the first input, excluding this connection's own process.
                await asyncio.to_thread(assert_session_available, self.session_id,
                    self.ownership_config, exclude_pid=self.process.pid)
            self.user_input_started = True
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode())
        await self.process.stdin.drain()

    async def request(self, subtype, params=None):
        key = str(uuid4())
        future = asyncio.get_running_loop().create_future()
        self.pending[key] = future
        try:
            await self.send({"type": "control_request", "request_id": key, "request": {"subtype": subtype, **(params or {})}})
            return await asyncio.wait_for(future, timeout=30)
        finally:
            self.pending.pop(key, None)

    async def _read(self):
        try:
            while line := await self.process.stdout.readline():
                value = json.loads(line)
                kind = value.get("type")
                if kind == "control_response":
                    response = value.get("response", {})
                    future = self.pending.get(response.get("request_id"))
                    if future and not future.done():
                        if response.get("subtype") == "success":
                            future.set_result(response.get("response", {}))
                        else:
                            future.set_exception(ClaudeRequestError("Claude 未接收此控制请求"))
                elif kind == "system" and value.get("subtype") == "init":
                    self.events.put_nowait({"type": "system", "subtype": "init", "session_id": value.get("session_id"),
                        "parent_tool_use_id": value.get("parent_tool_use_id"), "model": value.get("model")})
                elif kind == "system" and value.get("subtype") == "api_retry":
                    self.events.put_nowait({k: value.get(k) for k in
                        ("type", "subtype", "session_id", "parent_tool_use_id", "attempt", "max_retries", "retry_delay_ms", "error_status")})
                elif kind == "system" and value.get("subtype") == "status" and value.get("status", "unknown") in {"compacting", None}:
                    self.events.put_nowait({k: value.get(k) for k in
                        ("type", "subtype", "session_id", "parent_tool_use_id", "status")})
                elif kind == "system" and value.get("subtype") == "compact_boundary":
                    self.events.put_nowait({"type": "system", "subtype": "compact_boundary", "session_id": value.get("session_id"),
                        "parent_tool_use_id": value.get("parent_tool_use_id")})
                elif kind == "system" and value.get("subtype") == "background_tasks_changed":
                    entries = value.get("tasks")
                    self.events.put_nowait({"type": "system", "subtype": "background_tasks_changed",
                        "session_id": value.get("session_id"), "parent_tool_use_id": value.get("parent_tool_use_id"),
                        "tasks": [{k: entry[k] for k in ("task_id", "run_id", "task_type", "description", "ambient") if k in entry}
                                  for entry in entries] if isinstance(entries, list) and len(entries) <= 1000
                                  and all(isinstance(entry, dict) for entry in entries) else None})
                elif kind == "system" and value.get("subtype") in {"task_started", "task_progress", "task_notification", "task_updated"}:
                    # Public lifecycle only; no child prompt or output_file.
                    public = {k: value.get(k) for k in (
                        "type", "subtype", "session_id", "task_id", "tool_use_id", "description", "status", "summary", "run_id", "is_backgrounded", "last_tool_name", "ambient", "task_type")}
                    if isinstance(value.get("patch"), dict):
                        public["patch"] = {k: value["patch"][k] for k in ("status", "description", "error", "is_backgrounded") if k in value["patch"]}
                    if isinstance(value.get("usage"), dict):
                        public["usage"] = {k: value["usage"][k] for k in ("total_tokens", "tool_uses", "duration_ms") if k in value["usage"]}
                    self.events.put_nowait(public)
                elif kind == "assistant":
                    # Keep block indexes without forwarding private thinking.
                    value["message"]["content"] = [c if c.get("type") in {"text", "tool_use"} else {"type": "omitted"}
                        for c in value.get("message", {}).get("content", [])]
                    self.events.put_nowait(value)
                elif kind == "stream_event":
                    event = value.get("event", {})
                    if event.get("type") == "message_start" or (event.get("type") == "content_block_delta" and event.get("delta", {}).get("type") == "text_delta"):
                        self.events.put_nowait(value)
                    elif event.get("type") == "message_delta":
                        # Final output counters only; no private delta/body.
                        self.events.put_nowait({"type": kind, "session_id": value.get("session_id"),
                            "parent_tool_use_id": value.get("parent_tool_use_id"),
                            "event": {"type": "message_delta", "usage": event.get("usage") or {}}})
                elif kind in {"user", "result", "control_request", "control_cancel_request"}:
                    self.events.put_nowait(value)
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("Claude 原生连接中断，不会自动重发"))
            self.events.put_nowait(None)

    async def close(self):
        if self.process and self.process.returncode is None:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(self.process.wait(), timeout=2)
            except TimeoutError:
                os.killpg(self.process.pid, signal.SIGKILL)
                await self.process.wait()
        if self.reader:
            await asyncio.gather(self.reader, return_exceptions=True)
