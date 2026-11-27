"""Explicit, workspace-scoped OpenClaw process owned by the local board."""
from __future__ import annotations

import asyncio
import fcntl
import json
import os
import re
import secrets
import subprocess
import time
from pathlib import Path

from .openclaw_claude_provider import build_claude_provider
from .openclaw_gateway import OpenClawGateway


class ManagedOpenClaw:
    def __init__(self, *, node, package, state_dir, workspace, environment, model, port,
                 workspaces=None, models=None, process_factory=subprocess.Popen, gateway_factory=OpenClawGateway, readiness_timeout=45):
        self.package = Path(package).resolve()
        self.state_dir = Path(state_dir)
        self.workspace = Path(workspace).resolve()
        if (not self.state_dir.is_absolute() or not (self.package / "openclaw.mjs").is_file()
                or not (self.package / "dist").is_dir() or not self.workspace.is_dir()
                or not isinstance(port, int) or not 1 <= port <= 65535):
            raise ValueError("OpenClaw 运行包、工程或状态配置无效")
        self.state_dir = self.state_dir.resolve()
        self.workspaces = {key: Path(value).resolve() for key, value in (workspaces or {"main": self.workspace}).items()}
        if (self.workspaces.get("main") != self.workspace or any(
                not isinstance(key, str) or not re.fullmatch(r"[a-z0-9_-]{1,64}", key) or not value.is_dir()
                for key, value in self.workspaces.items())):
            raise ValueError("OpenClaw 工程映射无效")
        self.node, self.port = str(node), port
        self.config, self._secrets = build_claude_provider(environment, model, self.workspace, models=models)
        if len(self.workspaces) > 1:
            self.config["agents"]["list"] = [
                {"id": key, "workspace": str(self.workspaces[key]), **({"default": True} if key == "main" else {})}
                for key in ["main", *sorted(key for key in self.workspaces if key != "main")]
            ]
        self.url, self.token = f"ws://127.0.0.1:{port}", secrets.token_urlsafe(32)
        self.process_factory, self.gateway_factory = process_factory, gateway_factory
        self.readiness_timeout = readiness_timeout
        self.process = self._lock = None

    def _prepare_state(self):
        self.state_dir.mkdir(mode=0o700, exist_ok=True)
        lock_path = self.state_dir / ".newma-lock"
        self._lock = os.open(lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(self._lock); self._lock = None
            raise ValueError("OpenClaw 状态目录正在使用") from None
        config_path, marker = self.state_dir / "openclaw.json", self.state_dir / ".newma-managed"
        if marker.is_file():
            try:
                if marker.read_text() != "newma-openclaw-v1" or json.loads(config_path.read_text()) != self.config:
                    raise ValueError("OpenClaw 状态配置与当前工程或模型不匹配")
            except (OSError, json.JSONDecodeError):
                raise ValueError("OpenClaw 状态配置与当前工程或模型不匹配") from None
        else:
            if any(item.name != ".newma-lock" for item in self.state_dir.iterdir()):
                raise ValueError("OpenClaw 状态目录已有数据，不能接管")
            with config_path.open("x") as output:
                os.chmod(config_path, 0o600)
                json.dump(self.config, output)
            marker.write_text("newma-openclaw-v1")

    async def start(self):
        if self.process is not None or self._lock is not None:
            raise ValueError("OpenClaw 已启动")
        try:
            self._prepare_state()
            env = {"PATH": os.defpath, "OPENCLAW_HOME": str(self.state_dir),
                   "OPENCLAW_STATE_DIR": str(self.state_dir / "state"),
                   "OPENCLAW_CONFIG_PATH": str(self.state_dir / "openclaw.json"),
                   "OPENCLAW_GATEWAY_TOKEN": self.token, "OPENCLAW_SKIP_CHANNELS": "1",
                   "OPENCLAW_SKIP_CRON": "1", "OPENCLAW_SKIP_CANVAS_HOST": "1",
                   "OPENCLAW_SKIP_GMAIL_WATCHER": "1", "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER": "1",
                   "OPENCLAW_DISABLE_BONJOUR": "1", "NODE_DISABLE_COMPILE_CACHE": "1", **self._secrets}
            self.process = self.process_factory([self.node, "openclaw.mjs", "gateway", "run", "--bind", "loopback",
                                                 "--port", str(self.port)], cwd=self.package, env=env,
                                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            deadline = time.monotonic() + self.readiness_timeout
            while True:
                if self.process.poll() is not None:
                    raise ValueError("OpenClaw 启动失败，请检查运行包与端口")
                try:
                    async with self.gateway_factory(self.url, self.token) as gateway:
                        for agent, workspace in self.workspaces.items():
                            await gateway.check_workspace(agent, workspace)
                    return
                except Exception:
                    if time.monotonic() >= deadline:
                        raise ValueError("OpenClaw 启动失败，未确认网关和工程") from None
                    await asyncio.sleep(0.25)
        except BaseException:
            await self.close()
            raise

    async def close(self):
        process, self.process = self.process, None
        try:
            if process and process.poll() is None:
                process.terminate()
                try:
                    await asyncio.to_thread(process.wait, timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    await asyncio.to_thread(process.wait, timeout=5)
        finally:
            if self._lock is not None:
                fcntl.flock(self._lock, fcntl.LOCK_UN)
                os.close(self._lock)
                self._lock = None
