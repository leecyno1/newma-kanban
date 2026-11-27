"""Owned, authenticated loopback OpenCode server. Never attaches to a user TUI."""
from __future__ import annotations

import asyncio
import json
import os
import re
import secrets
import signal
import subprocess
import tempfile
from pathlib import Path

import httpx


def snapshot_workspace(workspace):
    """Never let a target inside a repo snapshot its undeclared parent tree."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    try:
        result = subprocess.run(["git", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
            cwd=workspace, env=env, capture_output=True, text=True, timeout=2)
        return result.returncode == 0 and Path(result.stdout.strip()).resolve() == workspace
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return False


class OpenCodeRequestError(RuntimeError):
    def __init__(self, status):
        super().__init__(f"OpenCode 未接受请求（HTTP {status}），不会自动重发")
        self.status = status


def permissions(editable=False, mcp_servers=()):
    # Native checklist writes touch only this card's isolated session store, not project files.
    return {"*": "deny", "read": "allow", "glob": "allow", "grep": "allow", "list": "allow", "question": "allow", "todowrite": "allow",
            **({"edit": "ask", "bash": "ask"} if editable else {}),
            **({"read": {"*": "allow", "mcp:*": "ask"}, **{name + "_*": "ask" for name in mcp_servers}} if mcp_servers else {})}


def permission_rules(editable=False, mcp_servers=()):
    return [{"permission": permission, "pattern": pattern, "action": action}
            for permission, rule in permissions(editable, mcp_servers).items()
            for pattern, action in (rule.items() if isinstance(rule, dict) else [("*", rule)])]


def mcp_config(servers):
    return {name: ({"type": "local", "command": [server["command"], *server.get("args", [])],
                    "environment": server.get("env", {}), "enabled": True} if server["type"] == "stdio" else
                   {"type": "remote", "url": server["url"], "headers": server.get("headers", {}),
                    "oauth": False, "enabled": True}) for name, server in servers.items()}


class OpenCodeServer:
    VERSION = "1.19.4"
    # The pinned server emits server.heartbeat every 10s, even during approval
    # waits. Missing transport data is different from a quiet model/tool.
    event_silence_timeout = 45.0

    def __init__(self, binary, workspace, state_root, *, editable=False, provider_config=None, mcp_servers=None, command_config=None, skill_paths=None, file_snapshots=False, command_agent=None):
        self.binary, self.workspace = binary, Path(workspace).resolve()
        self.state_root, self.editable = Path(state_root).resolve(), editable
        self.snapshot_requested, self.file_snapshots = bool(file_snapshots and editable), False
        self.mcp_servers = mcp_config(mcp_servers or {})
        self.command_config, self.skill_paths = command_config or {}, skill_paths or []
        self.command_agent = command_agent
        # Only an explicitly supplied provider configuration is inherited. No
        # global/project hooks, plugins, MCP, agents or permission rules.
        self.provider_config = {k: v for k, v in (provider_config or {}).items()
                                if k in {"provider", "model", "small_model", "enabled_providers"}}
        self.events, self.ready = asyncio.Queue(), asyncio.Event()
        self.process = self.client = self.reader = None

    def environment(self):
        allowed = {"PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR",
                   "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY",
                   "GOOGLE_GENERATIVE_AI_API_KEY", "OPENROUTER_API_KEY"}
        env = {k: v for k, v in os.environ.items() if k in allowed}
        for key, name in {"XDG_DATA_HOME": "data", "XDG_CONFIG_HOME": "config", "XDG_CACHE_HOME": "cache",
                          "XDG_STATE_HOME": "state", "OPENCODE_TEST_HOME": "home"}.items():
            directory = self.state_root / name
            directory.mkdir(parents=True, exist_ok=True)
            env[key] = str(directory)
        config = {"enabled_providers": [], **self.provider_config, "plugin": [], "mcp": self.mcp_servers,
                  "command": self.command_config, "skills": {"paths": self.skill_paths},
                  "permission": permissions(self.editable, self.mcp_servers), "share": "disabled", "autoupdate": False,
                  "formatter": False, "lsp": False, "snapshot": self.file_snapshots,
                  "agent": {
                      "desk": {"mode": "primary", "permission": permissions(self.editable, self.mcp_servers)},
                      "build": {"mode": "primary", "permission": permissions(self.editable, self.mcp_servers)},
                      "plan": {"mode": "primary", "permission": permissions(False)},
                  },
                  "default_agent": "desk"}
        if self.command_agent is not None:
            config["agent"]["desk-command-agent"] = {**self.command_agent,
                "permission": permissions(self.editable, self.mcp_servers)}
        env.update(OPENCODE_CONFIG_CONTENT=json.dumps(config), OPENCODE_PURE="true",
            OPENCODE_DISABLE_PROJECT_CONFIG="true", OPENCODE_DISABLE_AUTOUPDATE="true",
            OPENCODE_DISABLE_DEFAULT_PLUGINS="true", OPENCODE_DISABLE_EXTERNAL_SKILLS="true",
            OPENCODE_DISABLE_CLAUDE_CODE="true", OPENCODE_DISABLE_LSP_DOWNLOAD="true",
            OPENCODE_DISABLE_MODELS_FETCH="true", OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER="true",
            OPENCODE_ENABLE_QUESTION_TOOL="true",
            # Native text plans; file-writing experimental plans stay off.
            # Execution requires a separate, explicitly approved turn.
            OPENCODE_EXPERIMENTAL_PLAN_MODE="false",
            OPENCODE_SERVER_USERNAME="opencode", OPENCODE_SERVER_PASSWORD=secrets.token_urlsafe(32))
        return env

    async def start(self):
        self.file_snapshots = self.snapshot_requested and await asyncio.to_thread(snapshot_workspace, self.workspace)
        env = self.environment()
        self.process = await asyncio.create_subprocess_exec(self.binary, "serve", "--pure", "--hostname", "127.0.0.1", "--port", "0",
            cwd=self.workspace, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True)
        async with asyncio.timeout(45):
            while line := await self.process.stdout.readline():
                match = re.search(rb"http://127\.0\.0\.1:[0-9]+", line)
                if match:
                    break
            else:
                raise ConnectionError("OpenCode 服务未就绪，请核对安装版本和供应商配置")
        self.client = httpx.AsyncClient(base_url=match[0].decode(), auth=("opencode", env["OPENCODE_SERVER_PASSWORD"]),
            params={"directory": str(self.workspace)}, timeout=15, trust_env=False)
        health = await self.request("GET", "/global/health")
        if health.get("version") != self.VERSION:
            raise ValueError(f"当前接入已核验 OpenCode {self.VERSION}，请使用对应隔离安装")
        return health

    async def import_session(self, snapshot):
        """Use the pinned CLI importer only in this card's isolated data store."""
        env = self.environment()
        descriptor, filename = tempfile.mkstemp(prefix="native-source-", suffix=".json", dir=self.state_root)
        process = None
        try:
            with os.fdopen(descriptor, "w") as stream:
                json.dump(snapshot, stream)
            process = await asyncio.create_subprocess_exec(self.binary, "import", filename, "--pure",
                cwd=self.workspace, env=env, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True)
            await asyncio.wait_for(process.wait(), 45)
            if process.returncode:
                raise ValueError("OpenCode 未完成原生历史导入；不会自动重发")
        finally:
            if process and process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(process.wait(), 2)
                except TimeoutError:
                    os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()
            Path(filename).unlink(missing_ok=True)

    async def request(self, method, path, data=None, *, timeout=15, query=None, include_headers=False):
        try:
            response = await self.client.request(method, path, timeout=timeout,
                **({"params": query} if query else {}), **({"json": data} if data is not None else {}))
            if not response.is_success:
                # Provider errors may contain credentials. Never forward bodies.
                raise OpenCodeRequestError(response.status_code)
            result = response.json() if response.content else None
            return (result, response.headers) if include_headers else result
        except httpx.HTTPError as error:
            raise ConnectionError("OpenCode 连接中断，结果待核验；不会自动重发") from error

    def resume_events(self):
        """Reconnect notifications only; the owned process and HTTP stay put."""
        if self.reader and not self.reader.done():
            return False
        self.ready.clear()
        self.reader = asyncio.create_task(self._read())
        return True

    async def subscribe(self):
        self.resume_events()
        await asyncio.wait_for(self.ready.wait(), timeout=15)

    async def _read(self):
        try:
            async with self.client.stream("GET", "/event", timeout=None) as response:
                response.raise_for_status()
                self.ready.set()
                data = []
                async with asyncio.timeout(self.event_silence_timeout) as watchdog:
                    async for line in response.aiter_lines():
                        watchdog.reschedule(asyncio.get_running_loop().time() + self.event_silence_timeout)
                        if line.startswith("data:"):
                            data.append(line[5:].lstrip())
                        elif not line and data:
                            self.events.put_nowait(json.loads("\n".join(data)))
                            data = []
        except (httpx.HTTPError, ValueError, TimeoutError):
            pass
        finally:
            self.events.put_nowait(None)

    async def stop_events(self):
        """Hand off to snapshots, retaining decisions but not buffered deltas."""
        if self.reader:
            self.reader.cancel()
            await asyncio.gather(self.reader, return_exceptions=True)
            self.reader = None
        retained = []
        while not self.events.empty():
            event = self.events.get_nowait()
            kind = event.get("type", "") if event else ""
            if kind.startswith("_desk/") or kind in {"permission.replied", "question.replied", "question.rejected"}:
                retained.append(event)
        for event in retained:
            self.events.put_nowait(event)

    async def close(self):
        if self.reader:
            self.reader.cancel()
            await asyncio.gather(self.reader, return_exceptions=True)
        if self.client:
            await self.client.aclose()
        if self.process and self.process.returncode is None:
            try:
                os.killpg(self.process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(self.process.wait(), timeout=3)
            except TimeoutError:
                os.killpg(self.process.pid, signal.SIGKILL)
                await self.process.wait()
