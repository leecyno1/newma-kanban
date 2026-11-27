import asyncio
import json

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions import server
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from test_board_runs import Gateway, TARGETS, ADAPTERS


class NoScanCatalog:
    def refresh(self):
        raise AssertionError("Managed task views must not scan native sessions")


def adopted_task(store):
    source = {"id": "codex:managed-source", "nativeId": "managed-source", "title": "合成接入任务",
              "tool": "codex", "status": "idle", "projectName": "合成工程"}
    store.sync([source])
    task = store.list()[0]
    store.adopt(task["id"], source, "sample", task["revision"], "synthetic-boundary")
    return store.get(task["id"])


@pytest.mark.parametrize("adopted", [False, True])
def test_managed_detail_reads_saved_task_without_native_scans_or_state_changes(adopted):
    store = TaskStore()
    task = adopted_task(store) if adopted else store.create({"title": "合成手工任务"}, "managed-manual-task")
    task = store.get(task["id"])
    with TestClient(server.create_app(catalog=NoScanCatalog(), task_store=store)) as client:
        path = f"/api/local-sessions/tasks/{task['id']}"
        assert client.get(path).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        response = client.get(path)
        assert response.status_code == 200 and response.json() == task
        assert response.headers["cache-control"] == "no-store"
        assert client.get(path + "/events", headers={"X-Local-Session-Token": "invalid"}).status_code == 401
        assert store.get(task["id"]) == task and store.runs() == []
    store.close()


def test_unadopted_detail_still_refreshes_native_status():
    class SourceCatalog:
        calls = 0

        def refresh(self):
            self.calls += 1
            return {"sessions": [{"id": "claude:original", "tool": "claude", "title": "原生会话",
                                  "status": "running", "active": True}], "providers": [], "processError": False}

        def refresh_session(self, key):
            assert key == "claude:original"
            return self.refresh()["sessions"][0]

    store, catalog = TaskStore(), SourceCatalog()
    store.sync([{**catalog.refresh()["sessions"][0], "status": "idle", "active": False}])
    task = store.list()[0]
    with TestClient(server.create_app(catalog=catalog, task_store=store)) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        response = client.get(f"/api/local-sessions/tasks/{task['id']}")
        assert response.status_code == 200 and response.json()["session"]["status"] == "running"
        assert response.json()["running"] is True and catalog.calls == 2
    store.close()


@pytest.mark.parametrize("adopted", [False, True])
def test_managed_detail_does_not_wait_for_a_machine_wide_scan(adopted):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    entered, release = threading.Event(), threading.Event()

    class SlowCatalog:
        def refresh(self):
            entered.set()
            assert release.wait(5), "The synthetic scanner must be released"
            return {"sessions": [], "providers": [], "processError": False}

    store = TaskStore()
    task = adopted_task(store) if adopted else store.create({"title": "合成独立读取"}, "managed-parallel-task")
    expected = store.get(task["id"])
    try:
        with TestClient(server.create_app(catalog=SlowCatalog(), task_store=store)) as client:
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            with ThreadPoolExecutor(max_workers=2) as workers:
                scan = workers.submit(client.get, "/api/local-sessions/board")
                try:
                    assert entered.wait(2)
                    detail = workers.submit(client.get, f"/api/local-sessions/tasks/{task['id']}")
                    response = detail.result(timeout=1)
                    assert response.status_code == 200 and response.json() == expected
                    assert not scan.done()  # The task response precedes completion of the scan.
                finally:
                    release.set()
                    assert scan.result(timeout=2).status_code == 200
    finally:
        release.set()
        store.close()


def test_managed_streams_share_selected_reads_wake_on_run_notifications_and_stop_after_close(monkeypatch):
    managers, readers = [], []
    real_runs, real_updates = server.BoardRuns, server.BoardUpdates

    def runs(*args, **kwargs):
        manager = real_runs(*args, **kwargs)
        managers.append(manager)
        return manager

    def updates(*args, **kwargs):
        reader = real_updates(*args, **kwargs, interval=30)
        readers.append(reader)
        return reader

    monkeypatch.setattr(server, "BoardRuns", runs)
    monkeypatch.setattr(server, "BoardUpdates", updates)

    async def check():
        store, gateway = TaskStore(), Gateway()
        task = adopted_task(store)
        other = store.create({"title": "other-private-task"}, "managed-other-task")
        app = server.create_app(catalog=NoScanCatalog(), task_store=store, run_gateway=gateway,
                                run_targets=TARGETS, run_adapters=ADAPTERS)
        endpoint = next(route.endpoint for route in app.routes if route.name == "task_events")
        first = (await endpoint(task["id"])).body_iterator
        second = (await endpoint(task["id"])).body_iterator
        try:
            initial = await asyncio.wait_for(anext(first), 1)
            assert json.loads(initial.split("data: ")[1])["task"] == task
            assert await asyncio.wait_for(anext(second), 1) == initial
            assert len(readers) == 2 and len(readers[1].listeners) == 2
            assert readers[0].worker is None  # The native board scanner was never started.
            changed = store.apply([{"id": task["id"], "revision": task["revision"]}], "review")["changed"][0]
            managers[0].on_change()
            for stream in (first, second):
                event = await asyncio.wait_for(anext(stream), 1)
                assert json.loads(event.split("data: ")[1])["task"]["lane"] == "review"
                assert other["title"] not in event
            await first.aclose()
            assert len(readers[1].listeners) == 1 and readers[1].worker is not None
            await second.aclose()
            assert readers[1].worker is None and not readers[1].listeners
            # A later open gets a fresh reader, not an orphaned per-task poller.
            reopened = (await endpoint(task["id"])).body_iterator
            try:
                assert json.loads((await asyncio.wait_for(anext(reopened), 1)).split("data: ")[1])["task"]["lane"] == "review"
                assert len(readers) == 3
            finally:
                await reopened.aclose()
        finally:
            await first.aclose()
            await second.aclose()
            await managers[0].close()
            store.close()

    asyncio.run(check())
