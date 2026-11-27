from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def session(status="idle", **kwargs):
    return dict(id="codex:sample", title="真实来源", tool="codex", status=status, projectName="项目", **kwargs)


def target(task):
    return dict(id=task["id"], revision=task["revision"])


def test_draft_scope_survives_reopen_and_does_not_mix_databases(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    store = TaskStore(path)
    first = TestClient(create_app(task_store=store)).get("/api/local-session-connection").json()
    assert first["draftScope"] and first["draftScope"] != first["token"]
    store.close()
    store = TaskStore(path)
    second = TestClient(create_app(task_store=store)).get("/api/local-session-connection").json()
    other = TaskStore(tmp_path / "other.sqlite3")
    assert first["draftScope"] == second["draftScope"] != other.draft_scope
    assert first["token"] != second["token"]
    store.close()
    other.close()


def test_persists_archive_and_does_not_resurrect_on_new_source_activity(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    store = TaskStore(path)
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "archive")
    store.close()
    store = TaskStore(path)
    store.sync([session(model="changed")])
    assert store.list() == []
    assert len(store.list(view="archive")) == 1
    store.close()


def test_user_completion_survives_messages_and_running_to_idle_is_review():
    store = TaskStore()
    store.sync([session("running")])
    assert store.list()[0]["lane"] == "running"
    store.sync([session()])
    row = store.list()[0]
    assert row["lane"] == "review"
    store.apply([target(row)], "done")
    store.sync([session(model="new")])
    assert store.list()[0]["lane"] == "done"
    store.sync([session("running")])
    assert store.list()[0]["lane"] == "running"
    store.sync([session()])
    assert store.list()[0]["lane"] == "review"


def test_bulk_skips_running_and_stale_targets():
    store = TaskStore()
    live = session("running")
    store.sync([live])
    a = store.list()[0]
    b = store.create({"title": "新待办"}, "manual-123")
    result = store.apply([target(a), target(b)], "trash", [live])
    assert len(result["changed"]) == len(result["skipped"]) == 1
    assert len(store.list(view="trash")) == 1
    assert store.apply([target(b)], "restore")["skipped"][0]["reason"].startswith("任务已变化")


def test_fast_execution_moves_done_task_to_review_without_observing_running():
    store = TaskStore()
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "done")
    result = session(lastReply={"id": "fast-run", "status": "completed"})
    store.sync([result])
    row = store.list()[0]
    assert row["lane"] == "review"
    row = store.apply([target(row)], "done")["changed"][0]
    store.sync([result])
    assert store.list()[0]["lane"] == "done"  # Same receipt must not undo confirmation.
    store.apply([target(row)], "archive")
    store.sync([session(lastReply={"id": "another-run", "status": "unconfirmed"})])
    assert store.list(view="archive")[0]["lane"] == "review"
    assert not store.list()


def test_restore_from_trash_restores_archive_and_search_respects_view():
    store = TaskStore()
    row = store.create({"title": "显卡比价"}, "manual-123")
    row = store.apply([target(row)], "archive")["changed"][0]
    row = store.apply([target(row)], "trash")["changed"][0]
    assert not store.list(query="显卡")
    row = store.apply([target(row)], "restore")["changed"][0]
    assert row["disposition"] == "archive"
    assert len(store.list(view="archive", query="显卡")) == 1


def test_manual_create_is_idempotent_and_not_running():
    store = TaskStore()
    first = store.create({"title": "新待办"}, "manual-123")
    assert store.create({"title": "新待办"}, "manual-123") == first
    assert first["lane"] == "todo"
    assert first["sessionId"] is None


def test_api_requires_connection_and_rejects_fake_running():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "processError": False, "providers": []}
    client = TestClient(create_app(catalog=EmptyCatalog()))
    assert client.get("/api/local-sessions/board").status_code == 401
    assert client.get("/api/local-sessions/board/events").status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    body = {"id": "test-task-123", "title": "新任务", "tool": "qwen"}
    row = client.post("/api/local-sessions/tasks", json=body).json()
    assert row["lane"] == "todo"
    assert client.post("/api/local-sessions/tasks", json={**body, "title": "不同任务"}).status_code == 409
    assert client.post("/api/local-sessions/tasks/batch", json={"targets": [target(row)], "action": "running"}).status_code == 422
    assert client.post("/api/local-sessions/tasks", json={**body, "id": "other-task", "title": "  "}).status_code == 422
    assert len(client.get("/api/local-sessions/board").json()["tasks"]) == 1
    updated = client.patch("/api/local-sessions/tasks/" + row["id"], json={**body, "revision": row["revision"], "description": "补充验收标准"})
    assert updated.status_code == 200
    assert updated.json()["description"] == "补充验收标准"
    assert client.patch("/api/local-sessions/tasks/" + row["id"], json={**body, "revision": row["revision"]}).status_code == 409


def test_single_task_read_requires_connection_and_does_not_scan_for_manual_tasks():
    class NoScanCatalog:
        def refresh(self):
            raise AssertionError("manual task detail must not scan local sessions")
    store = TaskStore()
    row = store.create({"title": "单卡需求"}, "manual-task-123")
    client = TestClient(create_app(catalog=NoScanCatalog(), task_store=store))
    route = "/api/local-sessions/tasks/" + row["id"]
    assert client.get(route).status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    result = client.get(route)
    assert result.status_code == 200
    assert result.json()["id"] == row["id"]
    assert result.json()["session"] is None
    assert result.json()["running"] is False
    assert client.get("/api/local-sessions/tasks/not-found").status_code == 404


def test_single_task_read_refreshes_only_its_source_and_preserves_archive():
    class CurrentCatalog:
        def refresh(self):
            return {"sessions": [session("running"), {**session(), "id": "qoder:unrelated", "tool": "qoder"}], "processError": False, "providers": []}
        def refresh_session(self, key):
            assert key == "codex:sample"
            return session("running")
    store = TaskStore()
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "archive")
    client = TestClient(create_app(catalog=CurrentCatalog(), task_store=store))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    result = client.get("/api/local-sessions/tasks/" + row["id"]).json()
    assert result["sessionId"] == "codex:sample"
    assert result["session"]["id"] == "codex:sample"
    assert result["session"]["replySupported"] is False
    assert result["running"] is True
    assert result["disposition"] == "archive"
    assert len(store.list(view="all")) == 1
