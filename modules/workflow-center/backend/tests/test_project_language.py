import asyncio
import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_language_socket_origin_token_task_scope_and_cleanup(tmp_path):
    class Session:
        closed = False
        def __init__(self):
            self.messages = asyncio.Queue()
        async def send(self, message):
            await self.messages.put({"jsonrpc": "2.0", "id": message["id"], "result": {}})
        async def receive(self):
            return await self.messages.get()
        async def close(self):
            self.closed = True
    class Manager:
        supported = True
        sessions = []
        async def start(self, root, validate):
            assert root == tmp_path
            validate("test.ts")
            session = Session()
            self.sessions.append(session)
            return session
        async def shutdown(self):
            for session in self.sessions:
                await session.close()
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Language service must not call an Agent")
    (tmp_path / "test.ts").write_text("export const answer = 42;\n")
    store = TaskStore(tmp_path / "tasks.sqlite3")
    task = store.create({"title": "Synthetic language scope"}, "language-scope")
    manager = Manager()
    app = create_app(task_store=store, run_gateway=Gateway(), language_manager=manager,
        attachment_root=tmp_path / "attachments", run_targets={"sample": {"workspace": tmp_path, "label": "Synthetic"}})
    path = f"/api/local-sessions/tasks/{task['id']}/project-language?targetId=sample"
    with TestClient(app) as client:
        token = client.get("/api/local-session-connection").json()["token"]
        client.headers["X-Local-Session-Token"] = token
        assert client.get("/api/local-sessions/execution-options").json()["projectLanguage"]
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(path, headers={"origin": "https://untrusted.invalid"}):
                pass
        with client.websocket_connect(path, headers={"origin": "http://testserver"}) as websocket:
            websocket.send_json({"token": "wrong"})
            with pytest.raises(WebSocketDisconnect):
                websocket.receive_json()
        assert not manager.sessions
        with client.websocket_connect(path, headers={"origin": "http://testserver"}) as websocket:
            websocket.send_json({"token": token})
            assert websocket.receive_json()["type"] == "ready"
            websocket.send_json({"id": 1, "method": "initialize", "params": {}})
            assert websocket.receive_json()["id"] == 1
        assert manager.sessions[0].closed
        store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive", [])
        with client.websocket_connect(path, headers={"origin": "http://testserver"}) as websocket:
            websocket.send_json({"token": token})
            assert websocket.receive_json()["type"] == "error"
        assert len(manager.sessions) == 1 and not store.runs(task["id"])
