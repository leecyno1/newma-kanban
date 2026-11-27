from threading import Event

from fastapi.testclient import TestClient
from newma_workflow.workflow_runtime.local_sessions import catalog as module
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_refresh_overlaps_process_probe_with_discovery_but_waits_for_ownership(tmp_path, monkeypatch):
    probing, discovering = Event(), Event()
    owners = [{"pid": 17, "tool": "codex", "cwd": str(tmp_path), "server": False}]

    def process_reader():
        probing.set()
        if not discovering.wait(3):
            raise RuntimeError("session discovery did not overlap the process probe")
        return list(owners)

    catalog = module.Catalog(tmp_path, process_reader=process_reader)
    monkeypatch.setattr(module, "executable", lambda tool, home: "/synthetic/cli")

    def discover_codex():
        assert probing.wait(3)
        catalog.card("codex", "synthetic", "Synthetic", str(tmp_path), 1, native_source="cli")
        discovering.set()

    monkeypatch.setattr(catalog, "_codex", discover_codex)
    first = catalog.refresh()
    row = first["sessions"][0]
    assert row["ownerDetected"] and not row["replySupported"]
    assert next(p for p in first["providers"] if p["id"] == "codex")["processCount"] == 1
    owners.clear()
    second = catalog.refresh()
    assert not second["sessions"][0]["ownerDetected"] and second["sessions"][0]["replySupported"]
    assert next(p for p in second["providers"] if p["id"] == "codex")["processCount"] == 0


def test_refresh_fails_closed_if_process_probe_fails(tmp_path, monkeypatch):
    def unavailable():
        raise OSError("synthetic unavailable process probe")

    catalog = module.Catalog(tmp_path, process_reader=unavailable)
    monkeypatch.setattr(module, "executable", lambda tool, home: "/synthetic/cli")
    monkeypatch.setattr(catalog, "_codex", lambda: catalog.card("codex", "synthetic", "Synthetic", str(tmp_path), 1, native_source="cli"))
    result = catalog.refresh()
    assert result["processError"]
    assert not result["sessions"][0]["replySupported"]
    assert "进程状态不可读" in result["sessions"][0]["replyReason"]


def test_board_api_uses_new_process_state_on_every_refresh(tmp_path, monkeypatch):
    state = {"owners": [{"pid": 17, "tool": "codex", "cwd": str(tmp_path), "server": False}], "failed": False}

    def process_reader():
        if state["failed"]:
            raise OSError("synthetic process probe failure")
        return list(state["owners"])

    catalog = module.Catalog(tmp_path, process_reader=process_reader)
    monkeypatch.setattr(module, "executable", lambda tool, home: "/synthetic/cli")
    monkeypatch.setattr(catalog, "_codex", lambda: catalog.card("codex", "synthetic", "Synthetic", str(tmp_path), 1, native_source="cli"))
    store = TaskStore()
    try:
        with TestClient(create_app(catalog=catalog, task_store=store, enable_replies=True)) as client:
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            first = client.get("/api/local-sessions/board?compact=true").json()
            assert first["sessions"][0]["ownerDetected"] and not first["sessions"][0]["replySupported"]
            state["owners"].clear()
            second = client.get("/api/local-sessions/board?compact=true").json()
            assert not second["sessions"][0]["ownerDetected"] and second["sessions"][0]["replySupported"]
            assert first["tasks"][0]["id"] == second["tasks"][0]["id"]
            state["failed"] = True
            third = client.get("/api/local-sessions/board?compact=true").json()
            assert third["processError"] and not third["sessions"][0]["replySupported"]
    finally:
        store.close()
