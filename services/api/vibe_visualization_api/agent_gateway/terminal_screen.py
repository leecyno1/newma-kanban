"""Pinned xterm headless process: terminal state and replies survive view detach."""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import shutil


class TerminalScreen:
    def __init__(self, process):
        self.process = process
        self.reply = None
        self.failed = None
        self.closing = False
        self.pending = {}
        self.counter = 0
        self.error = None
        self.ready = asyncio.get_running_loop().create_future()
        self.reader = asyncio.create_task(self._read())

    @classmethod
    async def start(cls, tools: Path, cols, rows):
        tools = tools.resolve()
        node = shutil.which("node")
        if not node or not all((tools / name).is_file() for name in (
            "render.mjs", "node_modules/@xterm/headless/package.json", "node_modules/@xterm/addon-serialize/package.json")):
            raise ValueError("原生终端画面服务未安装，请先在services/terminal-screen执行npm ci")
        # The renderer receives no provider credentials, NODE_OPTIONS or project hooks.
        env = {key: os.environ[key] for key in ("PATH", "LANG", "TMPDIR", "SYSTEMROOT") if key in os.environ}
        process = await asyncio.create_subprocess_exec(node, str(tools / "render.mjs"), cwd=tools, env=env,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=16 * 1024 * 1024)
        screen = cls(process)
        try:
            screen.send({"type": "init", "cols": cols, "rows": rows})
            await asyncio.wait_for(asyncio.shield(screen.ready), 5)
        except BaseException:
            await screen.close()
            raise
        return screen

    def send(self, value):
        if self.error or self.process.returncode is not None:
            raise ValueError("原生终端画面服务已断开；请核验并停止原生进程，不会自动重启")
        self.process.stdin.write((json.dumps(value, ensure_ascii=False) + "\n").encode())

    async def _read(self):
        try:
            while line := await self.process.stdout.readline():
                value = json.loads(line)
                if value["type"] == "ready":
                    self.ready.set_result(None)
                elif value["type"] == "reply":
                    if self.reply:
                        await self.reply(value["data"])
                elif value["type"] == "snapshot":
                    pending = self.pending.get(value["id"])
                    if pending and not pending.done():
                        pending.set_result(value)
        except (ValueError, OSError, BrokenPipeError):
            pass
        finally:
            self.error = "原生终端画面服务已断开"
            if not self.ready.done():
                self.ready.set_exception(ValueError(self.error))
            for pending in self.pending.values():
                if not pending.done():
                    pending.set_exception(ValueError(self.error))
            if not self.closing and self.failed:
                self.failed(self.error)

    def write(self, data):
        self.send({"type": "write", "data": data})

    def resize(self, cols, rows):
        self.send({"type": "resize", "cols": cols, "rows": rows})

    async def snapshot(self, seq):
        self.counter += 1
        identity = self.counter
        pending = asyncio.get_running_loop().create_future()
        self.pending[identity] = pending
        try:
            # Queued after all preceding writes, before later PTY output.
            self.send({"type": "snapshot", "id": identity, "seq": seq})
            return await asyncio.wait_for(pending, 5)
        finally:
            self.pending.pop(identity, None)

    async def close(self):
        self.closing = True
        if self.process.returncode is None:
            self.process.stdin.close()
            try:
                await asyncio.wait_for(self.process.wait(), 2)
            except TimeoutError:
                self.process.kill()
                await self.process.wait()
        await self.reader
