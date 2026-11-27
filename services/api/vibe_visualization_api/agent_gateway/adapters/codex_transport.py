"""Owned stdio connection; never attaches to the user's desktop app-server."""
from __future__ import annotations

import asyncio
import json
import os
import signal
from .codex_background import CommandOutputTails, read_initial_command_output


NOTIFICATIONS = {
    "item/agentMessage/delta", "item/plan/delta", "item/started", "item/completed",
    "item/reasoning/summaryTextDelta",
    "item/commandExecution/outputDelta", "turn/started", "turn/completed",
    "turn/diff/updated", "turn/plan/updated",
    "thread/tokenUsage/updated",
    "account/rateLimits/updated",
    "serverRequest/resolved",
    "error",
}


class CodexRequestError(RuntimeError):
    """Explicit RPC rejection, distinct from a lost/unknown request result."""


class CodexRequestTimeout(TimeoutError):
    """Timed-out local protocol stage without parameters or credentials."""
    def __init__(self, stage):
        self.stage = stage
        super().__init__(f"Codex {stage}超时")


REQUEST_STAGES = {
    "initialize": "连接初始化", "config/read": "读取配置", "model/list": "读取模型", "skills/list": "读取技能目录",
    "thread/start": "创建会话", "thread/resume": "恢复会话", "thread/read": "读取会话",
    "thread/fork": "创建分支", "thread/compact/start": "整理上下文", "review/start": "启动审查",
    "thread/rollback": "撤回最近一轮上下文",
    "turn/start": "提交需求", "turn/interrupt": "停止执行", "turn/steer": "追加需求",
    "thread/backgroundTerminals/list": "读取后台命令", "thread/backgroundTerminals/terminate": "停止后台命令",
}


def disabled_mcp_overrides(servers):
    """An empty map merges with global config; explicitly disable each entry.

    Use inert, complete transport definitions: some entries returned by `mcp
    list` are injected defaults and do not exist in app-server's config layers.
    Never pass the discovered commands, environment, or credentials in argv.
    """
    definitions = []
    if not isinstance(servers, list):
        raise ValueError("无法核验 Codex 工具配置；尚未发送需求")
    for server in servers:
        name = server.get("name") if isinstance(server, dict) else None
        transport = server.get("transport", {}).get("type") if isinstance(server, dict) else None
        if not isinstance(name, str) or not name:
            raise ValueError("无法核验 Codex 工具名称；尚未发送需求")
        if transport == "stdio":
            definition = '{command="/usr/bin/false",enabled=false}'
        elif transport == "streamable_http":
            definition = '{url="http://127.0.0.1:1",enabled=false}'
        else:
            raise ValueError("此 Codex MCP 连接类型尚未适配；尚未发送需求")
        definitions.append(json.dumps(name, ensure_ascii=False) + "=" + definition)
    return ["-c", "mcp_servers={" + ",".join(definitions) + "}",
            "--disable", "plugins", "--disable", "apps"]


class CodexAppServer:
    def __init__(self, binary, workspace):
        self.binary, self.workspace = binary, workspace
        self.process = None
        self.reader = None
        self.pending = {}
        self.events = asyncio.Queue()
        self.sequence = 0
        self.disable_hooks = False
        self.events_suspended = False
        self.default_web_search = None
        self.command_outputs = CommandOutputTails()
        self.rollout_paths = {}
        self.initial_outputs = {}

    def command_output(self, thread_id, item_id):
        return self.command_outputs.read(thread_id, item_id)

    async def background_command_output(self, thread_id, item_id, process_id, command):
        key = (thread_id, item_id, process_id, command)
        initial = self.initial_outputs.get(key)
        path = self.rollout_paths.get(thread_id)
        if initial is None and path and self.command_outputs.needs_initial(thread_id, item_id):
            initial = await asyncio.to_thread(read_initial_command_output, path, thread_id, item_id, process_id, command, self.workspace)
            if initial is not None:
                self.initial_outputs[key] = initial
                while len(self.initial_outputs) > 16:
                    self.initial_outputs.pop(next(iter(self.initial_outputs)))
        return self.command_outputs.read(thread_id, item_id, initial)

    async def _reject_idle_request(self, message):
        if "id" in message:
            await self.send({"id": message["id"], "error": {"code": -32601, "message": "No active turn owns this request"}})

    async def suspend_events(self):
        # Background stdout may continue after the parent has completed. Do not
        # retain that unobserved stream in an unbounded event queue.
        self.events_suspended = True
        while not self.events.empty():
            message = self.events.get_nowait()
            if message:
                await self._reject_idle_request(message)

    def resume_events(self):
        self.events_suspended = False

    async def start(self):
        # `mcp list` only reads the effective configuration; it does not connect.
        inventory = await asyncio.create_subprocess_exec(
            self.binary, "mcp", "list", "--json", cwd=self.workspace,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True,
        )
        try:
            try:
                stdout, _ = await asyncio.wait_for(inventory.communicate(), timeout=15)
            except TimeoutError:
                raise CodexRequestTimeout("读取工具配置") from None
            if inventory.returncode:
                raise ValueError("Codex 工具配置不可读；尚未发送需求")
            overrides = disabled_mcp_overrides(json.loads(stdout))
        finally:
            if inventory.returncode is None:
                try:
                    os.killpg(inventory.pid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(inventory.wait(), timeout=2)
                except TimeoutError:
                    os.killpg(inventory.pid, signal.SIGKILL)
                    await inventory.wait()
        self.process = await asyncio.create_subprocess_exec(
            self.binary, "app-server", "--listen", "stdio://", *overrides, *(["--disable", "hooks"] if self.disable_hooks else []),
            cwd=self.workspace, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True, limit=8 * 1024 * 1024,
        )
        self.reader = asyncio.create_task(self._read())
        await self.request("initialize", {
            "clientInfo": {"name": "newma_desk_gateway", "title": "Newma 看板", "version": "0.1.0"},
            "capabilities": {"experimentalApi": True},
        })
        await self.send({"method": "initialized"})
        config = (await self.request("config/read", {"cwd": str(self.workspace), "includeLayers": False}))["config"]
        self.default_web_search = config.get("web_search")
        if any(row.get("enabled", True) for row in config.get("mcp_servers", {}).values()):
            raise ValueError("Codex 仍有未选择的 MCP 配置，已停止启动；尚未发送需求")

    async def send(self, message):
        if not self.process or self.process.returncode is not None:
            raise ConnectionError("Codex 原生连接已关闭")
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + "\n").encode())
        await self.process.stdin.drain()

    async def request(self, method, params):
        self.sequence += 1
        key = self.sequence
        future = asyncio.get_running_loop().create_future()
        self.pending[key] = future
        try:
            await self.send({"id": key, "method": method, "params": params})
            try:
                # Creating or resuming a session can scan a large local skills
                # inventory. This does not extend the submission timeout.
                result = await asyncio.wait_for(future, timeout=60 if method in {"thread/start", "thread/resume", "skills/list"} else 30)
                if method in {"thread/start", "thread/resume", "thread/fork"} and isinstance(result, dict):
                    thread = result.get("thread")
                    if isinstance(thread, dict) and isinstance(thread.get("id"), str) and isinstance(thread.get("path"), str):
                        self.rollout_paths[thread["id"]] = thread["path"]
                        while len(self.rollout_paths) > 16:
                            self.rollout_paths.pop(next(iter(self.rollout_paths)))
                return result
            except TimeoutError:
                raise CodexRequestTimeout(REQUEST_STAGES.get(method, "原生请求")) from None
        finally:
            self.pending.pop(key, None)

    async def _read(self):
        try:
            while line := await self.process.stdout.readline():
                message = json.loads(line)
                if "method" in message:
                    if "id" not in message:
                        self.command_outputs.observe(message["method"], message.get("params"))
                    if self.events_suspended:
                        await self._reject_idle_request(message)
                        continue
                    # Only public summary deltas are allowed; raw reasoning stays internal.
                    if "id" in message or message["method"] in NOTIFICATIONS:
                        self.events.put_nowait(message)
                else:
                    future = self.pending.get(message.get("id"))
                    if future is not None and not future.done():
                        if "error" in message:
                            future.set_exception(CodexRequestError(str(message["error"].get("message", "Codex 请求失败"))[:500]))
                        else:
                            future.set_result(message.get("result", {}))
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError("Codex 原生连接中断；不会自动重发"))
            self.events.put_nowait(None)

    async def close(self):
        process = self.process
        if process and process.returncode is None:
            # This process group was created by this connection, not an IDE.
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), timeout=2)
            except TimeoutError:
                os.killpg(process.pid, signal.SIGKILL)
                await process.wait()
        if self.reader:
            await asyncio.gather(self.reader, return_exceptions=True)
        self.command_outputs.records.clear()
        self.rollout_paths.clear()
        self.initial_outputs.clear()
