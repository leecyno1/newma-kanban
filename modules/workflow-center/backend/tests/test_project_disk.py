import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions import server
from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def project(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "entry.ts").write_text("initial\n")
    return root


def test_probe_stats_one_authorized_path_without_reading_contents(tmp_path, monkeypatch):
    root = project(tmp_path)
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    calls = []
    monkeypatch.setattr(files, "_paths", lambda _root: calls.append(_root) or ["entry.ts"])
    probe = files.document_probe("sample", "entry.ts")
    assert len(calls) == 1
    before = probe()
    (root / "entry.ts").write_text("outside edit\n")
    after = probe()
    assert after != before and len(calls) == 1
    (root / "entry.ts").unlink()
    assert probe() is None
    (root / "entry.ts").write_text("restored\n")
    assert probe() is not None
    # Once authorized, a tick cannot read text or index the whole project.
    monkeypatch.setattr(Path, "open", lambda *_a, **_k: pytest.fail("watch tick read file contents"))
    monkeypatch.setattr(files, "_paths", lambda *_: pytest.fail("watch tick scanned project"))
    assert probe() is not None
    (root / "entry.ts").unlink()
    (root / "entry.ts").symlink_to(tmp_path / "outside.ts")
    with pytest.raises(ValueError, match="离开"):
        probe()


def test_watch_routes_keep_original_task_and_project_permissions(tmp_path):
    root = project(tmp_path)
    session = {"id": "original", "tool": "codex", "cwd": str(root), "title": "source", "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session.copy()]}
    store = TaskStore()
    manual = store.create({"title": "watch"}, "watch-task")
    store.sync([session])
    source = next(task for task in store.list() if task.get("sessionId"))
    app = server.create_app(catalog=Catalog(), task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": root}}, attachment_root=tmp_path / "attachments")
    url = f"/api/local-sessions/tasks/{manual['id']}/project-document/events"
    params = {"targetId": "sample", "path": "entry.ts", "modified": "old"}
    with TestClient(app) as client:
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, params={**params, "path": "../outside.ts"}).status_code == 422
        source_url = f"/api/local-sessions/tasks/{source['id']}/source-project-document/events"
        assert client.get(source_url, params={"expectedTargetId": "other", "path": "entry.ts", "modified": "old"}).status_code == 409
        store.apply([{"id": manual["id"], "revision": manual["revision"]}], "archive", [session])
        assert client.get(url, params=params).status_code == 409
    assert store.runs() == [] and (root / "entry.ts").read_text() == "initial\n"


@pytest.mark.parametrize("source", [False, True])
def test_stream_notifies_external_changes_deletion_recreation_and_stops_on_scope_change(tmp_path, monkeypatch, source):
    root = project(tmp_path)
    session = {"id": "original", "tool": "codex", "cwd": str(root), "title": "source", "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session.copy()]}
    store = TaskStore()
    task = store.create({"title": "watch"}, "watch-task")
    if source:
        store.sync([session])
        task = next(item for item in store.list() if item.get("sessionId"))
    app = server.create_app(catalog=Catalog(), task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": root}}, attachment_root=tmp_path / "attachments")
    endpoint = next(route.endpoint for route in app.routes if route.name == ("watch_source_project_document" if source else "watch_project_document"))
    info = (root / "entry.ts").stat()
    modified = f"{info.st_mtime_ns}:{info.st_size}"
    request = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    async def no_wait(_):
        pass
    monkeypatch.setattr(server, "asyncio", SimpleNamespace(to_thread=asyncio.to_thread, sleep=no_wait))
    async def check():
        response = await endpoint(task["id"], request, "sample", "entry.ts", modified)
        stream = response.body_iterator
        try:
            assert response.media_type == "text/event-stream"
            assert (await anext(stream)).startswith(": file-watch")
            assert (await anext(stream)).startswith(": file-watch")  # Unchanged ticks never emit a change.
            (root / "entry.ts").write_text("changed outside\n")
            assert "event: changed" in await anext(stream)
            (root / "entry.ts").unlink()
            assert "event: changed" in await anext(stream)
            (root / "entry.ts").write_text("recreated\n")
            assert "event: changed" in await anext(stream)
            if source:
                session["cwd"] = str(tmp_path / "unconfigured")
            else:
                latest = store.get(task["id"])
                store.apply([{"id": task["id"], "revision": latest["revision"]}], "archive", [session])
            assert "event: unavailable" in await anext(stream)
            with pytest.raises(StopAsyncIteration):
                await anext(stream)
        finally:
            await stream.aclose()
        assert store.runs() == []
    asyncio.run(check())


def test_stream_initial_check_catches_change_between_document_read_and_subscription(tmp_path, monkeypatch):
    root = project(tmp_path)
    store = TaskStore()
    task = store.create({"title": "race"}, "race-task")
    app = server.create_app(task_store=store, run_gateway=object(), run_targets={"sample": {"workspace": root}},
        attachment_root=tmp_path / "attachments")
    endpoint = next(route.endpoint for route in app.routes if route.name == "watch_project_document")
    request = SimpleNamespace(is_disconnected=AsyncMock(return_value=False))
    async def check():
        stream = (await endpoint(task["id"], request, "sample", "entry.ts", "previous-version")).body_iterator
        try:
            assert "event: changed" in await anext(stream)
            request.is_disconnected.return_value = True
            with pytest.raises(StopAsyncIteration):
                await anext(stream)
        finally:
            await stream.aclose()
    asyncio.run(check())
