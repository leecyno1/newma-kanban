import asyncio

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture(params=["codex", "claude", "opencode"])
def source_language(tmp_path, request):
    root = tmp_path / "original"
    other = tmp_path / "other"
    for directory in (root, other):
        directory.mkdir()
        (directory / "entry.ts").write_text("export const value = 1;\n")
    original = {"id": request.param + ":original", "tool": request.param, "title": "原生工程",
                "cwd": str(root), "status": "idle"}

    class Catalog:
        def refresh(self):
            return {"sessions": [original.copy()]}

        def refresh_session(self, session_id):
            return original.copy() if session_id == original["id"] else None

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

        def __init__(self):
            self.sessions = []

        async def start(self, workspace, validate):
            assert workspace == root
            assert validate("entry.ts")["text"] == "export const value = 1;\n"
            session = Session()
            self.sessions.append(session)
            return session

        async def shutdown(self):
            for session in self.sessions:
                await session.close()

    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Code analysis must not start an Agent")

    store = TaskStore()
    store.sync([original])
    task = store.list()[0]
    targets = {"original": {"workspace": root, "editable": True}, "other": {"workspace": other, "editable": True}}
    manager = Manager()
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=Gateway(), run_targets=targets,
                     attachment_root=tmp_path / "attachments", language_manager=manager)
    with TestClient(app) as client:
        token = client.get("/api/local-session-connection").json()["token"]
        client.headers["X-Local-Session-Token"] = token
        yield client, token, store, task, original, other, targets, manager


def test_source_language_uses_original_project_and_closes_without_starting_agent(source_language):
    client, token, store, task, _, _, _, manager = source_language
    prefix = f"/api/local-sessions/tasks/{task['id']}"
    reference = client.get(prefix + "/project-reference", params={"reference": "entry.ts"}).json()
    assert reference["sourceLanguage"] is True
    assert reference["editable"] is False
    with client.websocket_connect(prefix + "/source-project-language?targetId=original", headers={"origin": "http://testserver"}) as websocket:
        websocket.send_json({"token": token})
        assert websocket.receive_json()["type"] == "ready"
        websocket.send_json({"id": 1, "method": "initialize", "params": {}})
        assert websocket.receive_json()["id"] == 1
    assert len(manager.sessions) == 1 and manager.sessions[0].closed
    assert store.runs(task["id"]) == []
    with client.websocket_connect(prefix + "/project-language?targetId=original", headers={"origin": "http://testserver"}) as websocket:
        websocket.send_json({"token": token})
        assert websocket.receive_json()["type"] == "error"
    assert len(manager.sessions) == 1


def test_source_language_rejects_wrong_target_token_origin_and_readonly(source_language):
    client, token, store, task, _, _, targets, manager = source_language
    prefix = f"/api/local-sessions/tasks/{task['id']}/source-project-language"
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect(prefix + "?targetId=original", headers={"origin": "https://untrusted.invalid"}):
            pass
    with client.websocket_connect(prefix + "?targetId=original", headers={"origin": "http://testserver"}) as websocket:
        websocket.send_json({"token": "wrong"})
        with pytest.raises(WebSocketDisconnect):
            websocket.receive_json()
    for target in ("other", "original"):
        if target == "original":
            targets["original"]["editable"] = False
        with client.websocket_connect(prefix + "?targetId=" + target, headers={"origin": "http://testserver"}) as websocket:
            websocket.send_json({"token": token})
            assert websocket.receive_json()["type"] == "error"
    assert not manager.sessions and not store.runs(task["id"])


def test_source_language_capability_requires_both_edit_permission_and_an_installed_service(source_language):
    client, _, _, task, _, _, targets, manager = source_language
    path = f"/api/local-sessions/tasks/{task['id']}/project-reference"
    manager.supported = False
    reference = client.get(path, params={"reference": "entry.ts"}).json()
    assert reference["sourceEditable"] is True and reference["sourceLanguage"] is False
    manager.supported = True
    targets["original"]["editable"] = False
    reference = client.get(path, params={"reference": "entry.ts"}).json()
    assert reference["sourceEditable"] is False and reference["sourceLanguage"] is False
    assert not manager.sessions


def test_source_language_discards_old_project_notifications_after_the_original_session_moves(source_language):
    client, token, _, task, original, other, _, manager = source_language
    path = f"/api/local-sessions/tasks/{task['id']}/source-project-language?targetId=original"
    with client.websocket_connect(path, headers={"origin": "http://testserver"}) as websocket:
        websocket.send_json({"token": token})
        assert websocket.receive_json()["type"] == "ready"
        original["cwd"] = str(other)
        client.portal.call(manager.sessions[0].messages.put, {"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {"diagnostics": []}})
        assert websocket.receive_json()["type"] == "error"
    assert manager.sessions[0].closed


@pytest.mark.parametrize("change", ["archive", "workspace", "permission", "root"])
def test_source_language_revalidates_live_binding_before_each_message(source_language, change):
    client, token, store, task, original, other, targets, manager = source_language
    path = f"/api/local-sessions/tasks/{task['id']}/source-project-language?targetId=original"
    with client.websocket_connect(path, headers={"origin": "http://testserver"}) as websocket:
        websocket.send_json({"token": token})
        assert websocket.receive_json()["type"] == "ready"
        if change == "archive":
            store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive", [])
        elif change == "workspace":
            original["cwd"] = str(other)
        elif change == "permission":
            targets["original"]["editable"] = False
        else:
            targets["original"]["workspace"] = other
            original["cwd"] = str(other)
        websocket.send_json({"id": 1, "method": "initialize", "params": {}})
        assert websocket.receive_json()["type"] == "error"
    assert manager.sessions[0].closed
