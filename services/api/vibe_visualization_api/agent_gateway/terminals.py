"""Gateway-owned interactive terminals. No shell starts during discovery/read."""
from __future__ import annotations

import asyncio
import codecs
import os
import re
import signal
import sys
import tempfile
from collections import deque
from pathlib import Path
from uuid import uuid4

from .terminal_screen import TerminalScreen
from .native_session_events import NativeSessionEvents, claude_event_args, opencode_event_environment


class TerminalSession:
    def __init__(self, identity, scope, workspace, process, master, cols, rows, screen=None):
        self.id, self.scope, self.workspace = identity, scope, str(workspace)
        self.process, self.master = process, master
        self.cols, self.rows = cols, rows
        self.seq, self.version, self.retained = 0, 0, 0
        self.chunks = deque()
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.changed = asyncio.Event()
        self.input_lock = asyncio.Lock()
        self.writer = None
        self.exit_code = None
        self.status = "running"
        self.eof = False
        self.close_task = None
        self.agent = None
        self.native_events = None
        self.last_binding = None
        self.ready_fd = None
        self.screen, self.final_screen, self.screen_error = screen, None, None
        self.screen_drain = None
        if screen:
            screen.reply = self.respond
            screen.failed = self._screen_failed
        asyncio.get_running_loop().add_reader(master, self._read)
        self.waiter = asyncio.create_task(self._wait())

    def touch(self):
        self.version += 1
        self.changed.set()

    def _screen_failed(self, error):
        self.screen_error = error
        self.touch()

    def info(self):
        observation = self.native_events.read() if self.native_events else None
        return {"id": self.id, "cwd": self.workspace, "status": self.status,
                "exitCode": self.exit_code, "cols": self.cols, "rows": self.rows, "binaryInput": True, "connectionProbe": True,
                **({"agent": self.agent} if self.agent else {}),
                **({"nativeSessionEvents": True} if self.native_events else {}),
                **({"nativeSession": observation} if observation else {}),
                **({"nativeSessionInactiveAt": self.native_events.inactive_at}
                   if self.native_events and self.native_events.inactive_at is not None else {}),
                **({"lastBinding": self.last_binding} if self.last_binding else {}),
                **({"screenMode": "server"} if self.screen else {}),
                **({"screenError": self.screen_error} if self.screen_error else {})}

    def _append(self, data):
        if not data:
            return
        if self.screen and not self.screen_error:
            try:
                self.screen.write(data)
            except (ValueError, OSError) as error:
                self.screen_error = str(error)
        self.seq += 1
        self.chunks.append((self.seq, data))
        self.retained += len(data)
        while self.retained > 512_000 and len(self.chunks) > 1:
            self.retained -= len(self.chunks.popleft()[1])
        self.touch()

    def _read(self):
        try:
            data = os.read(self.master, 16384)
        except BlockingIOError:
            return
        except OSError:
            data = b""
        if not data:
            self.eof = True
            asyncio.get_running_loop().remove_reader(self.master)
            return
        self._append(self.decoder.decode(data))
        if (self.screen and not self.screen_error and self.screen_drain is None
                and self.screen.process.stdin.transport.get_write_buffer_size() > 1_000_000):
            asyncio.get_running_loop().remove_reader(self.master)
            self.screen_drain = asyncio.create_task(self._drain_screen())

    async def _drain_screen(self):
        try:
            await self.screen.process.stdin.drain()
        except (OSError, ConnectionError):
            self.screen_error = "原生终端画面服务已断开"
            self.touch()
        finally:
            self.screen_drain = None
            if self.master >= 0 and not self.eof:
                asyncio.get_running_loop().add_reader(self.master, self._read)

    async def _wait(self):
        self.exit_code = await self.process.wait()
        if self.ready_fd is not None:
            os.close(self.ready_fd)
            self.ready_fd = None
        while not self.eof:
            if self.screen_drain:
                await self.screen_drain
            previous = self.seq
            self._read()
            if self.seq == previous:
                break
        self._append(self.decoder.decode(b"", final=True))
        asyncio.get_running_loop().remove_reader(self.master)
        os.close(self.master)
        self.master = -1
        self.status, self.writer = "exited", None
        if self.screen:
            try:
                self.final_screen = await self.screen.snapshot(self.seq)
            except (ValueError, OSError, TimeoutError) as error:
                self.screen_error = str(error)
            finally:
                await self.screen.close()
        self.touch()

    def snapshot(self, after, client_id):
        first = self.chunks[0][0] if self.chunks else self.seq + 1
        return {"type": "output", **self.info(), "seq": self.seq,
                "reset": after < first - 1, "writer": self.writer == client_id,
                "data": "".join(data for seq, data in self.chunks if seq > after)}

    async def display_snapshot(self, after, client_id):
        frame = self.snapshot(after, client_id)
        if self.screen_error and not self.final_screen:
            return {**frame, "data": ""}
        if self.screen and (after == 0 or frame["reset"]):
            image = self.final_screen or await self.screen.snapshot(self.seq)
            return {**frame, "reset": True, "screenSnapshot": True,
                    **{key: image[key] for key in ("seq", "data", "cols", "rows")}}
        return frame

    def claim(self, client_id):
        if self.status != "running":
            raise ValueError("终端已结束，不能接管输入")
        self.writer = client_id
        self.touch()

    def move_binding(self, scope, agent, binding):
        self.scope, self.agent, self.last_binding = scope, agent, binding
        self.writer = None
        self.touch()

    def detach(self, client_id):
        if self.writer == client_id:
            self.writer = None
            self.touch()

    def activate(self, client_id):
        if self.writer != client_id or self.status != "running":
            raise ValueError("原生终端尚未取得输入权")
        if self.ready_fd is not None:
            try:
                os.write(self.ready_fd, b"1")
            finally:
                os.close(self.ready_fd)
                self.ready_fd = None

    async def write(self, client_id, data, *, binary=False):
        if self.screen_error:
            raise ValueError("终端画面服务已断开，暂停输入；请核验并停止原生进程")
        if self.writer != client_id or self.status != "running":
            raise ValueError("终端输入已由其他窗口接管或已结束")
        if not isinstance(data, str) or not data:
            raise ValueError("单次终端输入不能超过32KB")
        try:
            encoded = data.encode("latin1" if binary else "utf-8")
        except UnicodeEncodeError:
            raise ValueError("终端原始输入必须是有效字节") from None
        if len(encoded) > 32768:
            raise ValueError("单次终端输入不能超过32KB")
        await self._write(encoded, client_id)

    async def respond(self, data):
        # Terminal capability replies are not user input and need no attached writer.
        if self.status == "running" and self.master >= 0:
            await self._write(data.encode())

    async def _write(self, data, client_id=None):
        async with self.input_lock:
            remaining = memoryview(data)
            while remaining:
                if (client_id is not None and self.writer != client_id) or self.status != "running":
                    raise ValueError("输入中断，结果待核验，不会重发")
                try:
                    written = os.write(self.master, remaining)
                    remaining = remaining[written:]
                except BlockingIOError:
                    ready = asyncio.get_running_loop().create_future()
                    def writable():
                        if not ready.done():
                            ready.set_result(None)
                    fd = self.master
                    asyncio.get_running_loop().add_writer(fd, writable)
                    try:
                        await asyncio.wait_for(ready, 3)
                    finally:
                        asyncio.get_running_loop().remove_writer(fd)

    def resize(self, client_id, cols, rows):
        import termios
        if self.writer != client_id or self.status != "running":
            return
        if type(cols) is not int or type(rows) is not int or not 2 <= cols <= 500 or not 2 <= rows <= 200:
            raise ValueError("终端尺寸无效")
        if (cols, rows) != (self.cols, self.rows):
            termios.tcsetwinsize(self.master, (rows, cols))
            if self.screen:
                self.screen.resize(cols, rows)
            self.cols, self.rows = cols, rows
            self.touch()

    def theme(self, client_id, value):
        if self.screen and self.writer == client_id and self.status == "running":
            self.screen.send({"type": "theme", **{key: value.get(key) for key in ("foreground", "background", "cursor")}})

    async def close(self):
        if self.close_task is None:
            self.close_task = asyncio.create_task(self._close())
        await asyncio.shield(self.close_task)

    async def _close(self):
        if self.ready_fd is not None:
            os.close(self.ready_fd)
            self.ready_fd = None
        if self.status != "running":
            await self.waiter
            return
        groups = set()
        try:
            # An immediately closed child may not have run login_tty yet.
            # Never assume its PID already names a process group.
            if os.getpgid(self.process.pid) == self.process.pid:
                groups.add(self.process.pid)
            foreground = os.tcgetpgrp(self.master)
            if foreground > 0 and os.getsid(foreground) == self.process.pid:
                groups.add(foreground)
        except (OSError, ProcessLookupError):
            pass
        if not groups and self.process.returncode is None:
            try:
                self.process.send_signal(signal.SIGHUP)
            except ProcessLookupError:
                pass
        for group in groups:
            try:
                os.killpg(group, signal.SIGHUP)
            except ProcessLookupError:
                pass
        try:
            await asyncio.wait_for(asyncio.shield(self.waiter), 2)
        except TimeoutError:
            for group in groups:
                try:
                    os.killpg(group, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if self.process.returncode is None:
                self.process.kill()  # A child interrupted before login_tty.
            await self.waiter


class TerminalManager:
    agent_tools = {"codex", "claude", "qoder", "hermes", "opencode"}
    def __init__(self, workspaces, *, screen_tools=None):
        self.workspaces = {str(Path(path).resolve()) for path in workspaces}
        self.sessions = {}
        self.requests = {}
        self.lock = asyncio.Lock()
        self.screen_tools = Path(screen_tools) if screen_tools else None
        self.native_workspace_authorizer = None
        self._native_event_storage = None

    def set_native_workspace_authorizer(self, authorizer):
        """Host-owned, per-card native permission; never authorizes a generic shell."""
        self.native_workspace_authorizer = authorizer

    def workspace_allowed(self, scope, workspace, agent=None):
        return (str(workspace) in self.workspaces or bool(agent and self.native_workspace_authorizer
            and self.native_workspace_authorizer(tuple(scope), str(workspace), agent)))

    @property
    def supported(self):
        return os.name == "posix" and hasattr(os, "login_tty") and bool(self.workspaces or self.native_workspace_authorizer)

    def list(self, scope):
        return [session.info() for session in self.sessions.values() if session.scope == scope]

    def active_tasks(self):
        return {session.scope[0] for session in list(self.sessions.values()) if session.status == "running"}

    def get(self, scope, terminal_id):
        session = self.sessions.get(terminal_id)
        if not session or session.scope != scope:
            raise ValueError("终端不属于本卡，或本地服务重启后已结束；不会自动重建")
        return session

    multiple_supported = True

    def agent_owned(self, tool, native_id, *, force=False):
        return any(self._owns_agent(s, tool, native_id, force=force) for s in list(self.sessions.values()))

    def _owns_agent(self, session, tool, native_id, *, force=False):
        if session.status != "running" or not session.agent or session.agent["tool"] != tool:
            return False
        # An observation may reserve an identity against duplicate resumes;
        # it never grants another card permission to connect or rebind.
        if session.agent["nativeId"] == native_id:
            return True
        events = getattr(session, "native_events", None)
        return bool(events and (events.read(force=force) or {}).get("nativeId") == native_id)

    async def rebind_agent(self, scope, terminal_id, next_scope, native_id, observation, request_id):
        """Move an existing worker only after its host verifies the destination card."""
        scope, next_scope = tuple(scope), tuple(next_scope)
        async with self.lock:
            session = self.sessions.get(terminal_id)
            if not session or not session.agent:
                raise ValueError("原生终端不可核验；未恢复或新建进程")
            agent = {"tool": session.agent["tool"], "nativeId": native_id}
            binding = {"fromScope": list(scope), "toScope": list(next_scope), "agent": agent,
                "observation": dict(observation), "requestId": request_id}
            if session.scope == next_scope and session.agent == agent and session.last_binding == binding:
                return session.info()
            session = self.get(scope, terminal_id)
            events = getattr(session, "native_events", None)
            if session.status != "running" or not events or events.read(force=True) != observation:
                raise ValueError("原生会话已变化，请重新核验后跟随")
            if (scope == next_scope or len(next_scope) != 2 or next_scope[1] != scope[1]
                    or observation.get("nativeId") != native_id or observation.get("cwd") != session.workspace):
                raise ValueError("只能跟随同一工程中已核验的另一张原会话卡片")
            if not self.workspace_allowed(next_scope, Path(session.workspace), agent):
                raise ValueError("目标卡片未授权使用此原工程；没有迁移进程")
            if any(other is not session and other.status == "running" and (other.scope == next_scope
                    or self._owns_agent(other, agent["tool"], native_id, force=True)) for other in self.sessions.values()):
                raise ValueError("目标会话或卡片已有运行终端，请先核验")
            async with session.input_lock:
                # No await between the last identity check and the persisted move.
                if session.status != "running" or events.read(force=True) != observation:
                    raise ValueError("原生会话已变化，请重新核验后跟随")
                if not self.workspace_allowed(next_scope, Path(session.workspace), agent):
                    raise ValueError("目标卡片未授权使用此原工程；没有迁移进程")
                session.move_binding(next_scope, agent, binding)
            return session.info()

    async def start_agent(self, scope, workspace, request_id, tool, native_id, binary, *, codex_home=None):
        if tool not in self.agent_tools or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}", native_id):
            raise ValueError("不支持此原生会话身份")
        if not Path(binary).is_absolute() or not os.access(binary, os.X_OK):
            raise ValueError("原生 CLI 不可执行")
        args = [binary, "resume", native_id] if tool == "codex" else [binary, "--session" if tool == "opencode" else "--resume", native_id]
        return await self.start(scope, workspace, request_id, _agent={"tool": tool, "nativeId": native_id},
                                _command=args, _codex_home=codex_home)

    async def start(self, scope, workspace, request_id, cols=80, rows=24, *, new_session=False,
                    _agent=None, _command=None, _codex_home=None):
        workspace = Path(workspace).resolve()
        if not self.supported or not self.workspace_allowed(scope, workspace, _agent) or not workspace.is_dir():
            raise ValueError("当前工程未开放交互终端")
        if not 2 <= cols <= 500 or not 2 <= rows <= 200:
            raise ValueError("终端尺寸无效")
        async with self.lock:
            previous = self.requests.get((scope, request_id))
            if previous:
                session = self.get(scope, previous)
                if session.agent != _agent:
                    raise ValueError("启动请求已用于另一种终端")
                return session.info()
            running = [s for s in self.sessions.values() if s.status == "running"]
            same = next((s for s in running if s.scope == scope), None)
            if same and same.agent != _agent and (same.agent or _agent):
                raise ValueError("本卡已有另一种运行终端，请先核验")
            if same and not new_session:
                if same.agent != _agent:
                    raise ValueError("本卡已有另一种运行终端，请先核验")
                self.requests[(scope, request_id)] = same.id
                return same.info()
            if _agent and self.agent_owned(_agent["tool"], _agent["nativeId"], force=True):
                raise ValueError("原会话已由另一张卡片连接，不会重复恢复")
            if len(running) >= 8:
                raise ValueError("已有8个运行终端，请先关闭不用的终端")
            # Keep recent ended output, not an unbounded in-memory shell history.
            ended = [s for s in self.sessions.values() if s.status != "running"]
            for session in ended[:-16]:
                self.sessions.pop(session.id, None)
            session = await self._spawn(scope, workspace, request_id, cols, rows, _agent, _command, _codex_home)
            self.sessions[session.id] = session
            self.requests[(scope, request_id)] = session.id
            return session.info()

    async def _spawn(self, scope, workspace, request_id, cols, rows, _agent, _command, _codex_home):
        import termios
        identity, observation, observer_environment = str(uuid4()), None, None
        if _agent and _agent["tool"] == "claude" and _command[1:2] == ["--resume"]:
            if self._native_event_storage is None:
                self._native_event_storage = tempfile.TemporaryDirectory(prefix="newma-native-events-")
            path = Path(self._native_event_storage.name) / (identity + ".json")
            _command = claude_event_args(_command, path)
            observation = NativeSessionEvents(path)
        elif _agent and _agent["tool"] == "opencode" and _command[1:2] == ["--session"]:
            if self._native_event_storage is None:
                self._native_event_storage = tempfile.TemporaryDirectory(prefix="newma-native-events-")
            path = Path(self._native_event_storage.name) / (identity + ".json")
            observer_environment = opencode_event_environment(_command[0], path, os.environ)
            if observer_environment:
                observation = NativeSessionEvents(path)
        screen = await TerminalScreen.start(self.screen_tools, cols, rows) if _agent and self.screen_tools else None
        master, slave = os.openpty()
        termios.tcsetwinsize(slave, (rows, cols))
        shell = "/bin/zsh" if Path("/bin/zsh").is_file() else "/bin/bash"
        env = {key: value for key, value in os.environ.items() if key in {
            "PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "SSH_AUTH_SOCK"}}
        env.update(TERM="xterm-256color", COLORTERM="truecolor", TERM_PROGRAM="Newma-Desk", SHELL=shell, HISTFILE="/dev/null")
        argv = [sys.executable, str(Path(__file__).with_name("terminal_child.py")), shell]
        ready_read, ready_write = None, None
        if _agent:
            # A native Agent is not a shell: preserve its configured provider
            # environment and approvals, and never inject a prompt or bypass flag.
            env = {**os.environ, "TERM": "xterm-256color", "COLORTERM": "truecolor", "TERM_PROGRAM": "Newma-Desk"}
            if observer_environment:
                env.update(observer_environment)
            if _agent["tool"] == "codex" and _codex_home:
                env["CODEX_HOME"] = str(_codex_home)
            # Do not boot a TUI before its first display is ready. Otherwise
            # startup terminal queries would be mistaken for replayed history.
            ready_read, ready_write = os.pipe()
            argv = [sys.executable, str(Path(__file__).with_name("terminal_child.py")), "--exec-ready", str(ready_read), *_command]
        try:
            process = await asyncio.create_subprocess_exec(*argv, stdin=slave, stdout=slave, stderr=slave, cwd=workspace, env=env,
                **({"pass_fds": (ready_read,)} if ready_read is not None else {}))
        except BaseException:
            os.close(master)
            if ready_write is not None:
                os.close(ready_write)
            if screen:
                await screen.close()
            raise
        finally:
            os.close(slave)
            if ready_read is not None:
                os.close(ready_read)
        os.set_blocking(master, False)
        session = TerminalSession(identity, scope, workspace, process, master, cols, rows, screen)
        session.agent = _agent
        session.native_events = observation
        session.ready_fd = ready_write
        return session

    async def shutdown(self):
        await asyncio.gather(*(s.close() for s in self.sessions.values()))
        if self._native_event_storage is not None:
            self._native_event_storage.cleanup()
