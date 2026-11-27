"""Opt-in native PTY ownership outside the Gateway, backed by private tmux servers."""
from __future__ import annotations

import asyncio
import fcntl
import json
import os
from pathlib import Path
import shutil
from uuid import UUID, uuid4

from .terminals import TerminalManager
from .native_session_events import NativeSessionEvents, claude_event_args, opencode_event_environment


class DurableTerminalManager(TerminalManager):
    def __init__(self, workspaces, state_dir, *, screen_tools, tmux=None):
        super().__init__(workspaces, screen_tools=screen_tools)
        self.tmux = str(Path(tmux or shutil.which("tmux") or "").resolve())
        if not Path(self.tmux).is_file() or not os.access(self.tmux, os.X_OK) or not screen_tools:
            raise ValueError("持久原生终端需要 tmux 和终端画面服务")
        self.state_dir = Path(state_dir).resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        if self.state_dir.stat().st_uid != os.getuid() or self.state_dir.stat().st_mode & 0o077:
            raise ValueError("持久终端状态目录须仅当前用户可访问")
        self.socket_dir = Path(f"/tmp/newma-desk-terminals-{os.getuid()}")
        self.socket_dir.mkdir(mode=0o700, exist_ok=True)
        if self.socket_dir.stat().st_uid != os.getuid() or self.socket_dir.stat().st_mode & 0o077:
            raise ValueError("持久终端套接字目录须仅当前用户可访问")
        self._lock = (self.state_dir / "gateway.lock").open("a")
        try:
            fcntl.flock(self._lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self._lock.close()
            raise ValueError("持久终端已有 Gateway 管理，请先断开旧接入") from None
        self.restored = False

    def socket(self, record):
        return self.socket_dir / (record["id"] + ".sock")

    def save(self, record):
        path = self.state_dir / (record["id"] + ".json")
        temporary = path.with_suffix(".tmp")
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(descriptor, "w") as output:
            json.dump(record, output, ensure_ascii=False)
            output.flush(); os.fsync(output.fileno())
        temporary.replace(path)

    async def command(self, record, *args, env=None, timeout=5, check=True):
        environment = env if env is not None else {key: os.environ[key] for key in ("PATH", "HOME", "LANG", "TERM") if key in os.environ}
        process = await asyncio.create_subprocess_exec(self.tmux, "-S", str(self.socket(record)), *args,
            env=environment, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        try:
            async with asyncio.timeout(timeout):
                stdout, _ = await process.communicate()
        except BaseException:
            if process.returncode is None:
                process.kill(); await process.wait()
            raise
        if check and process.returncode:
            raise ValueError("持久终端进程不可核验；未重建或重发输入")
        return process.returncode, stdout.decode(errors="replace")

    async def pane(self, record):
        code, value = await self.command(record, "list-panes", "-t", "desk", "-F",
            "#{pane_dead}\t#{pane_dead_status}\t#{pane_pid}\t#{pane_width}\t#{pane_height}", check=False)
        if code:
            return None
        dead, exit_code, pid, cols, rows = value.strip().split("\t")
        return dict(dead=dead == "1", exitCode=int(exit_code) if exit_code else None,
                    pid=int(pid), cols=int(cols), rows=int(rows))

    async def capture(self, record):
        code, data = await self.command(record, "capture-pane", "-p", "-e", "-S", "-3000", "-t", "desk", check=False)
        # Capture the worker, not the attach client's '[server exited]' screen.
        return None if code else "\x1b[?1049l\x1b[0m\x1b[H\x1b[2J" + data.replace("\n", "\r\n")

    async def restore(self):
        if self.restored:
            return
        try:
            for path in sorted(self.state_dir.glob("*.json")):
                record = json.loads(path.read_text())
                if (record.get("schemaVersion") != 1 or str(UUID(record["id"])) != path.stem
                        or len(record["scope"]) != 2 or not all(isinstance(value, str) and value for value in record["scope"])
                        or record["agent"]["tool"] not in self.agent_tools):
                    raise ValueError("持久终端记录或工程范围已变化；未接回进程")
                if not self.workspace_allowed(record["scope"], record["workspace"], record["agent"]):
                    if record.get("scopedWorkspaceAccess") and record.get("closed"):
                        continue  # Revoked ended view: keep its record, do not re-authorize it.
                    raise ValueError("持久终端记录或工程范围已变化；未接回进程")
                pane = await self.pane(record)
                if record.get("closed"):
                    if pane and not pane["dead"]:
                        raise ValueError("已结束终端仍有活动进程；未停止或重建 CLI")
                    if pane:
                        await self.command(record, "kill-server", check=False)
                    session = EndedTerminal(record)
                elif not pane:
                    record.update(closed=True)
                    self.save(record)
                    session = EndedTerminal(record)
                elif pane["dead"]:
                    final = await self.capture(record)
                    record.update(closed=True, exitCode=pane["exitCode"], cols=pane["cols"], rows=pane["rows"], final=final)
                    self.save(record)
                    await self.command(record, "kill-server", check=False)
                    session = EndedTerminal(record)
                else:
                    if record.get("agentPid") not in (None, pane["pid"]):
                        raise ValueError("持久终端进程身份已变化；未接回")
                    record["agentPid"] = pane["pid"]
                    session = await self.attach(record, pane["cols"], pane["rows"], recovered=True)
                self.sessions[record["id"]] = session
                for request in record.get("requestIds", [record["requestId"]]):
                    self.requests[(tuple(record["scope"]), request)] = record["id"]
            self.restored = True
        except BaseException:
            await self.shutdown()
            raise

    async def start(self, scope, workspace, request_id, *args, **kwargs):
        if self._lock.closed:
            raise ValueError("此 Gateway 已断开，未启动 CLI")
        info = await super().start(scope, workspace, request_id, *args, **kwargs)
        session = self.get(scope, info["id"])
        if isinstance(session, DurableTerminal):
            requests = session.record.setdefault("requestIds", [session.record["requestId"]])
            if request_id not in requests:
                requests.append(request_id)
                self.save(session.record)
        return info

    async def _spawn(self, scope, workspace, request_id, cols, rows, _agent, _command, _codex_home):
        if not _agent:
            return await super()._spawn(scope, workspace, request_id, cols, rows, _agent, _command, _codex_home)
        if not self.restored:
            raise ValueError("请先完成持久终端接回，未启动新的 CLI")
        identity = str(uuid4())
        record = dict(schemaVersion=1, id=identity, scope=list(scope), workspace=str(workspace),
                      requestId=request_id, agent=_agent, cols=cols, rows=rows, closed=False, nativeScrollback=True)
        if str(workspace) not in self.workspaces:
            record["scopedWorkspaceAccess"] = True
        gate, waiting = self.state_dir / (identity + ".gate"), self.state_dir / (identity + ".waiting")
        self.save(record)  # Persist identity before any native process can execute.
        os.mkfifo(gate, 0o600)
        env = {key: value for key, value in os.environ.items() if key not in {"TMUX", "TMUX_PANE"}}
        env.update(TERM="xterm-256color", COLORTERM="truecolor", TERM_PROGRAM="Newma-Desk")
        if _agent["tool"] == "codex" and _codex_home:
            env["CODEX_HOME"] = str(_codex_home)
        if _agent["tool"] == "claude":
            events = self.state_dir / "native-events"
            events.mkdir(exist_ok=True, mode=0o700)
            _command = claude_event_args(_command, events / (identity + ".json"))
            record["nativeEvents"] = True
            self.save(record)
        elif _agent["tool"] == "opencode":
            events = self.state_dir / "native-events"
            events.mkdir(exist_ok=True, mode=0o700)
            observer_environment = opencode_event_environment(_command[0], events / (identity + ".json"), env)
            if observer_environment:
                env.update(observer_environment)
                record["nativeEvents"] = True
                self.save(record)
        try:
            await self.command(record, "-f", str(Path(__file__).with_name("terminal_tmux.conf")), "new-session", "-d", "-s", "desk",
                "-x", str(cols), "-y", str(rows), "-c", str(workspace),
                os.sys.executable, str(Path(__file__).with_name("terminal_durable_child.py")), str(gate), str(waiting), *_command, env=env)
            async with asyncio.timeout(5):
                while not waiting.exists():
                    pane = await self.pane(record)
                    if not pane or pane["dead"]:
                        raise ValueError("持久终端等待入口失败，未执行 CLI")
                    await asyncio.sleep(.02)
            pane = await self.pane(record)
            record["agentPid"] = pane["pid"]
            self.save(record)
            return await self.attach(record, cols, rows)
        except BaseException:
            await self.command(record, "kill-server", check=False)
            record["closed"] = True; self.save(record)
            raise

    async def attach(self, record, cols, rows, *, recovered=False):
        return DurableTerminal(await self.attach_display(record, cols, rows), self, record, recovered)

    async def attach_display(self, record, cols, rows):
        # Only this presentation client is a child of the Gateway. -E leaves
        # the original worker environment untouched on later reattachments.
        inner = await super()._spawn(tuple(record["scope"]), Path(record["workspace"]), record["requestId"], cols, rows,
            record["agent"], [self.tmux, "-S", str(self.socket(record)), "attach-session", "-E", "-t", "desk"], None)
        inner.id = record["id"]
        if record.get("nativeEvents"):
            inner.native_events = NativeSessionEvents(self.state_dir / "native-events" / (record["id"] + ".json"))
        inner.last_binding = record.get("lastBinding")
        return inner

    async def shutdown(self):
        if self._lock.closed:
            return
        try:
            await asyncio.gather(*(session.detach_gateway() if isinstance(session, DurableTerminal) else session.close()
                                   for session in self.sessions.values()))
        finally:
            if self._lock and not self._lock.closed:
                self._lock.close()


class DurableTerminal:
    def __init__(self, inner, manager, record, recovered):
        self.inner, self.manager, self.record = inner, manager, record
        self.recovered = recovered
        self.monitor = asyncio.create_task(self.watch_exit())
        self.closing = None
        self.activated = False
        self.presentation_closing = False
        self.display_lock = asyncio.Lock()

    def __getattr__(self, name):
        return getattr(self.inner, name)

    @property
    def status(self):
        # Losing the display client is not proof that the worker has ended.
        # Retain its execution ownership until tmux confirms exit/explicit stop.
        return "exited" if self.record.get("closed") else "running"

    def info(self):
        info = {**self.inner.info(), "status": self.status,
                "exitCode": self.record.get("exitCode") if self.record.get("closed") else None,
                "persistent": True, "agentPid": self.record.get("agentPid"),
                "nativeScrollback": self.record.get("nativeScrollback", False)}
        if self.status == "running" and self.inner.status != "running" and not self.presentation_closing:
            info["screenError"] = "原生进程尚未确认结束；画面连接已断开，请重新连接核验，不要重复启动"
        return info

    def move_binding(self, scope, agent, binding):
        # Persist first. A failed write leaves both the worker and its old
        # authorization unchanged; the tmux worker itself is never restarted.
        record = {**self.record, "scope": list(scope), "agent": agent, "lastBinding": binding}
        self.manager.save(record)
        self.record = record
        self.inner.move_binding(scope, agent, binding)

    async def reconnect_display(self):
        # Reattach only the presentation, never resume/respawn the native CLI.
        async with self.display_lock:
            if (self.record.get("closed") or self.presentation_closing or self.manager._lock.closed
                    or self.inner.status == "running" and not self.inner.screen_error):
                return
            pane = await self.manager.pane(self.record)
            if not pane or pane["dead"] or pane["pid"] != self.record.get("agentPid"):
                raise ValueError("原生进程状态不可核验；未重新启动 CLI")
            previous = self.inner
            await previous.close()
            replacement = await self.manager.attach_display(self.record, pane["cols"], pane["rows"])
            # Keep cursors monotonic and wake existing readers. Old connections
            # lose input ownership; the new authenticated connection claims it.
            replacement.seq = previous.seq + 1
            replacement.version = previous.version + 1
            replacement.changed = previous.changed
            self.inner = replacement
            self.recovered = True
            if self.activated:
                replacement.claim("display-repair")
                replacement.activate("display-repair")
                replacement.detach("display-repair")
            replacement.touch()

    def activate(self, client_id):
        self.inner.activate(client_id)
        if self.activated:
            return
        gate = self.manager.state_dir / (self.id + ".gate")
        try:
            descriptor = os.open(gate, os.O_WRONLY | os.O_NONBLOCK)
        except FileNotFoundError:
            self.activated = True  # The original CLI has already passed its gate.
            return
        try:
            os.write(descriptor, b"1")
            self.activated = True
        finally:
            os.close(descriptor)

    def snapshot(self, after, client_id):
        return {**self.inner.snapshot(after, client_id), **self.info()}

    async def display_snapshot(self, after, client_id):
        if self.record.get("closed") and self.record.get("final") is not None:
            return {**self.inner.snapshot(after, client_id), **self.info(), "reset": True, "screenSnapshot": True,
                    "data": self.record["final"]}
        return {**await self.inner.display_snapshot(after, client_id), **self.info()}

    async def watch_exit(self):
        try:
            pane = await self.manager.pane(self.record)
            if pane and not pane["dead"]:
                await self.manager.command(self.record, "wait-for", "desk-pane-exited", timeout=None)
                pane = await self.manager.pane(self.record)
            if pane and pane["dead"]:
                async with self.display_lock:
                    final = await self.manager.capture(self.record)
                    self.presentation_closing = True
                    await self.inner.close()
                    self.inner.exit_code = pane["exitCode"]
                    self.record.update(closed=True, exitCode=pane["exitCode"], cols=pane["cols"], rows=pane["rows"],
                        final=final if final is not None else self.inner.snapshot(0, "").get("data", ""))
                    self.manager.save(self.record)
                    self.inner.touch()
                    await self.manager.command(self.record, "kill-server", check=False)
            elif not pane:
                raise ValueError("原生进程状态不可核验")
        except (OSError, ValueError, TimeoutError):
            self.inner.screen_error = "持久终端状态不可核验；未重建 CLI，请检查接入服务"
            self.inner.touch()

    async def detach_gateway(self):
        self.monitor.cancel(); await asyncio.gather(self.monitor, return_exceptions=True)
        async with self.display_lock:
            self.record.update(cols=self.inner.cols, rows=self.inner.rows)
            self.manager.save(self.record)
            self.presentation_closing = True
            await self.inner.close()  # Closes the attach client, not the tmux worker.
            if self.record.get("closed"):
                await self.manager.command(self.record, "kill-server", check=False)

    async def close(self):
        if self.closing is None:
            self.closing = asyncio.create_task(self._close())
        await asyncio.shield(self.closing)

    async def _close(self):
        self.presentation_closing = True
        self.monitor.cancel(); await asyncio.gather(self.monitor, return_exceptions=True)
        async with self.display_lock:
            await self._close_display()

    async def _close_display(self):
        if self.record.get("closed"):
            await self.inner.close()
            await self.manager.command(self.record, "kill-server", check=False)
            return
        final = await self.manager.capture(self.record)
        await self.inner.close()
        await self.manager.command(self.record, "kill-server", check=False)
        self.inner.exit_code = None
        self.record.update(closed=True, exitCode=None, cols=self.inner.cols, rows=self.inner.rows,
            final=final if final is not None else self.inner.snapshot(0, "").get("data", ""))
        self.manager.save(self.record)
        self.inner.touch()


class EndedTerminal:
    recovered = True
    def __init__(self, record):
        self.record = record
        self.id, self.scope, self.workspace, self.agent = record["id"], tuple(record["scope"]), record["workspace"], record["agent"]
        self.last_binding = record.get("lastBinding")
        self.status, self.writer, self.seq, self.version = "exited", None, 1, 1
        self.changed = asyncio.Event()

    def info(self):
        return dict(id=self.id, cwd=self.workspace, agent=self.agent, status=self.status, exitCode=self.record.get("exitCode"),
                    cols=self.record["cols"], rows=self.record["rows"], persistent=True, agentPid=self.record.get("agentPid"))

    def snapshot(self, after, client_id):
        final = self.record.get("final") or ""
        data = final.get("data", "") if isinstance(final, dict) else final
        return dict(type="output", **self.info(), seq=1, writer=False, reset=True, screenSnapshot=True, data=data)

    async def display_snapshot(self, after, client_id):
        return self.snapshot(after, client_id)

    def detach(self, client_id):
        pass

    async def close(self):
        pass
