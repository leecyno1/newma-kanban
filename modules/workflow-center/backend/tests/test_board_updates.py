import asyncio
import json
import socket
import threading

import httpx
import pytest
import uvicorn

from newma_workflow.workflow_runtime.local_sessions.updates import BoardUpdates
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def test_run_change_wakes_shared_snapshot_without_full_scan():
    async def check():
        state = {"lane": "incomplete"}
        calls = {"full": 0, "fast": 0}

        def full():
            calls["full"] += 1
            return {"sessions": [], "tasks": [{"id": "a", **state}]}

        def fast(snapshot):
            calls["fast"] += 1
            return {**snapshot, "tasks": [{"id": "a", **state}]}

        updates = BoardUpdates(full, interval=30, read_fast=fast, projections={"compact": lambda s: {"tasks": s["tasks"]}})
        board = updates.events(projection="compact")
        panel = updates.events(projection=lambda s: {"task": s["tasks"][0]})
        await anext(board)
        await anext(panel)
        state["lane"] = "review"
        updates.notify()
        assert json.loads((await asyncio.wait_for(anext(board), 1)).split("data: ")[1])["tasks"][0]["lane"] == "review"
        assert json.loads((await asyncio.wait_for(anext(panel), 1)).split("data: ")[1])["task"]["lane"] == "review"
        assert calls == {"full": 1, "fast": 1}
        await panel.aclose()
        await board.aclose()
        updates.notify()
        await asyncio.sleep(.02)
        assert calls == {"full": 1, "fast": 1}
    asyncio.run(check())


def test_notifications_during_fast_read_are_not_lost_and_full_scan_continues():
    async def check():
        state = {"version": 0}
        entered, release = threading.Event(), threading.Event()
        calls = {"full": 0, "fast": 0}

        def full():
            calls["full"] += 1
            return dict(state)

        def fast(_snapshot):
            calls["fast"] += 1
            value = dict(state)
            if calls["fast"] == 1:
                entered.set()
                assert release.wait(2)
            return value

        updates = BoardUpdates(full, interval=.15, read_fast=fast)
        stream = updates.events()
        await anext(stream)
        state["version"] = 1
        updates.notify()
        assert await asyncio.to_thread(entered.wait, 1)
        state["version"] = 2
        updates.notify()
        release.set()
        async def latest():
            while updates.latest["version"] != 2:
                await asyncio.sleep(.005)
        await asyncio.wait_for(latest(), 1)
        assert json.loads((await asyncio.wait_for(anext(stream), 1)).split("data: ")[1])["version"] == 2
        async def complete_scan():
            while calls["full"] < 2:
                updates.notify()
                await asyncio.sleep(.01)
        await asyncio.wait_for(complete_scan(), 1)
        await stream.aclose()
    asyncio.run(check())


def test_slow_subscriber_receives_latest_snapshot_before_heartbeat():
    async def check():
        state = {'lane': 'incomplete'}
        updates = BoardUpdates(lambda: {'tasks': [dict(state)]}, interval=0.01)
        stream = updates.events()
        assert 'incomplete' in await anext(stream)
        state['lane'] = 'review'
        await asyncio.sleep(0.06)  # Allow a changed snapshot and subsequent heartbeats to queue.
        event = await asyncio.wait_for(anext(stream), 1)
        assert json.loads(event.split('data: ')[1])['tasks'][0]['lane'] == 'review'
        await stream.aclose()
    asyncio.run(check())


def test_heartbeat_never_replaces_pending_snapshot_but_new_snapshots_and_failures_do():
    async def check():
        updates = BoardUpdates(lambda: {})
        queue = asyncio.Queue(maxsize=1)
        updates.listeners[queue] = None
        updates.publish('event: board\ndata: {"version":1}\n\n')
        updates.publish(': keepalive\n\n')
        assert await queue.get() == 'event: board\ndata: {"version":1}\n\n'
        updates.publish('event: board\ndata: {"version":1}\n\n')
        updates.publish('event: board\ndata: {"version":2}\n\n')
        assert await queue.get() == 'event: board\ndata: {"version":2}\n\n'
        updates.publish('event: board\ndata: {"version":2}\n\n')
        updates.publish('event: unavailable\ndata: {}\n\n')
        assert await queue.get() == 'event: unavailable\ndata: {}\n\n'
    asyncio.run(check())


def test_shared_scan_only_publishes_business_changes_and_stops_without_clients():
    async def check():
        calls = []
        state = {"lane": "incomplete"}

        def read():
            calls.append(1)
            return {"fetchedAt": str(len(calls)), "tasks": [{"id": "task", **state}]}

        updates = BoardUpdates(read, interval=0.01)
        first = updates.events()
        initial = await anext(first)
        assert '"incomplete"' in initial
        second = updates.events()
        assert await anext(second) == initial
        assert len(calls) == 1  # A second view reuses the scan, not another poller.
        assert await anext(first) == ": keepalive\n\n"
        state["lane"] = "review"
        event = await anext(first)
        assert json.loads(event.split("data: ")[1])["tasks"][0]["lane"] == "review"
        await first.aclose()
        assert updates.worker is not None
        await second.aclose()
        assert updates.worker is None and not updates.listeners and updates.latest is None

    asyncio.run(check())


def test_projected_task_stream_only_delivers_selected_changes_and_shares_scan():
    async def check():
        state = [{"id": "a", "title": "selected", "lane": "todo"}, {"id": "b", "title": "private-other", "lane": "todo"}]
        updates = BoardUpdates(lambda: {"tasks": [dict(item) for item in state]}, interval=.01)
        select = lambda snapshot: {"task": next((row for row in snapshot["tasks"] if row["id"] == "a"), None)}
        board = updates.events()
        panel = updates.events(projection=select)
        assert 'private-other' in await anext(board)
        initial = await anext(panel)
        assert '"selected"' in initial and 'private-other' not in initial
        state[1]["lane"] = "running"
        while (board_event := await asyncio.wait_for(anext(board), 1)).startswith(":"):
            pass
        assert json.loads(board_event.split("data: ")[1])["tasks"][1]["lane"] == "running"
        event = await asyncio.wait_for(anext(panel), 1)
        assert event == ": keepalive\n\n"
        state[0]["lane"] = "review"
        while (event := await asyncio.wait_for(anext(panel), 1)).startswith(":"):
            pass
        assert json.loads(event.split("data: ")[1])["task"]["lane"] == "review"
        await panel.aclose(); await board.aclose()
        assert updates.worker is None and not updates.listeners
    asyncio.run(check())


@pytest.mark.parametrize("compact", [False, True])
def test_http_stream_delivers_saved_task_without_replaying_a_write(compact):
    class EmptyCatalog:
        def refresh(self):
            return {"fetchedAt": "2026-10-25T00:00:00Z", "sessions": [], "providers": [], "processError": False}

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    address = "http://127.0.0.1:" + str(listener.getsockname()[1])
    server = uvicorn.Server(uvicorn.Config(create_app(catalog=EmptyCatalog()), log_level="error"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    worker.start()
    try:
        # Wait on the actual server readiness flag; no global service is involved.
        import time
        deadline = time.monotonic() + 5
        while not server.started and worker.is_alive() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert server.started
        with httpx.Client(base_url=address, trust_env=False, timeout=8) as client:
            token = client.get("/api/local-session-connection").json()["token"]
            client.headers["X-Local-Session-Token"] = token
            with client.stream("GET", "/api/local-sessions/board/events" + ("?compact=true" if compact else "")) as response:
                assert response.status_code == 200
                assert response.headers["content-type"].startswith("text/event-stream")
                lines = response.iter_lines()
                assert next(lines) == "event: board"
                initial = json.loads(next(lines)[6:])
                assert initial["tasks"] == []
                assert initial.get("sessionEncoding") == ("references-v1" if compact else None)
                payload = {"id": "synthetic-stream-task", "title": "合成实时更新验收"}
                assert client.post("/api/local-sessions/tasks", json=payload).status_code == 201
                for line in lines:
                    if line.startswith("data: "):
                        data = json.loads(line[6:])
                        if data["tasks"]:
                            assert data["tasks"][0]["id"] == payload["id"]
                            break
                assert len(client.get("/api/local-sessions/board").json()["tasks"]) == 1
    finally:
        server.should_exit = True
        worker.join(timeout=5)
        listener.close()
        assert not worker.is_alive()


def test_task_stream_is_authenticated_and_contains_only_the_selected_task():
    class EmptyCatalog:
        def refresh(self):
            return {"fetchedAt": "2026-10-25T00:00:00Z", "sessions": [], "providers": [], "processError": False}
    listener = socket.socket(); listener.bind(("127.0.0.1", 0))
    address = "http://127.0.0.1:" + str(listener.getsockname()[1])
    server = uvicorn.Server(uvicorn.Config(create_app(catalog=EmptyCatalog()), log_level="error"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True); worker.start()
    try:
        import time
        deadline = time.monotonic() + 5
        while not server.started and worker.is_alive() and time.monotonic() < deadline: time.sleep(.01)
        assert server.started
        with httpx.Client(base_url=address, trust_env=False, timeout=8) as client:
            path = "/api/local-sessions/tasks/task-alpha-123/events"
            assert client.get(path).status_code == 401
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            assert client.post("/api/local-sessions/tasks", json={"id": "task-alpha-123", "title": "selected"}).status_code == 201
            assert client.post("/api/local-sessions/tasks", json={"id": "task-beta-123", "title": "private-other"}).status_code == 201
            with client.stream("GET", path) as response:
                assert response.status_code == 200
                lines = response.iter_lines()
                assert next(lines) == "event: board"
                data = json.loads(next(lines)[6:])
                assert data["task"]["id"] == "task-alpha-123" and "private-other" not in json.dumps(data)
                result = client.post("/api/local-sessions/tasks/batch", json={"action": "review", "targets": [{"id": "task-alpha-123", "revision": 1}]})
                assert result.status_code == 200 and result.json()["changed"]
                for line in lines:
                    if line.startswith("data: "):
                        data = json.loads(line[6:])
                        if data["task"]["lane"] == "review": break
                assert data["task"]["id"] == "task-alpha-123" and "private-other" not in json.dumps(data)
    finally:
        server.should_exit = True; worker.join(timeout=5); listener.close()
        assert not worker.is_alive()


def test_http_selected_session_stream_ignores_unchanged_scans_and_other_session():
    class SyntheticCatalog:
        def __init__(self):
            self.calls = 0
            self.selected_status = "idle"
            self.other_status = "idle"

        def refresh(self):
            self.calls += 1
            return {"fetchedAt": str(self.calls), "providers": [], "processError": False, "sessions": [
                {"id": "codex:chosen", "nativeId": "chosen", "tool": "codex",
                 "title": "selected", "status": self.selected_status, "active": self.selected_status == "running"},
                {"id": "qoder:other", "nativeId": "other", "tool": "qoder",
                 "title": "private-other", "status": self.other_status, "active": self.other_status == "running"},
            ]}

    catalog = SyntheticCatalog()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    address = "http://127.0.0.1:" + str(listener.getsockname()[1])
    server = uvicorn.Server(uvicorn.Config(create_app(catalog=catalog), log_level="error"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    worker.start()
    try:
        import time
        deadline = time.monotonic() + 5
        while not server.started and worker.is_alive() and time.monotonic() < deadline:
            time.sleep(.01)
        assert server.started
        with httpx.Client(base_url=address, trust_env=False, timeout=8) as client:
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            tasks = client.get("/api/local-sessions/board").json()["tasks"]
            task_id = next(task["id"] for task in tasks if task["sessionId"] == "codex:chosen")
            with client.stream("GET", f"/api/local-sessions/tasks/{task_id}/events") as response:
                assert response.status_code == 200
                lines = response.iter_lines()
                assert next(lines) == "event: board"
                initial = json.loads(next(lines)[6:])
                assert "private-other" not in json.dumps(initial)
                observed = initial["task"]["session"]["stateObservedAt"]
                assert next(lines) == ""
                assert next(lines) == ": keepalive"
                assert next(lines) == ""
                catalog.other_status = "running"
                assert next(lines) == ": keepalive"
                assert next(lines) == ""
                assert catalog.calls >= 3
                catalog.selected_status = "running"
                assert next(lines) == "event: board"
                changed = json.loads(next(lines)[6:])
                assert changed["task"]["session"]["status"] == "running"
                assert changed["task"]["session"]["stateObservedAt"] > observed
                assert "private-other" not in json.dumps(changed)
                assert next(lines) == ""
                assert next(lines) == ": keepalive"
    finally:
        server.should_exit = True
        worker.join(timeout=5)
        listener.close()
        assert not worker.is_alive()


def test_scan_failure_is_explicit_without_exposing_details():
    async def check():
        def fail():
            raise OSError("private-path-or-config")

        updates = BoardUpdates(fail)
        stream = updates.events()
        event = await anext(stream)
        assert "event: unavailable" in event
        assert "private-path" not in event
        await stream.aclose()
        assert updates.worker is None

    asyncio.run(check())


def test_message_stream_is_scoped_authenticated_and_updates_without_board_scans():
    class MessageCatalog:
        records = {"codex:synthetic": {}}
        reads = 0
        text = "first visible message"

        def refresh(self):
            raise AssertionError("selected conversation must not scan the board")

        def messages(self, session_id, *, before=None, limit=60):
            assert session_id == "codex:synthetic"
            assert before is None and limit == 60
            self.reads += 1
            return {"session": {"id": session_id}, "messages": [{"role": "assistant", "text": self.text}], "historyNote": "synthetic"}

    catalog = MessageCatalog()
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    address = "http://127.0.0.1:" + str(listener.getsockname()[1])
    server = uvicorn.Server(uvicorn.Config(create_app(catalog=catalog), log_level="error"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    worker.start()
    try:
        import time
        deadline = time.monotonic() + 5
        while not server.started and worker.is_alive() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert server.started
        with httpx.Client(base_url=address, trust_env=False, timeout=5) as client:
            path = "/api/local-sessions/codex%3Asynthetic/messages/events"
            assert client.get(path).status_code == 401
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            with client.stream("GET", path) as response:
                assert response.status_code == 200
                lines = response.iter_lines()
                assert next(lines) == "event: messages"
                assert json.loads(next(lines)[6:])["messages"][0]["text"] == catalog.text
                catalog.text = "second visible message"
                for line in lines:
                    if line.startswith("data: ") and "second visible" in line:
                        break
                else:
                    raise AssertionError("message update not received")
            # Reader ownership ends with the last subscriber; no background scan.
            time.sleep(0.1)
            before = catalog.reads
            time.sleep(1.1)
            assert catalog.reads == before
    finally:
        server.should_exit = True
        worker.join(timeout=5)
        listener.close()
        assert not worker.is_alive()
