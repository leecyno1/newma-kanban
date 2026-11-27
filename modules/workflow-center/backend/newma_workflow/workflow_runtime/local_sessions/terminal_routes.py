"""Task-scoped presentation API; terminal execution is injected by Desk Gateway."""
import asyncio
import hmac
from uuid import uuid4

import anyio
from fastapi import HTTPException, Request, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field

from .tasks import managed
from .attachments import MAX_FILE_BYTES


class TerminalStart(BaseModel):
    model_config = {"extra": "forbid"}
    targetId: str = Field(min_length=1, max_length=100)
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    cols: int = Field(default=80, ge=2, le=500)
    rows: int = Field(default=24, ge=2, le=200)
    confirm: bool = False
    newSession: bool = False


class TerminalClose(BaseModel):
    targetId: str = Field(min_length=1, max_length=100)
    confirm: bool = False


def install_terminal_routes(app, manager, targets, tasks, token, *, agent_access=None, attachments=None):
    def scope(task_id, target_id, terminal_id=None):
        if not manager or not manager.supported:
            raise HTTPException(403, "当前服务未启用本地终端")
        task = tasks.get(task_id)
        target = targets.get(target_id)
        if not managed(task) and terminal_id and agent_access:
            try:
                return agent_access.connection_scope(task_id, target_id, terminal_id)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅活动看板任务可使用终端")
        if not target or not target.get("editable") or not target.get("workspace"):
            raise HTTPException(403, "此工程未开放终端")
        source = task.get("nativeSource") or task.get("branchSource")
        if source and source["targetId"] != target_id:
            raise HTTPException(403, "分支任务不可切换工程")
        return (task_id, target_id), target["workspace"]

    def attachment_scope(task_id, target_id, terminal_id):
        if attachments is None:
            raise HTTPException(403, "当前服务未配置原生终端附件")
        key, _ = scope(task_id, target_id, terminal_id)
        try:
            terminal = manager.get(key, terminal_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        if not terminal.agent or terminal.status != "running":
            raise HTTPException(409, "仅可给当前运行中的原生 CLI 添加附件")
        return terminal

    @app.post("/api/local-sessions/tasks/{task_id}/terminals/{terminal_id}/attachments", status_code=201)
    async def upload_terminal_attachment(task_id: str, terminal_id: str, request: Request, targetId: str, name: str):
        await asyncio.to_thread(attachment_scope, task_id, targetId, terminal_id)
        data = bytearray()
        async for chunk in request.stream():
            if len(data) + len(chunk) > MAX_FILE_BYTES:
                raise HTTPException(413, "单个文件不超过10MB")
            data.extend(chunk)
        await asyncio.to_thread(attachment_scope, task_id, targetId, terminal_id)
        try:
            value = await asyncio.to_thread(attachments.put, task_id, name, bytes(data))
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        await asyncio.to_thread(attachment_scope, task_id, targetId, terminal_id)
        # Only this explicitly uploaded snapshot is exposed, never a client-supplied host path.
        return {**value, "path": str(attachments.root / value["id"] / "content"),
                "targetId": targetId, "terminalId": terminal_id}

    @app.get("/api/local-sessions/tasks/{task_id}/terminals")
    async def list_terminals(task_id: str, targetId: str):
        key, _ = scope(task_id, targetId)
        return {"terminals": manager.list(key)}

    @app.post("/api/local-sessions/tasks/{task_id}/terminals", status_code=201)
    async def start_terminal(task_id: str, payload: TerminalStart):
        key, workspace = scope(task_id, payload.targetId)
        if not payload.confirm:
            raise HTTPException(403, "请先确认启动本机终端")
        if payload.newSession and not getattr(manager, "multiple_supported", False):
            raise HTTPException(409, "当前服务尚不支持多终端")
        try:
            options = {"new_session": True} if payload.newSession else {}
            return await manager.start(key, workspace, payload.requestId, payload.cols, payload.rows, **options)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/terminals/{terminal_id}/close")
    async def close_terminal(task_id: str, terminal_id: str, payload: TerminalClose):
        key, _ = await asyncio.to_thread(scope, task_id, payload.targetId, terminal_id)
        if not payload.confirm:
            raise HTTPException(403, "请确认关闭终端")
        try:
            terminal = manager.get(key, terminal_id)
            await terminal.close()
            return terminal.info()
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.websocket("/api/local-sessions/tasks/{task_id}/terminals/{terminal_id}/stream")
    async def stream(websocket: WebSocket, task_id: str, terminal_id: str, targetId: str):
        # WebSockets bypass HTTP middleware. Authenticate locally and in-frame,
        # never place the connection token in URLs or create a shell on connect.
        origin = ("https" if websocket.url.scheme == "wss" else "http") + "://" + websocket.url.netloc
        if (websocket.url.hostname not in {"127.0.0.1", "localhost", "::1", "testserver"}
                or (websocket.client and websocket.client.host not in {"127.0.0.1", "::1", "testclient"})
                or websocket.headers.get("origin") != origin):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        terminal = None
        client_id = str(uuid4())
        workers = []
        try:
            auth = await asyncio.wait_for(websocket.receive_json(), 5)
            if not isinstance(auth, dict) or not isinstance(auth.get("token"), str) or not hmac.compare_digest(auth["token"], token):
                await websocket.close(code=1008)
                return
            key, _ = await asyncio.to_thread(scope, task_id, targetId, terminal_id)
            terminal = manager.get(key, terminal_id)
            after = auth.get("after", 0)
            if type(after) is not int or after < 0:
                raise ValueError("终端输出游标无效")
            reconnect_display = getattr(terminal, "reconnect_display", None)
            if reconnect_display:
                await reconnect_display()
            # A restored worker has the same identity/PID, but a new display
            # renderer and cursor. Repaint it instead of mixing generations.
            if getattr(terminal, "recovered", False):
                after = 0
            elif after > terminal.seq:
                raise ValueError("终端输出游标无效")
            if terminal.status == "running" and terminal.writer is None:
                terminal.claim(client_id)
            acknowledged = asyncio.Event()
            expected = -1
            displayed = asyncio.Event()
            displayed.set()
            display_id = 0

            def check_binding():
                if getattr(terminal, "scope", key) != key:
                    raise ValueError("终端已跟随到另一张卡片，请打开当前会话")

            async def output():
                nonlocal after, expected
                version, replay, rendered_display = -1, True, -1
                watch_native = terminal.info().get("nativeSessionEvents") is True
                native_session, native_inactive_at = None, None
                while True:
                    await displayed.wait()
                    check_binding()
                    terminal.changed.clear()
                    if version != terminal.version or rendered_display != display_id:
                        observed = terminal.version
                        observed_display = display_id
                        display = getattr(terminal, "display_snapshot", None)
                        frame = await display(after, client_id) if display else terminal.snapshot(after, client_id)
                        if not displayed.is_set() or observed_display != display_id:
                            continue
                        version, after, expected = observed, frame["seq"], frame["seq"]
                        native_session = frame.get("nativeSession")
                        native_inactive_at = frame.get("nativeSessionInactiveAt")
                        rendered_display = observed_display
                        acknowledged.clear()
                        await websocket.send_json({**frame, "replay": replay, "displayPause": True, "displayId": observed_display})
                        if frame["data"]:
                            await asyncio.wait_for(acknowledged.wait(), 30)
                        replay = False
                        if terminal.status != "running" and displayed.is_set() and observed_display == display_id:
                            return
                    else:
                        if not watch_native:
                            await terminal.changed.wait()
                            continue
                        # A quiet CLI can switch model/session without producing
                        # terminal bytes. Send metadata, not another screen replay.
                        info = terminal.info()
                        observation, inactive_at = info.get("nativeSession"), info.get("nativeSessionInactiveAt")
                        observed_display = display_id
                        if (observation is not None or inactive_at is not None) and (observation, inactive_at) != (native_session, native_inactive_at):
                            await asyncio.to_thread(scope, task_id, targetId, terminal_id)
                            if displayed.is_set() and observed_display == display_id:
                                await websocket.send_json({"type": "nativeSession", "id": terminal_id,
                                    "nativeSession": observation, "displayId": observed_display,
                                    **({"nativeSessionInactiveAt": inactive_at} if inactive_at is not None else {})})
                                native_session, native_inactive_at = observation, inactive_at
                        try:
                            await asyncio.wait_for(terminal.changed.wait(), .5)
                        except TimeoutError:
                            pass

            async def inputs():
                nonlocal after, display_id
                last_seq, last_data, last_encoding = 0, "", "utf-8"
                while True:
                    message = await websocket.receive_json()
                    check_binding()
                    if not isinstance(message, dict):
                        raise ValueError("终端消息无效")
                    kind = message.get("type")
                    if kind == "outputAck":
                        if message.get("seq") == expected:
                            acknowledged.set()
                    elif kind == "display":
                        identity, active = message.get("id"), message.get("active")
                        if type(identity) is not int or not display_id < identity <= 1_000_000_000 or type(active) is not bool:
                            raise ValueError("终端画面切换无效")
                        if active:
                            cursor = message.get("after")
                            if type(cursor) is not int or not 0 <= cursor <= terminal.seq:
                                raise ValueError("终端输出游标无效")
                            # The browser may have hidden before parsing an in-flight
                            # frame. Resume from its parsed cursor, not the last send.
                            after = cursor
                        display_id = identity
                        acknowledged.set()
                        if active:
                            displayed.set()
                            terminal.changed.set()
                        else:
                            displayed.clear()
                    elif kind == "ping":
                        identity = message.get("id")
                        if type(identity) is not int or not 1 <= identity <= 1_000_000_000:
                            raise ValueError("终端连接核验标识无效")
                        await websocket.send_json({"type": "pong", "id": identity})
                    elif kind == "claim":
                        terminal.claim(client_id)
                    elif kind == "ready":
                        if not terminal.agent:
                            raise ValueError("仅原生 CLI 使用显示就绪握手")
                        terminal.activate(client_id)
                    elif kind == "resize":
                        terminal.resize(client_id, message.get("cols"), message.get("rows"))
                    elif kind == "theme" and hasattr(terminal, "theme"):
                        terminal.theme(client_id, message)
                    elif kind == "input":
                        seq, data = message.get("seq"), message.get("data")
                        encoding = message.get("encoding", "utf-8")
                        if type(seq) is not int or not isinstance(data, str):
                            raise ValueError("终端输入无效")
                        if encoding not in ("utf-8", "latin1"):
                            raise ValueError("终端输入编码无效")
                        if encoding == "latin1" and terminal.info().get("binaryInput") is not True:
                            raise ValueError("当前终端服务不支持原始字节输入")
                        if seq == last_seq and data == last_data and encoding == last_encoding:
                            await websocket.send_json({"type": "inputAck", "seq": seq})
                            continue
                        if seq != last_seq + 1:
                            raise ValueError("输入顺序不一致，未重发命令")
                        last_seq, last_data, last_encoding = seq, data, encoding
                        await terminal.write(client_id, data, **({"binary": True} if encoding == "latin1" else {}))
                        await websocket.send_json({"type": "inputAck", "seq": seq})
                    else:
                        raise ValueError("终端消息类型不支持")

            workers = [asyncio.create_task(output()), asyncio.create_task(inputs())]
            done, _ = await asyncio.wait(workers, return_when=asyncio.FIRST_COMPLETED)
            for worker in done:
                await worker
            await websocket.close(code=1000)
        except WebSocketDisconnect:
            pass
        except (HTTPException, ValueError, TimeoutError, OSError):
            try:
                await websocket.send_json({"type": "error", "message": "终端连接中断或权限已变化；输入不会自动重发，请核验输出。"})
                await websocket.close(code=1008)
            except (WebSocketDisconnect, RuntimeError):
                pass
        finally:
            with anyio.CancelScope(shield=True):
                for worker in workers:
                    worker.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
                if terminal:
                    terminal.detach(client_id)
