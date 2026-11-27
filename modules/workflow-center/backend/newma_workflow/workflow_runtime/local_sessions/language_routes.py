"""Task-scoped LSP presentation; the process owner is injected by Desk."""
import asyncio
import hmac
import json

import anyio
from fastapi import WebSocket, WebSocketDisconnect

from .tasks import managed


def install_language_routes(app, manager, project_files, tasks, token, source_scope=None):
    @app.websocket("/api/local-sessions/tasks/{task_id}/source-project-language")
    @app.websocket("/api/local-sessions/tasks/{task_id}/project-language")
    async def language(websocket: WebSocket, task_id: str, targetId: str):
        origin = ("https" if websocket.url.scheme == "wss" else "http") + "://" + websocket.url.netloc
        if (websocket.url.hostname not in {"127.0.0.1", "localhost", "::1", "testserver"}
                or (websocket.client and websocket.client.host not in {"127.0.0.1", "::1", "testclient"})
                or websocket.headers.get("origin") != origin):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        session, workers = None, []

        def scope():
            if not manager or not manager.supported or not project_files:
                raise ValueError("当前服务未启用代码诊断")
            if websocket.url.path.endswith("/source-project-language"):
                if not source_scope:
                    raise ValueError("当前服务未启用原工程代码诊断")
                return source_scope(task_id, targetId)
            task = tasks.get(task_id)
            if not managed(task) or task["disposition"] != "active":
                raise ValueError("仅活动看板任务可使用代码诊断")
            source = task.get("nativeSource") or task.get("branchSource")
            if source and source["targetId"] != targetId:
                raise ValueError("分支任务不可切换工程")
            return project_files._root(targetId)

        def current_scope():
            if scope() != root:
                raise ValueError("工程目录已变化，请重新打开代码分析")

        def document(name):
            # Scope is refreshed once per incoming/outgoing LSP message, not
            # once per definition item; a result may contain hundreds of files.
            if project_files._root(targetId) != root:
                raise ValueError("工程目录已变化，请重新打开代码分析")
            return project_files.document(targetId, name)

        try:
            auth = await asyncio.wait_for(websocket.receive_json(), 5)
            if not isinstance(auth, dict) or not isinstance(auth.get("token"), str) or not hmac.compare_digest(auth["token"], token):
                await websocket.close(code=1008)
                return
            root = await anyio.to_thread.run_sync(scope)
            session = await manager.start(root, document)
            await websocket.send_json({"type": "ready"})

            async def inputs():
                while True:
                    raw = await websocket.receive_text()
                    await anyio.to_thread.run_sync(current_scope)
                    if len(raw.encode()) > 3 * 1024 * 1024:
                        raise ValueError("代码消息过大")
                    message = json.loads(raw)
                    try:
                        await session.send(message)
                    except ValueError as error:
                        if isinstance(message, dict) and "id" in message:
                            await websocket.send_json({"jsonrpc": "2.0", "id": message["id"],
                                "error": {"code": -32602, "message": str(error)}})
                        else:
                            raise

            async def outputs():
                while True:
                    message = await session.receive()
                    await anyio.to_thread.run_sync(current_scope)
                    await websocket.send_json(message)

            workers = [asyncio.create_task(inputs()), asyncio.create_task(outputs())]
            done, _ = await asyncio.wait(workers, return_when=asyncio.FIRST_COMPLETED)
            for worker in done:
                await worker
        except WebSocketDisconnect:
            pass
        except (ValueError, TimeoutError, OSError, asyncio.IncompleteReadError):
            try:
                await websocket.send_json({"type": "error", "message": "代码分析已断开，请重连；编辑草稿不受影响"})
                await websocket.close(code=1008)
            except (WebSocketDisconnect, RuntimeError):
                pass
        finally:
            with anyio.CancelScope(shield=True):
                for worker in workers:
                    worker.cancel()
                await asyncio.gather(*workers, return_exceptions=True)
                if session:
                    await session.close()
