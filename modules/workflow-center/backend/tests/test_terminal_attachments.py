"""Native attachment staging never starts, claims or writes to a CLI."""
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.attachments import AttachmentStore, MAX_FILE_BYTES
from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture
def native_files(tmp_path):
    folder = tmp_path / ".qoder/projects/synthetic"
    folder.mkdir(parents=True)
    (folder / "source.jsonl").write_text(json.dumps({"type": "user", "sessionId": "attachment-source", "cwd": str(tmp_path),
        "entrypoint": "cli", "message": {"role": "user", "content": "Synthetic attachment history"}}))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    store = TaskStore()
    store.sync(catalog.refresh()["sessions"])
    task = store.list(catalog.refresh()["sessions"])[0]
    terminal = SimpleNamespace(id="native-terminal", scope=(task["id"], "project"), status="running",
        agent={"tool": "qoder", "nativeId": "attachment-source"}, write=AsyncMock(), claim=AsyncMock())

    class Manager:
        supported = True
        sessions = {terminal.id: terminal}
        start_agent = AsyncMock()
        shutdown = AsyncMock()

        def get(self, scope, tid):
            if scope != terminal.scope or tid not in self.sessions:
                raise ValueError("终端与本卡不一致")
            return self.sessions[tid]

        def list(self, scope):
            return [{"id": terminal.id, "status": terminal.status, "agent": terminal.agent}] if scope == terminal.scope and self.sessions else []

    manager = Manager()
    target = {"project": {"workspace": str(tmp_path), "editable": True}}
    yield catalog, store, task, terminal, manager, target
    manager.start_agent.assert_not_called(); terminal.write.assert_not_called(); terminal.claim.assert_not_called()
    store.close()


def connect(native_files, tmp_path, *, attachments=True):
    catalog, store, task, terminal, manager, targets = native_files
    app = create_app(catalog=catalog, task_store=store, terminal_manager=manager, run_targets=targets,
                     attachment_root=tmp_path / "uploads" if attachments else None)
    client = TestClient(app)
    path = f"/api/local-sessions/tasks/{task['id']}/terminals/{terminal.id}/attachments"
    return client, path


def authorize(client):
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]


def test_native_upload_auth_identity_and_snapshot_only(native_files, tmp_path):
    client, path = connect(native_files, tmp_path)
    task = native_files[2]
    with client:
        assert client.post(path, params={"targetId": "project", "name": "one.txt"}, content=b"synthetic").status_code == 401
        authorize(client)
        view = client.get(f"/api/local-sessions/tasks/{task['id']}/agent-terminal").json()
        assert view["attachmentInput"] is True
        assert client.post(path.replace("native-terminal", "other-terminal"), params={"targetId": "project", "name": "one.txt"}, content=b"x").status_code == 409
        assert client.post(path, params={"targetId": "other-project", "name": "one.txt"}, content=b"x").status_code == 409
        response = client.post(path, params={"targetId": "project", "name": "../one.txt"}, content=b"SYNTHETIC_FILE")
        assert response.status_code == 201, response.text
        item = response.json()
        assert item["taskId"] == task["id"] and item["targetId"] == "project" and item["terminalId"] == "native-terminal"
        assert item["name"] == "one.txt" and "text" not in item
        assert Path(item["path"]) == tmp_path / "uploads" / item["id"] / "content"
        assert Path(item["path"]).read_bytes() == b"SYNTHETIC_FILE"
        assert AttachmentStore(tmp_path / "uploads").get(task["id"], item["id"])["name"] == "one.txt"
        # The original managed-task API is deliberately not broadened.
        assert client.post(f"/api/local-sessions/tasks/{task['id']}/attachments?name=one.txt", content=b"x").status_code == 403


@pytest.mark.parametrize("case", ["not-configured", "missing", "exited", "shell", "archived", "identity"])
def test_native_upload_rejects_unavailable_or_changed_terminal(native_files, tmp_path, case):
    _, store, task, terminal, manager, _ = native_files
    client, path = connect(native_files, tmp_path, attachments=case != "not-configured")
    if case == "missing": manager.sessions.clear()
    if case == "exited": terminal.status = "exited"
    if case == "shell": terminal.agent = None
    if case == "identity": terminal.agent = {"tool": "qoder", "nativeId": "different-source"}
    if case == "archived": store.apply([{"id": task["id"], "revision": task["revision"]}], "archive")
    with client:
        authorize(client)
        response = client.post(path, params={"targetId": "project", "name": "one.txt"}, content=b"SYNTHETIC")
        assert response.status_code == (403 if case == "not-configured" else 409), response.text
        assert not (tmp_path / "uploads").exists()


def test_native_upload_limits_formats_and_rechecks_after_body(native_files, tmp_path, monkeypatch):
    client, path = connect(native_files, tmp_path)
    terminal = native_files[3]
    with client:
        authorize(client)
        for name, data, status in [("empty.txt", b"", 422), ("one.exe", b"bad", 422),
                                    ("huge.png", b"x" * (MAX_FILE_BYTES + 1), 413)]:
            assert client.post(path, params={"targetId": "project", "name": name}, content=data).status_code == status
        original = Request.stream

        async def ending(request):
            async for chunk in original(request):
                yield chunk
            terminal.status = "exited"

        monkeypatch.setattr(Request, "stream", ending)
        response = client.post(path, params={"targetId": "project", "name": "one.txt"}, content=b"SYNTHETIC")
        assert response.status_code == 409
        assert not (tmp_path / "uploads").exists()
