import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.workflow_runtime.local_sessions.updates import BoardUpdates

TARGETS = {"sample": {"label": "合成目录", "moduleId": "board-task-sample"}}
ADAPTERS = [{"id": "codex-cli", "label": "Codex", "models": []}]


def test_selected_tool_history_includes_child_reply_identity_without_other_private_data():
    from newma_workflow.agent_contract import TaskEvent
    from newma_workflow.workflow_runtime.local_sessions.runs import project_run_event

    event = TaskEvent(task_id="owned", sequence=1, type="progress", data={"kind": "tool", "itemId": "child",
        "childMessageId": "1", "childOutput": "public", "childOutputTruncated": True, "other": "PRIVATE"})
    assert project_run_event(event, "child")["data"] == {"kind": "tool", "itemId": "child", "childMessageId": "1", "childOutput": "public", "childOutputTruncated": True}
    assert project_run_event(event, "another")["data"] == {}


class Gateway:
    def __init__(self):
        self.created, self.cancelled, self.reads = [], [], []
        self.status = "queued"
        self.fail_submit = False

    def task(self):
        return SimpleNamespace(id="gateway-owned-123", status=self.status,
                               result={"answer": "合成任务结果", "actions": [{"id": "never-execute"}]}, error=None)

    async def create(self, request, **scope):
        self.created.append((request, scope))
        if self.fail_submit:
            raise RuntimeError("connection lost after POST")
        return self.task()

    async def get(self, task_id):
        self.reads.append(task_id)
        return self.task()

    async def cancel(self, task_id):
        self.cancelled.append(task_id)
        self.status = "cancelled"
        return self.task()


def fixture(path=":memory:"):
    store = TaskStore(path)
    task = store.create({"title": "合成任务", "description": "只返回测试文本"}, "manual-run-task")
    request = dict(requestId="synthetic-request-123", revision=task["revision"],
                   targetId="sample", adapter="codex-cli", model="test-model")
    gateway = Gateway()
    runs = BoardRuns(store, gateway, TARGETS, ADAPTERS, poll_seconds=0.001)
    return store, task, request, gateway, runs


@pytest.mark.parametrize("adapter", ["claude-native", "opencode-native"])
@pytest.mark.parametrize("outcome", ["rejected", "delivered", "missing", "unavailable"])
def test_early_cancel_settles_queued_input_before_marking_the_run_terminal(adapter, outcome):
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, runs = fixture()
        req["adapter"] = adapter
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123", nativeThreadId="native-owned")
        store.save_run_input(run["id"], {"requestId": "pending", "status": "queued", "error": ""})
        delivered = {"requestId": "earlier", "status": "delivered", "error": ""}
        store.save_run_input(run["id"], delivered)
        reads = []
        async def events(task_id):
            reads.append(task_id)
            if outcome == "unavailable":
                raise ConnectionError("synthetic unavailable")
            if outcome == "missing":
                return []
            return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "input-state", "requestId": "pending",
                "status": outcome, "error": "当前执行已停止，补充未发送" if outcome == "rejected" else ""})]
        gateway.list_events = events
        try:
            stopped = await runs.cancel(task["id"], run["id"])
            assert stopped["status"] == "cancelled" and stopped["nativeThreadId"] == "native-owned"
            receipt = stopped["inputs"]["pending"]
            assert receipt["status"] == (outcome if outcome in {"rejected", "delivered"} else "unconfirmed")
            if outcome == "rejected":
                assert "未发送" in receipt["error"]
            elif outcome in {"missing", "unavailable"}:
                assert "待核验" in receipt["error"] and "不会自动重发" in receipt["error"]
            assert stopped["inputs"]["earlier"] == delivered
            assert await runs.cancel(task["id"], run["id"]) == stopped
            assert reads == ["gateway-owned-123"] and gateway.cancelled == ["gateway-owned-123"]
            assert not gateway.created
        finally:
            await runs.close(); store.close()
    asyncio.run(check())


def test_observer_notifies_only_after_persisted_run_change():
    async def check():
        store, task, request, gateway, _ = fixture()
        run, _ = store.reserve_run(task["id"], request)
        store.update_run(run["id"], gatewayTaskId="gateway-owned-123")
        queue = asyncio.Queue()
        notices = []

        async def subscribe(_task_id): return queue
        async def unsubscribe(_task_id, _queue): pass
        gateway.subscribe_status, gateway.unsubscribe_status = subscribe, unsubscribe
        runs = BoardRuns(store, gateway, TARGETS, ADAPTERS, poll_seconds=30,
                         on_change=lambda: notices.append(store.run(run["id"])["status"]))
        observer = asyncio.create_task(runs._observe(run["id"]))
        try:
            while not gateway.reads: await asyncio.sleep(.001)
            notices.clear()  # The first read may persist missing run fields.
            gateway.status = "running"
            queue.put_nowait(SimpleNamespace(task_id="gateway-owned-123", type="progress", data={"kind": "turn"}))
            while not notices: await asyncio.sleep(.001)
            assert notices == ["running"]
            before = len(gateway.reads)
            queue.put_nowait(SimpleNamespace(task_id="gateway-owned-123", type="completed", data={}))
            await asyncio.wait_for(queue.join(), 1)
            while len(gateway.reads) == before: await asyncio.sleep(.001)
            assert notices == ["running"]  # Hint alone does not change Gateway truth.
            gateway.status = "completed"
            queue.put_nowait(SimpleNamespace(task_id="gateway-owned-123", type="completed", data={}))
            await asyncio.wait_for(observer, 1)
            assert notices == ["running", "completed"]
        finally:
            observer.cancel()
            await asyncio.gather(observer, return_exceptions=True)
            store.close()
    asyncio.run(asyncio.wait_for(check(), 2))


def test_observer_pushes_persisted_status_to_board_without_catalog_scan():
    async def check():
        store, task, request, gateway, _ = fixture()
        run, _ = store.reserve_run(task["id"], request)
        store.update_run(run["id"], gatewayTaskId="gateway-owned-123")
        scans = []

        def full():
            scans.append(1)
            return {"sessions": [], "tasks": store.list(view="all")}

        updates = BoardUpdates(full, interval=30, read_fast=lambda snapshot: {**snapshot, "tasks": store.list(view="all")})
        stream = updates.events()
        await anext(stream)
        gateway.status = "running"
        observer = asyncio.create_task(BoardRuns(store, gateway, TARGETS, ADAPTERS, poll_seconds=30,
                                                on_change=updates.notify)._observe(run["id"]))
        try:
            event = await asyncio.wait_for(anext(stream), 1)
            import json
            assert json.loads(event.split("data: ")[1])["tasks"][0]["currentRun"]["status"] == "running"
            assert scans == [1]
        finally:
            observer.cancel()
            await asyncio.gather(observer, return_exceptions=True)
            await stream.aclose()
            store.close()
    asyncio.run(check())


def test_http_board_stream_receives_run_status_without_waiting_for_catalog_scan(monkeypatch):
    import json
    import socket
    import threading
    import time
    import httpx
    import uvicorn
    from newma_workflow.workflow_runtime.local_sessions import server as board_server

    class SlowScan(BoardUpdates):
        def __init__(self, *args, **kwargs):
            kwargs["interval"] = 30
            super().__init__(*args, **kwargs)

    class EmptyCatalog:
        def __init__(self): self.calls = 0
        def refresh(self):
            self.calls += 1
            return {"sessions": [], "providers": [], "processError": False}

    monkeypatch.setattr(board_server, "BoardUpdates", SlowScan)
    store, task, request, gateway, _ = fixture()
    gateway.status = "running"
    catalog = EmptyCatalog()
    app = create_app(catalog=catalog, task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=ADAPTERS)
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    address = "http://127.0.0.1:" + str(listener.getsockname()[1])
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    worker = threading.Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
    worker.start()
    try:
        deadline = time.monotonic() + 5
        while not server.started and worker.is_alive() and time.monotonic() < deadline: time.sleep(.01)
        assert server.started
        with httpx.Client(base_url=address, trust_env=False, timeout=4) as client:
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            with client.stream("GET", f"/api/local-sessions/tasks/{task['id']}/events") as response:
                lines = response.iter_lines()
                assert next(lines) == "event: board"
                initial = json.loads(next(lines)[6:])
                assert initial["task"].get("currentRun") is None
                assert client.post(f"/api/local-sessions/tasks/{task['id']}/runs", json={**request, "confirm": True}).status_code == 202
                for line in lines:
                    if line.startswith("data: "):
                        data = json.loads(line[6:])
                        if (data["task"].get("currentRun") or {}).get("status") == "running": break
                assert catalog.calls == 0  # Managed task updates never scan the native catalog.
    finally:
        server.should_exit = True
        worker.join(timeout=5)
        listener.close()
        store.close()
        assert not worker.is_alive()


def test_observer_wakes_from_status_hints_and_cleans_up():
    async def check():
        store, task, request, gateway, _ = fixture()
        run, _ = store.reserve_run(task["id"], request)
        store.update_run(run["id"], gatewayTaskId="gateway-owned-123")
        queue, ready, removed = asyncio.Queue(), asyncio.Event(), []

        async def subscribe(_task_id):
            ready.set()
            return queue

        async def unsubscribe(task_id, value):
            removed.append((task_id, value))

        gateway.subscribe_status, gateway.unsubscribe_status = subscribe, unsubscribe
        observer = asyncio.create_task(BoardRuns(store, gateway, TARGETS, ADAPTERS, poll_seconds=30)._observe(run["id"]))
        try:
            await asyncio.wait_for(ready.wait(), 1)
            while not gateway.reads:
                await asyncio.sleep(.001)
            gateway.status = "running"
            queue.put_nowait(SimpleNamespace(task_id="gateway-owned-123", type="progress", data={"kind": "turn"}))
            async def wait_running():
                while store.run(run["id"])["status"] != "running":
                    await asyncio.sleep(.001)
            await asyncio.wait_for(wait_running(), 1)
            gateway.status = "completed"
            queue.put_nowait(SimpleNamespace(task_id="gateway-owned-123", type="completed", data={}))
            await asyncio.wait_for(observer, 1)
            assert store.run(run["id"])["status"] == "completed"
            assert removed == [("gateway-owned-123", queue)]
        finally:
            observer.cancel()
            await asyncio.gather(observer, return_exceptions=True)
            store.close()
    asyncio.run(check())


@pytest.mark.parametrize("native_thread", [None, "shared-native-thread"])
def test_codex_continuation_does_not_cross_profile_or_reserve_a_new_run(native_thread):
    async def check():
        store = TaskStore()
        task = store.create({"title": "profile test"}, "profile-task")
        request = {"requestId": "first-run", "revision": 1, "targetId": "sample", "adapter": "codex-native", "model": ""}
        old, _ = store.reserve_run(task["id"], request, codex_profile="default")
        store.update_run(old["id"], status="completed", nativeThreadId=native_thread)
        gateway = Gateway()
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "codex-native", "conversation": True}], codex_profile="profile-other")
        next_request = {**request, "requestId": "other-run", "revision": store.get(task["id"])["revision"]}
        with pytest.raises(ValueError, match="Codex.*配置"):
            await runs.start(task["id"], next_request)
        assert store.run("other-run") is None and not gateway.created
        await runs.close(); store.close()
    asyncio.run(check())


def test_codex_branch_rejects_another_profile_before_native_execution():
    async def check():
        store = TaskStore()
        task = store.create({"title": "branch"}, "branch-task")
        task["branchSource"] = {"tool": "codex", "targetId": "sample", "threadId": "same-thread",
                                "sessionId": "codex:profile-source:same-thread", "taskId": "original"}
        with store.lock, store.db:
            store._save(task)
        gateway = Gateway()
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "codex-native", "conversation": True}], codex_profile="profile-other")
        request = {"requestId": "branch-run", "revision": task["revision"], "targetId": "sample", "adapter": "codex-native", "model": "", "text": "continue"}
        with pytest.raises(ValueError, match="Codex.*配置"):
            await runs.start(task["id"], request)
        assert not store.runs() and not gateway.created
        await runs.close(); store.close()
    asyncio.run(check())


def test_codex_continuation_in_same_profile_persists_server_owned_profile():
    async def check():
        store = TaskStore()
        task = store.create({"title": "same profile"}, "profile-same")
        request = {"requestId": "first-run", "revision": 1, "targetId": "sample", "adapter": "codex-native", "model": ""}
        old, _ = store.reserve_run(task["id"], request, codex_profile="profile-same")
        store.update_run(old["id"], status="completed", nativeThreadId="native-thread")
        gateway = Gateway()
        gateway.status = "completed"
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "codex-native", "conversation": True}], poll_seconds=.001, codex_profile="profile-same")
        request.update(requestId="next-run", revision=store.get(task["id"])["revision"])
        reserved = await runs.start(task["id"], request)
        assert reserved["codexProfile"] == "profile-same"
        await until(lambda: store.run("next-run")["status"] == "completed")
        assert len(gateway.created) == 1
        await runs.close(); store.close()
    asyncio.run(check())


def test_codex_history_checkpoint_does_not_fork_a_thread_in_another_profile():
    async def check():
        store = TaskStore()
        task = store.create({"title": "original"}, "original-task")
        request = {"requestId": "original-run", "revision": 1, "targetId": "sample", "adapter": "codex-native", "model": "", "text": "initial"}
        run, _ = store.reserve_run(task["id"], request, codex_profile="profile-source")
        store.update_run(run["id"], status="completed", nativeThreadId="same-thread")
        branch = store.branch_checkpoint(task["id"], run["id"], "before", "turn-1", store.get(task["id"])["revision"])
        gateway = Gateway()
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "codex-native", "conversation": True}], codex_profile="profile-other")
        fork = {**request, "requestId": "fork-run", "revision": branch["revision"], "text": "branch"}
        with pytest.raises(ValueError, match="Codex.*配置"):
            await runs.start(branch["id"], fork)
        assert store.run("fork-run") is None and not gateway.created
        await runs.close(); store.close()
    asyncio.run(check())


def test_api_binds_codex_profile_from_server_not_browser():
    class Catalog:
        codex_profile = "server-owned"
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store = TaskStore()
    task = store.create({"title": "profile"}, "api-profile-task")
    gateway = Gateway()
    gateway.status = "completed"
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{"id": "codex-native", "conversation": True}])
    request = {"requestId": "api-profile-run", "revision": task["revision"], "targetId": "sample",
               "adapter": "codex-native", "model": "", "confirm": True}
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        url = f"/api/local-sessions/tasks/{task['id']}/runs"
        assert client.post(url, json={**request, "codexProfile": "profile-forged"}).status_code == 422
        assert not store.runs()
        response = client.post(url, json=request)
        assert response.status_code == 202
        assert response.json()["codexProfile"] == "profile-server-owned"
    store.close()


@pytest.mark.parametrize('adapter_id', ['openclaw-native', 'claude-native', 'opencode-native', 'codex-native'])
def test_unconfirmed_native_readback_is_scoped_and_read_only(adapter_id):
    class EmptyCatalog:
        def refresh(self): return {'sessions': [], 'providers': [], 'processError': False}
    store, task, req, gateway, _ = fixture()
    req['adapter'] = adapter_id
    run, _ = store.reserve_run(task['id'], req)
    store.update_run(run['id'], status='unconfirmed')
    calls = []
    async def inspect(task_id, card_id, module_id):
        calls.append((task_id, card_id, module_id))
        return {'status': 'unconfirmed', 'candidate': 'synthetic candidate'}
    gateway.inspect_unconfirmed = inspect
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{'id': adapter_id, 'conversation': True}])
    with TestClient(app) as client:
        store.update_run(run['id'], status='unconfirmed', gatewayTaskId='gateway-owned-123')
        url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/readback"
        assert client.get(url).status_code == 401 and not calls
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        assert client.get(url.replace(task['id'], 'other-card')).status_code == 404
        before = store.run(run['id'])
        response = client.get(url)
        assert response.status_code == 200 and response.json() == {'status': 'unconfirmed', 'candidate': 'synthetic candidate', 'canReconcile': False}
        assert calls == [('gateway-owned-123', task['id'], 'board-task-sample')] and store.run(run['id']) == before and not gateway.created
        store.update_run(run['id'], status='completed')
        assert client.get(url).status_code == 409 and len(calls) == 1
    store.close()


def test_unconfirmed_openclaw_readback_rejects_late_result_after_status_changes():
    class EmptyCatalog:
        def refresh(self): return {'sessions': [], 'providers': [], 'processError': False}
    store, task, req, gateway, _ = fixture()
    req['adapter'] = 'openclaw-native'
    run, _ = store.reserve_run(task['id'], req)
    store.update_run(run['id'], status='unconfirmed')
    async def inspect(*_):
        store.update_run(run['id'], status='completed')
        return {'status': 'unconfirmed', 'candidate': 'stale candidate'}
    gateway.inspect_unconfirmed = inspect
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{'id': 'openclaw-native', 'conversation': True}])
    with TestClient(app) as client:
        store.update_run(run['id'], status='unconfirmed', gatewayTaskId='gateway-owned-123')
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        response = client.get(f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/readback")
        assert response.status_code == 409 and 'stale candidate' not in response.text
    store.close()


def test_adapter_target_scope_rejects_unavailable_project_before_reservation():
    async def check():
        store, task, req, gateway, _ = fixture()
        adapter = {"id": "codex-cli", "targetIds": ["other"]}
        runs = BoardRuns(store, gateway, TARGETS, [adapter], poll_seconds=.001)
        with pytest.raises(ValueError, match="不支持所选工程"):
            await runs.start(task["id"], req)
        assert not store.runs() and not gateway.created
        adapter["targetIds"] = ["sample"]
        gateway.status = "completed"
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["status"] == "completed")
        await runs.close(); store.close()
    asyncio.run(check())


def test_child_stop_api_checks_confirmation_run_owner_and_capability():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    gateway.status = "running"
    calls = []
    async def stop_subtask(task_id, subtask_id, **identity):
        calls.append((task_id, subtask_id, identity))
        return {"subtaskId": subtask_id, "status": "requested"}
    gateway.stop_subtask = stop_subtask
    adapters = [{"id": "claude-native", "conversation": True, "subtaskStop": True}]
    req["adapter"] = "claude-native"
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=adapters)
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        base = "/api/local-sessions/tasks/" + task["id"] + "/runs"
        created = client.post(base, json={**req, "confirm": True})
        assert created.status_code == 202
        run_id = created.json()["id"]
        store.update_run(run_id, status="running", gatewayTaskId="gateway-owned-123")
        url = base + "/" + run_id + "/subtasks/child/stop"
        assert client.post(url, json={"confirm": False}).status_code == 403
        assert client.post(url.replace(task["id"], "another-card"), json={"confirm": True}).status_code == 404
        assert not calls
        result = client.post(url, json={"confirm": True})
        assert result.status_code == 200 and result.json()["status"] == "requested"
        assert store.run(run_id)["status"] == "running" and not gateway.cancelled
        assert client.post(url, json={"confirm": True, "itemId": "launch", "subtaskRunId": "002"}).status_code == 200
        adapters[0]["subtaskStop"] = False
        assert client.post(url, json={"confirm": True}).status_code == 409
        assert calls == [("gateway-owned-123", "child", {}),
            ("gateway-owned-123", "child", {"item_id": "launch", "subtask_run_id": "002"})]
    store.close()



def test_background_refresh_checks_card_capability_and_status_without_creating_task():
    class EmptyCatalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    req["adapter"] = "claude-native"
    run, _ = store.reserve_run(task["id"], req)
    calls = []
    async def refresh(task_id):
        calls.append(task_id)
        return {"status": "observed", "taskCount": 0}
    gateway.refresh_background_tasks = refresh
    adapters = [{"id": "claude-native", "backgroundTaskRefresh": True}]
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=adapters)
    with TestClient(app) as client:
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/background-tasks/refresh"
        assert client.post(url).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(url.replace(task["id"], "foreign-card")).status_code == 404
        assert client.post(url).json() == {"status": "observed", "taskCount": 0}
        adapters[0]["backgroundTaskRefresh"] = False
        assert client.post(url).status_code == 409
        adapters[0]["backgroundTaskRefresh"] = True
        store.update_run(run["id"], status="completed")
        assert client.post(url).status_code == 409
        assert calls == ["gateway-owned-123"] and not gateway.created and not gateway.cancelled
    store.close()

async def until(check):
    for _ in range(100):
        if check():
            return
        await asyncio.sleep(0.002)
    assert check()


@pytest.mark.parametrize("adapter,field,capability", [("codex-native", "effort", "reasoningEfforts"),
    ("claude-native", "effort", "reasoningEfforts"), ("qoder-native", "effort", "reasoningEfforts"),
    ("opencode-native", "variant", "variants")])
def test_model_parameters_are_validated_persisted_and_not_changed_on_replay(tmp_path, adapter, field, capability):
    async def check():
        path = tmp_path / "tasks.sqlite3"
        store, task, req, gateway, _ = fixture(path)
        gateway.status = "completed"
        adapters = [{"id": adapter, "conversation": True, "models": [{"id": "test-model", capability: [{"id": "high"}]}]}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        req.update(adapter=adapter)
        for invalid in ({field: "unknown"}, {field: "high", "model": "unknown"},
                        {field: "high", "operation": "compact"}, {"variant" if field == "effort" else "effort": "high"}):
            with pytest.raises(ValueError):
                await runs.start(task["id"], {**req, **invalid})
        assert not store.runs() and not gateway.created
        selected = {**req, field: "high"}
        await runs.start(task["id"], selected)
        await until(lambda: store.run(req["requestId"])["status"] == "completed")
        assert gateway.created[0][0].input == {"conversationId": task["id"], field: "high"}
        await runs.start(task["id"], selected)
        with pytest.raises(ValueError):
            await runs.start(task["id"], req)
        assert len(gateway.created) == 1
        await runs.close(); store.close()
        reopened = TaskStore(path)
        assert reopened.run(req["requestId"])["request"] == selected
        reopened.close()
    asyncio.run(check())


def test_optional_model_parameters_preserve_old_api_request_receipts():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    gateway.status = "completed"
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=ADAPTERS)
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        url = "/api/local-sessions/tasks/" + task["id"] + "/runs"
        old = client.post(url, json={**req, "confirm": True})
        assert old.status_code == 202 and "effort" not in old.json()["request"] and "variant" not in old.json()["request"]
        assert "webTools" not in old.json()["request"] and "webSearch" not in old.json()["request"]
        same = client.post(url, json={**req, "confirm": True, "effort": None, "variant": None, "webTools": False, "webSearch": None})
        assert same.status_code == 202 and same.json()["id"] == old.json()["id"]
        assert client.post(url, json={**req, "confirm": True, "effort": ""}).status_code == 422
        assert client.post(url, json={**req, "confirm": True, "webTools": "true"}).status_code == 422
        assert client.post(url, json={**req, "confirm": True, "webSearch": True}).status_code == 422
    store.close()


def test_mcp_catalog_requires_active_task_and_sends_only_selected_ids(tmp_path):
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    calls = []
    async def mcp_options(workspace, adapter):
        calls.append((workspace, adapter))
        return {"supported": adapter == "claude-native", "servers": [{"id": "project:marker", "label": "marker"}], "note": "synthetic"}
    gateway.mcp_options = mcp_options
    gateway.status = "completed"
    targets = {"sample": {**TARGETS["sample"], "workspace": str(tmp_path)}}
    adapters = [{"id": "claude-native", "conversation": True, "mcp": True}]
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=targets,
                     run_adapters=adapters, attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        prefix = "/api/local-sessions/tasks/" + task["id"]
        params = {"targetId": "sample", "adapter": "claude-native"}
        assert client.get(prefix + "/mcp-options", params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(prefix + "/mcp-options", params=params).json()["supported"] is True
        assert calls == [(str(tmp_path), "claude-native")] and not gateway.created
        assert client.get(prefix + "/mcp-options", params={**params, "targetId": "arbitrary"}).status_code == 422
        payload = {**req, "adapter": "claude-native", "confirm": True, "mcpServers": ["project:marker"]}
        for selected in (["unknown"], ["project:marker", "project:marker"]):
            assert client.post(prefix + "/runs", json={**payload, "mcpServers": selected}).status_code == 409
        assert client.post(prefix + "/runs", json={**payload, "mcpServers": [{"command": "arbitrary"}]}).status_code == 422
        assert not gateway.created
        assert client.post(prefix + "/runs", json=payload).status_code == 202
        for _ in range(100):
            if gateway.created:
                break
            import time
            time.sleep(.01)
        assert gateway.created[0][0].input == {"conversationId": task["id"], "mcpServers": ["project:marker"]}
        assert gateway.created[0][0].capability == "module.analyze"
    store.close()


def test_start_once_result_waits_for_user_confirmation_and_preserves_history():
    async def check():
        store, task, req, gateway, runs = fixture()
        one, two = await asyncio.gather(runs.start(task["id"], req), runs.start(task["id"], req))
        assert one["id"] == two["id"]
        await until(lambda: bool(gateway.created))
        assert len(gateway.created) == 1
        payload, scope = gateway.created[0]
        assert payload.capability == "module.analyze" and payload.profile == "batch"
        assert payload.model == "test-model" and payload.memory_scope == "task"
        assert scope == {"workspace_id": "kanban-local"}
        row = store.get(task["id"])
        assert row["running"] and row["lane"] == "running"
        assert store.apply([{"id": row["id"], "revision": row["revision"]}], "archive")["skipped"]
        gateway.status = "completed"
        await until(lambda: store.get(task["id"])["lane"] == "review")
        row = store.get(task["id"])
        assert row["currentRun"]["status"] == "completed" and not row["running"]
        assert "answer" not in row["currentRun"]  # Snapshot stays compact.
        assert store.runs(task["id"])[0]["answer"] == "合成任务结果"
        assert "actions" not in store.runs(task["id"])[0]
        store.apply([{"id": row["id"], "revision": row["revision"]}], "done")
        await runs.start(task["id"], req)  # Old request replays receipt, not execution.
        assert store.get(task["id"])["lane"] == "done" and len(gateway.created) == 1
        row = store.get(task["id"])
        await runs.start(task["id"], {**req, "revision": row["revision"], "requestId": "second-request-123"})
        await until(lambda: len(store.runs(task["id"])) == 2)
        assert store.runs(task["id"])[1]["answer"] == "合成任务结果"
        await runs.close()
    asyncio.run(check())


@pytest.mark.parametrize("target", [{"type": "uncommittedChanges"}, {"type": "baseBranch", "branch": "main"}, {"type": "commit", "sha": "abc1234"}, {"type": "custom", "instructions": "检查 src/api\n只检查取消与并发"}])
def test_code_review_preserves_task_state_and_does_not_send_description(target):
    async def check():
        store, task, req, gateway, _ = fixture()
        store.apply([{"id": task["id"], "revision": task["revision"]}], "done")
        current = store.get(task["id"])
        adapters = [{"id": "codex-native", "conversation": True, "review": True, "models": []}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        req.update(adapter="codex-native", revision=current["revision"], operation="review", reviewTarget=target)
        for extra in ({"text": "UNSENT"}, {"attachmentIds": ["file"]}, {"mcpServers": ["tool"]}, {"skillIds": ["skill"]}, {"commandId": "command"}, {"mode": "edit"}, {"mode": "plan"}, {"reviewTarget": None}):
            with pytest.raises(ValueError):
                await runs.start(task["id"], {**req, **extra})
        assert not gateway.created and not store.runs()
        gateway.status = "completed"
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["status"] == "completed")
        payload = gateway.created[0][0]
        assert payload.input == {"conversationId": task["id"], "operation": "review", "reviewTarget": target}
        assert payload.profile == "batch" and payload.capability == "module.analyze"
        assert "不执行原任务" in payload.prompt and task["description"] not in payload.prompt
        assert store.get(task["id"])["lane"] == "done" and store.get(task["id"])["manualLane"]
        await runs.start(task["id"], req)
        assert len(gateway.created) == 1
        with pytest.raises(ValueError, match="代码审查"):
            await runs.append_input(task["id"], req["requestId"], {"requestId": "no-review-steer", "expectedTurnId": "review-turn", "text": "UNSENT"})
        await runs.close()
    asyncio.run(check())


@pytest.mark.parametrize("target", [{"type": "uncommittedChanges"}, {"type": "custom", "instructions": "检查 src/api\n只检查取消与并发"}])
def test_review_api_validates_target_and_explicit_confirmation(target):
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    adapters = [{"id": "codex-native", "conversation": True, "review": True, "models": []}]
    app = create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=adapters)
    req.update(adapter="codex-native", operation="review", reviewTarget=target)
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/runs"
        assert client.post(url, json={**req, "confirm": True}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(url, json=req).status_code == 403
        for target in ({"type": "custom", "instructions": " \n "}, {"type": "custom", "instructions": "x" * 8001}, {"type": "custom", "instructions": "检查API", "branch": "main"}, {"type": "commit", "sha": "HEAD"}, {"type": "baseBranch", "branch": "--help"}, {"type": "baseBranch", "branch": "a\nb"}, {"type": "uncommittedChanges", "cwd": "/elsewhere"}):
            assert client.post(url, json={**req, "confirm": True, "reviewTarget": target}).status_code == 422
        assert not gateway.created and not store.runs()
        result = client.post(url, json={**req, "confirm": True})
        assert result.status_code == 202 and result.json()["request"]["reviewTarget"] == req["reviewTarget"]
    store.close()


@pytest.mark.parametrize("agent", ["codex-native", "qoder-native"])
def test_context_compaction_preserves_business_lane_and_is_idempotent(agent):
    async def check():
        store, task, req, gateway, _ = fixture()
        req.update(adapter=agent)
        first, _ = store.reserve_run(task["id"], req)
        store.update_run(first["id"], status="completed", nativeThreadId="owned-native")
        current = store.get(task["id"])
        store.apply([{"id": current["id"], "revision": current["revision"]}], "done")
        current = store.get(task["id"])
        baseline = {key: current[key] for key in ("lane", "manualLane", "tool", "model")}
        adapters = [{"id": agent, "label": agent, "conversation": True, "compaction": True, "models": []}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        request = {**req, "requestId": "compact-request-123", "revision": current["revision"], "operation": "compact"}
        gateway.status = "completed"
        await runs.start(task["id"], request)
        await until(lambda: store.run(request["requestId"])["status"] == "completed")
        payload = gateway.created[0][0]
        assert payload.input == {"conversationId": task["id"], "operation": "compact"}
        assert payload.profile == "batch" and payload.capability == "module.analyze"
        assert "不执行任务" in payload.prompt and payload.prompt != task["description"]
        assert {key: store.get(task["id"])[key] for key in baseline} == baseline
        await runs.start(task["id"], request)
        assert len(gateway.created) == 1 and store.get(task["id"])["lane"] == "done"
        await runs.close()
    asyncio.run(check())


@pytest.mark.parametrize("agent", ["codex-native", "qoder-native"])
def test_context_compaction_rejects_missing_context_or_mixed_execution(agent):
    async def check():
        store, task, req, gateway, _ = fixture()
        req.update(adapter=agent, operation="compact")
        runs = BoardRuns(store, gateway, TARGETS, [{"id": agent, "compaction": True}], poll_seconds=.001)
        for extra in ({}, {"text": "do work"}, {"attachmentIds": ["file"]}, {"mode": "edit"}):
            try:
                await runs.start(task["id"], {**req, **extra})
                assert False, "invalid compaction was accepted"
            except ValueError:
                pass
        assert not gateway.created and not store.runs()
        await runs.close()
    asyncio.run(check())


def test_context_compaction_cannot_receive_running_input():
    async def check():
        store, task, req, gateway, runs = fixture()
        req.update(adapter="codex-native", operation="compact")
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        calls = []
        async def steer(*args):
            calls.append(args)
        gateway.steer = steer
        try:
            await runs.append_input(task["id"], run["id"], {
                "requestId": "compact-input-123", "expectedTurnId": "compact-turn", "text": "UNSENT_DRAFT"})
            assert False, "compaction accepted new work"
        except ValueError as error:
            assert "整理上下文" in str(error)
        assert not calls and not store.run(run["id"]).get("inputs")
        await runs.close()
    asyncio.run(check())


def test_unknown_submit_is_not_retried_after_restart_and_blocks_edit(tmp_path):
    async def check():
        store, task, req, gateway, runs = fixture(tmp_path / "tasks.sqlite3")
        gateway.fail_submit = True
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["status"] == "unconfirmed")
        await runs.close()
        store.close()
        store = TaskStore(tmp_path / "tasks.sqlite3")
        resumed = BoardRuns(store, gateway, TARGETS, ADAPTERS)
        await resumed.recover()
        await resumed.start(task["id"], req)
        row = store.get(task["id"])
        assert len(gateway.created) == 1 and not row["running"]
        try:
            store.edit(task["id"], row["revision"], {"title": "must not edit"})
            assert False
        except ValueError:
            pass
        assert store.apply([{"id": row["id"], "revision": row["revision"]}], "done")["skipped"]
        await resumed.close()
    asyncio.run(check())


def test_recovery_reads_existing_gateway_task_without_creating_another():
    async def check():
        store, task, req, gateway, runs = fixture()
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["gatewayTaskId"] is not None)
        await runs.close()
        gateway.status = "completed"
        resumed = BoardRuns(store, gateway, TARGETS, ADAPTERS, poll_seconds=0.001)
        await resumed.recover()
        await until(lambda: store.get(task["id"])["lane"] == "review")
        assert len(gateway.created) == 1
        await resumed.close()
    asyncio.run(check())


def test_cancel_is_scoped_to_own_card_and_terminal_status_does_not_roll_back():
    async def check():
        store, task, req, gateway, runs = fixture()
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["gatewayTaskId"] is not None)
        try:
            await runs.cancel("other-card", req["requestId"])
            assert False
        except ValueError:
            pass
        await runs.cancel(task["id"], req["requestId"])
        store.update_run(req["requestId"], status="running")
        assert gateway.cancelled == ["gateway-owned-123"]
        assert store.run(req["requestId"])["status"] == "cancelled"
        assert store.get(task["id"])["lane"] == "incomplete"
        await runs.close()
    asyncio.run(check())


def test_api_requires_confirmation_and_rejects_unconfigured_target_or_browser_cwd():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    route = "/api/local-sessions/tasks/" + task["id"] + "/runs"
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway,
                              run_targets=TARGETS, run_adapters=ADAPTERS)) as client:
        assert client.post(route, json={**req, "confirm": True}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(route, json=req).status_code == 403
        assert client.post(route, json={**req, "confirm": True, "targetId": "unconfigured"}).status_code == 409
        assert client.post(route, json={**req, "confirm": True, "cwd": "/arbitrary/path"}).status_code == 422
        assert not gateway.created
        assert client.post(route, json={**req, "confirm": True}).status_code == 202
        assert client.get(route).json()["runs"][0]["id"] == req["requestId"]


def test_rejects_stale_revision_native_or_archived_tasks():
    async def check():
        store, task, req, gateway, runs = fixture()
        store.edit(task["id"], 1, {"title": "更新需求"})
        try:
            await runs.start(task["id"], req)
            assert False
        except ValueError:
            pass
        row = store.get(task["id"])
        store.apply([{"id": row["id"], "revision": row["revision"]}], "archive")
        try:
            await runs.start(task["id"], {**req, "revision": store.get(task["id"])["revision"]})
            assert False
        except ValueError:
            pass
        assert not store.runs() and not gateway.created
        await runs.close()
    asyncio.run(check())


def test_early_cancel_keeps_native_identity_before_the_first_poll():
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, runs = fixture()
        req["adapter"] = "codex-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        async def events(task_id, after=0):
            return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "thread", "threadId": "native-owned"})]
        gateway.list_events = events
        stopped = await runs.cancel(task["id"], run["id"])
        assert stopped["status"] == "cancelled" and stopped["nativeThreadId"] == "native-owned"
        assert store.owned_native_threads() == {("codex", "native-owned")}
        assert store.run_page(task["id"], summary=True)["continuations"] == [{"adapter": "codex-native", "targetId": "sample"}]
        assert await runs.cancel(task["id"], run["id"]) == stopped
        assert gateway.cancelled == ["gateway-owned-123"] and not gateway.created
        await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize('known_identity', [True, False])
def test_cancel_keeps_native_uncertain_stop_as_unconfirmed(known_identity):
    async def check():
        store, task, req, gateway, runs = fixture()
        req['adapter'] = 'qoder-native'
        run, _ = store.reserve_run(task['id'], req)
        store.update_run(run['id'], status='running', gatewayTaskId='gateway-owned-123',
                         **({'nativeThreadId': 'native-owned'} if known_identity else {}))
        async def cancel(task_id):
            return SimpleNamespace(id=task_id, status='failed', result={}, error='停止结果待核验')
        async def events(task_id, after=0):
            return [SimpleNamespace(type='progress', data={'kind': 'thread', 'threadId': 'native-owned'}),
                    SimpleNamespace(type='failed', data={'code': 'native_unconfirmed'})]
        gateway.cancel, gateway.list_events = cancel, events
        result = await runs.cancel(task['id'], run['id'])
        assert result['status'] == 'unconfirmed' and result['nativeThreadId'] == 'native-owned'
        await runs.close(); store.close()
    asyncio.run(check())


def test_cancel_rejects_a_nonterminal_gateway_outcome():
    async def check():
        store, task, req, gateway, runs = fixture()
        run, _ = store.reserve_run(task['id'], req)
        store.update_run(run['id'], status='running', gatewayTaskId='gateway-owned-123')
        async def cancel(task_id):
            return SimpleNamespace(id=task_id, status='running', result={}, error=None)
        gateway.cancel = cancel
        with pytest.raises(ValueError, match='待核验'):
            await runs.cancel(task['id'], run['id'])
        assert store.run(run['id'])['status'] == 'running'
        await runs.close(); store.close()
    asyncio.run(check())


def test_cancel_preserves_a_known_thread_when_event_replay_is_unavailable():
    async def check():
        store, task, req, gateway, runs = fixture()
        req["adapter"] = "codex-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123", nativeThreadId="native-known")
        async def events(*_):
            raise ConnectionError("synthetic unavailable")
        gateway.list_events = events
        stopped = await runs.cancel(task["id"], run["id"])
        assert stopped["status"] == "cancelled" and stopped["nativeThreadId"] == "native-known"
        assert len(gateway.cancelled) == 1
        await runs.close(); store.close()
    asyncio.run(check())


def test_cancel_still_records_confirmed_stop_if_identity_read_fails():
    async def check():
        store, task, req, gateway, runs = fixture()
        req["adapter"] = "codex-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        async def events(*_):
            raise ConnectionError("synthetic unavailable")
        gateway.list_events = events
        stopped = await runs.cancel(task["id"], run["id"])
        assert stopped["status"] == "cancelled" and "nativeThreadId" not in stopped
        assert "标识暂未读回" in stopped["error"] and len(gateway.cancelled) == 1
        assert await runs.cancel(task["id"], run["id"]) == stopped
        assert len(gateway.cancelled) == 1
        await runs.close(); store.close()
    asyncio.run(check())


def test_native_followup_keeps_task_scope_and_event_replay_is_card_scoped():
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, _ = fixture()
        adapters = [{**ADAPTERS[0], "id": "codex-native", "conversation": True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=0.001)
        req.update(adapter="codex-native", text="合成追问")
        async def events(task_id, after=0):
            rows = [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "thread", "threadId": "native-owned"}),
                    TaskEvent(task_id=task_id, sequence=2, type="completed", data={"answer": "合成任务结果"})]
            return [event for event in rows if event.sequence > after]
        gateway.list_events = events
        gateway.status = "completed"
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["status"] == "completed")
        payload = gateway.created[0][0]
        assert payload.input == {"conversationId": task["id"]} and payload.prompt == "合成追问"
        assert payload.research_scope is None and payload.profile == "batch"
        assert store.run(req["requestId"])["nativeThreadId"] == "native-owned"
        assert store.get(task["id"])["tool"] == "codex"
        stream = [item async for item in runs.events(task["id"], req["requestId"], after=1)]
        assert len(stream) == 2 and '"sequence": 2' in stream[0] and stream[-1].startswith("event: end")
        assert not [item async for item in runs.events("other-card", req["requestId"])]
        await runs.close()
    asyncio.run(check())


def test_observer_reads_only_new_pages_for_pending_receipt():
    from newma_workflow.agent_contract import TaskEvent
    async def check():
        store, task, req, gateway, runs = fixture()
        req["adapter"] = "claude-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        store.save_run_input(run["id"], {"requestId": "reply", "status": "queued", "error": ""})
        rows = [TaskEvent(task_id="gateway-owned-123", sequence=i, type="progress", data={"kind": "thread", "threadId": "native"} if i == 1 else {}) for i in range(1, 66)]
        cursors, calls = [], 0
        async def get(task_id):
            nonlocal calls
            calls += 1
            if calls == 2: rows.append(TaskEvent(task_id=task_id, sequence=66, type="progress", data={"kind": "input-state", "requestId": "reply", "status": "delivered"}))
            return SimpleNamespace(id=task_id, status="completed" if calls == 3 else "running", result={}, error=None)
        async def page(task_id, after, limit):
            cursors.append(after)
            return [row for row in rows if row.sequence > after][:limit]
        async def legacy(*_): raise AssertionError("unbounded read")
        gateway.get, gateway.list_events_page, gateway.list_events = get, page, legacy
        await asyncio.wait_for(runs._observe(run["id"]), 2)
        assert store.run(run["id"])["inputs"]["reply"]["status"] == "delivered"
        assert cursors == [0, 64, 65]
        await runs.close(); store.close()
    asyncio.run(check())


def test_history_pagination_keeps_live_boundary_and_sequence():
    import json
    from newma_workflow.agent_contract import TaskEvent
    async def check():
        store, task, req, gateway, runs = fixture()
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        cursors = []
        async def page(task_id, after, limit):
            cursors.append((after, limit))
            return [TaskEvent(task_id=task_id, sequence=i, type="progress") for i in range(after + 1, min(128, after + limit) + 1)]
        async def legacy(*_): raise AssertionError("unbounded read")
        async def watch(task_id, after):
            assert after == 128
            yield TaskEvent(task_id=task_id, sequence=129, type="completed")
        gateway.list_events_page, gateway.list_events, gateway.watch_events = page, legacy, watch
        stream = [part async for part in runs.events(task["id"], run["id"])]
        events = [json.loads(part.split("data: ", 1)[1]) for part in stream if part.startswith("event: run")]
        assert [event["sequence"] for event in events] == list(range(1, 130))
        assert cursors == [(0, 64), (64, 64), (128, 64)]
        assert sum(part.startswith("event: synced") for part in stream) == 1
        await runs.close(); store.close()
    asyncio.run(check())


def test_legacy_event_client_keeps_full_output_and_compact_client_opts_in():
    from newma_workflow.agent_contract import TaskEvent
    class EmptyCatalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    run, _ = store.reserve_run(task["id"], req)
    store.update_run(run["id"], status="completed", gatewayTaskId="gateway-owned-123")
    async def events(task_id, after=0):
        return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "tool", "itemId": "shell", "output": "EARLY" + "x" * 17000}),
                TaskEvent(task_id=task_id, sequence=2, type="completed", data={})]
    gateway.list_events = events
    route = f'/api/local-sessions/tasks/{task["id"]}/runs/{run["id"]}/events'
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=ADAPTERS)) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert "EARLY" in client.get(route).text
        assert "EARLY" not in client.get(route, params={"compact": "true"}).text
        assert "EARLY" in client.get(route, params={"compact": "true", "toolOutputId": "shell"}).text


def test_tool_output_projection_retains_selected_and_original():
    from newma_workflow.agent_contract import TaskEvent
    from newma_workflow.workflow_runtime.local_sessions.runs import project_run_event
    text = "EARLY" + "x" * 17000 + "LATE"
    for kind, field in [("tool", "output"), ("tool-output", "delta")]:
        event = TaskEvent(task_id="owned", sequence=1, type="progress", data={"kind": kind, "itemId": "shell", field: text})
        ordinary = project_run_event(event)
        assert ordinary["data"][field] == text[-16000:] and ordinary["data"]["outputTruncated"] is True
        assert project_run_event(event, "shell")["data"][field] == text
        assert event.data[field] == text
    other = TaskEvent(task_id="owned", sequence=2, type="progress", data={"kind": "tool-output", "itemId": "other", "delta": "not selected"})
    assert project_run_event(other, "shell")["data"] == {}
    assert project_run_event(other)["data"]["delta"] == "not selected"


def test_replay_sync_boundary_and_live_cursor_do_not_skip_events():
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, runs = fixture()
        await runs.start(task["id"], req)
        await until(lambda: bool(store.run(req["requestId"])["gatewayTaskId"]))
        cursors = []
        async def events(task_id, after=0):
            return [TaskEvent(task_id=task_id, sequence=2, type="progress", data={"kind": "approval-resolved"})] if after < 2 else []
        async def watch(task_id, after=0):
            cursors.append(after)
            yield TaskEvent(task_id=task_id, sequence=3, type="completed", data={})
        gateway.list_events, gateway.watch_events = events, watch
        stream = [item async for item in runs.events(task["id"], req["requestId"], after=1)]
        assert '"sequence": 2' in stream[0]
        assert stream[1].startswith("event: synced")
        assert '"sequence": 3' in stream[2] and stream[3].startswith("event: end")
        assert cursors == [2]
        empty = [item async for item in runs.events(task["id"], req["requestId"], after=2)]
        assert empty[0].startswith("event: synced") and cursors == [2, 2]
        async def broken(task_id, after=0):
            raise RuntimeError("synthetic unavailable")
        gateway.list_events = broken
        failed = [item async for item in runs.events(task["id"], req["requestId"], after=2)]
        assert len(failed) == 1 and failed[0].startswith("event: unavailable")
        await runs.close()
    asyncio.run(check())


def test_run_stream_rejects_gaps_and_wrong_gateway_identity_then_replays_missing_events():
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, runs = fixture()
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        event = lambda owner, seq: TaskEvent(task_id=owner, sequence=seq, type="progress", data={"kind": "text-delta", "itemId": "answer", "delta": str(seq)})
        async def gap(task_id, after=0):
            return [event(task_id, 1), event(task_id, 3)]
        gateway.list_events = gap
        source = runs.events(task["id"], run["id"])
        stream = [await asyncio.wait_for(anext(source), 1) for _ in range(2)]
        await source.aclose()
        assert '"sequence": 1' in stream[0]
        assert stream[1].startswith("event: unavailable") and len(stream) == 2
        async def good(task_id, after=0):
            return [event(task_id, seq) for seq in (1, 2, 3) if seq > after]
        async def watch(task_id, after=0):
            yield event(task_id, after)
            yield event("other-gateway", after + 1)
        gateway.list_events, gateway.watch_events = good, watch
        source = runs.events(task["id"], run["id"], after=1)
        stream = [await asyncio.wait_for(anext(source), 1) for _ in range(4)]
        await source.aclose()
        assert ['"sequence": 2' in stream[0], '"sequence": 3' in stream[1]] == [True, True]
        assert stream[2].startswith("event: synced")
        assert stream[3].startswith("event: unavailable") and len(stream) == 4
        await runs.close(); store.close()
    asyncio.run(check())


def test_run_stream_rejects_live_gap_before_forwarding_later_events():
    async def check():
        from newma_workflow.agent_contract import TaskEvent
        store, task, req, gateway, runs = fixture()
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        async def replay(task_id, after=0):
            return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={})]
        async def watch(task_id, after=0):
            yield TaskEvent(task_id=task_id, sequence=3, type="completed", data={"answer": "incomplete"})
        gateway.list_events, gateway.watch_events = replay, watch
        source = runs.events(task["id"], run["id"])
        stream = [await asyncio.wait_for(anext(source), 1) for _ in range(3)]
        await source.aclose()
        assert '"sequence": 1' in stream[0] and stream[1].startswith("event: synced")
        assert stream[2].startswith("event: unavailable") and len(stream) == 3
        await runs.close(); store.close()
    asyncio.run(check())


def test_planning_requires_declared_adapter_and_stays_read_only():
    async def check():
        store, task, req, gateway, runs = fixture()
        req.update(mode="plan")
        try:
            await runs.start(task["id"], req)
            assert False
        except ValueError:
            pass
        assert not store.runs() and not gateway.created
        runs.adapters = [{"id": "codex-native", "conversation": True, "planning": True}]
        req["adapter"] = "codex-native"
        gateway.status = "completed"
        await runs.start(task["id"], req)
        await until(lambda: store.run(req["requestId"])["status"] == "completed")
        payload = gateway.created[0][0]
        assert payload.input == {"conversationId": task["id"], "interactionMode": "plan"}
        assert payload.capability == "module.analyze" and payload.profile == "batch"
        assert payload.context["vibedesk"]["mode"] == "ask"
        assert store.run(req["requestId"])["request"]["mode"] == "plan"
        assert store.get(task["id"])["lane"] == "review"
        await runs.close()
    asyncio.run(check())


def test_edit_mode_requires_both_adapter_and_target_and_preserves_deduplication():
    async def check():
        store, task, req, gateway, _ = fixture()
        adapters = [{"id": "codex-native", "conversation": True, "editing": True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=0.001)
        req.update(adapter="codex-native", mode="edit")
        try:
            await runs.start(task["id"], req)
            assert False
        except ValueError:
            pass
        assert not gateway.created and not store.runs()
        runs.targets = {"sample": {**TARGETS["sample"], "editable": True}}
        assert runs.options()["targets"][0]["editable"]
        await runs.start(task["id"], req)
        await until(lambda: bool(gateway.created))
        payload = gateway.created[0][0]
        assert payload.capability == "module.edit" and payload.profile == "edit"
        assert payload.context["vibedesk"]["mode"] == "edit"
        try:
            await runs.start(task["id"], {**req, "mode": "read"})
            assert False
        except ValueError:
            pass
        assert len(gateway.created) == 1
        await runs.close()
    asyncio.run(check())


def test_approval_api_requires_own_card_and_explicit_decision():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    run, _ = store.reserve_run(task["id"], req)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
    decisions = []
    async def answer(task_id, approval_id, decision):
        decisions.append((task_id, approval_id, decision))
        return {"status": "sent", "decision": decision}
    gateway.respond_approval = answer
    route = f'/api/local-sessions/tasks/{task["id"]}/runs/{run["id"]}/approvals/test-approval'
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway,
                              run_targets=TARGETS, run_adapters=ADAPTERS)) as client:
        assert client.post(route, json={"confirm": True, "decision": "accept"}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(route, json={"decision": "accept"}).status_code == 403
        assert client.post(route.replace(task["id"], "another-card"), json={"confirm": True, "decision": "accept"}).status_code == 404
        assert client.post(route, json={"confirm": True, "decision": "acceptForSession"}).status_code == 422
        assert client.post(route, json={"decision": "allow-turn-network"}).status_code == 403
        assert client.post(route, json={"decision": "allow-turn-permissions"}).status_code == 403
        for decision in ("accept-session", "cancel"):
            assert client.post(route, json={"decision": decision}).status_code == 403
            assert client.post(route.replace(task["id"], "another-card"), json={"confirm": True, "decision": decision}).status_code == 404
        assert client.post(route.replace(task["id"], "another-card"), json={"confirm": True, "decision": "allow-turn-network"}).status_code == 404
        assert not decisions
        assert client.post(route, json={"confirm": True, "decision": "decline"}).json()["status"] == "sent"
        assert client.post(route, json={"confirm": True, "decision": "allow-turn-network"}).json()["status"] == "sent"
        assert client.post(route, json={"confirm": True, "decision": "allow-turn-permissions"}).json()["status"] == "sent"
        for decision in ("accept-session", "cancel"):
            assert client.post(route, json={"confirm": True, "decision": decision}).json()["status"] == "sent"
        assert decisions == [("gateway-owned-123", "test-approval", decision)
            for decision in ("decline", "allow-turn-network", "allow-turn-permissions", "accept-session", "cancel")]


def test_permission_request_tool_is_opt_in_and_only_for_codex_edit():
    async def check():
        store, task, req, gateway, _ = fixture()
        targets = {"sample": {**TARGETS["sample"], "editable": True}}
        adapters = [{"id": "codex-native", "conversation": True, "editing": True, "permissionRequests": True}, {"id": "claude-native", "conversation": True, "editing": True}]
        runs = BoardRuns(store, gateway, targets, adapters, poll_seconds=.001)
        try:
            for override in ({"adapter": "codex-native", "mode": "read"}, {"adapter": "claude-native", "mode": "edit"},
                             {"adapter": "codex-native", "mode": "edit", "operation": "compact"}):
                with pytest.raises(ValueError):
                    await runs.start(task["id"], {**req, **override, "requestPermissions": True})
            adapters[0]["permissionRequests"] = False
            with pytest.raises(ValueError):
                await runs.start(task["id"], {**req, "adapter": "codex-native", "mode": "edit", "requestPermissions": True})
            adapters[0]["permissionRequests"] = True
            assert not gateway.created and not store.runs()
            await runs.start(task["id"], {**req, "adapter": "codex-native", "mode": "edit", "requestPermissions": True})
            await until(lambda: bool(gateway.created))
            assert gateway.created[0][0].input["requestPermissions"] is True
        finally:
            await runs.close()
    asyncio.run(check())


@pytest.mark.parametrize("mode", ["disabled", "cached", "live"])
def test_codex_search_modes_are_capability_checked_and_preserved(mode):
    async def check():
        store, task, req, gateway, _ = fixture()
        adapters = [{"id": "codex-native", "conversation": True, "webSearch": True},
                    {"id": "claude-native", "conversation": True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        try:
            for override in ({"adapter": "claude-native"}, {"operation": "compact"}, {"webSearch": "unknown"}):
                with pytest.raises(ValueError):
                    await runs.start(task["id"], {**req, "adapter": "codex-native", "webSearch": mode, **override})
            adapters[0]["webSearch"] = False
            with pytest.raises(ValueError):
                await runs.start(task["id"], {**req, "adapter": "codex-native", "webSearch": mode})
            assert not gateway.created and not store.runs()
            adapters[0]["webSearch"] = True
            run = await runs.start(task["id"], {**req, "adapter": "codex-native", "webSearch": mode})
            await until(lambda: bool(gateway.created))
            assert run["request"]["webSearch"] == gateway.created[0][0].input["webSearch"] == mode
        finally:
            await runs.close()
            store.close()
    asyncio.run(check())


def test_web_tools_are_opt_in_and_only_for_declared_claude_normal_turns():
    async def check():
        store, task, req, gateway, _ = fixture()
        adapters = [{"id": "claude-native", "conversation": True, "webTools": True}, {"id": "codex-native", "conversation": True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        try:
            for override in ({"adapter": "codex-native"}, {"mode": "plan"}, {"operation": "compact"}):
                with pytest.raises(ValueError):
                    await runs.start(task["id"], {**req, "adapter": "claude-native", **override, "webTools": True})
            adapters[0]["webTools"] = False
            with pytest.raises(ValueError):
                await runs.start(task["id"], {**req, "adapter": "claude-native", "webTools": True})
            assert not gateway.created and not store.runs()
            adapters[0]["webTools"] = True
            await runs.start(task["id"], {**req, "adapter": "claude-native", "webTools": True})
            await until(lambda: bool(gateway.created))
            assert gateway.created[0][0].input["webTools"] is True
        finally:
            await runs.close()
    asyncio.run(check())


def test_approval_diff_api_checks_token_card_run_and_active_state():
    class EmptyCatalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    req["adapter"] = "opencode-native"
    run, _ = store.reserve_run(task["id"], req)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
    calls = []
    async def read_diff(gateway_id, approval_id, offset):
        calls.append((gateway_id, approval_id, offset))
        return {"text": "合成差异", "offset": offset, "nextOffset": None, "total": 4}
    gateway.approval_diff = read_diff
    async def search_diff(gateway_id, approval_id, query, start):
        calls.append((gateway_id, approval_id, query, start))
        return {"matchOffset": 17, "pageOffset": 10, "before": "前", "match": query, "after": "后"}
    gateway.search_approval_diff = search_diff
    route = f'/api/local-sessions/tasks/{task["id"]}/runs/{run["id"]}/approvals/a/diff'
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway,
                               run_targets=TARGETS, run_adapters=[{"id": "opencode-native"}])) as client:
        assert client.get(route).status_code == 401 and not calls
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        assert client.get(route.replace(task['id'], 'other')).status_code == 404
        assert client.get(route, params={'offset': -1}).status_code == 422
        response = client.get(route, params={'offset': 2})
        assert response.status_code == 200 and response.json()['text'] == '合成差异'
        assert calls == [('gateway-owned-123', 'a', 2)]
        search = route + '/search'
        assert client.post(search.replace(task['id'], 'other'), json={'query': '目标', 'start': 0}).status_code == 404
        result = client.post(search, json={'query': '目标', 'start': 0})
        assert result.status_code == 200 and result.json()['matchOffset'] == 17
        assert calls[-1] == ('gateway-owned-123', 'a', '目标', 0)
        async def late_diff(*_):
            store.update_run(run['id'], status='completed')
            return {'text': '过期差异'}
        gateway.approval_diff = late_diff
        response = client.get(route)
        assert response.status_code == 409 and '过期差异' not in response.text
        assert client.get(route).status_code == 409 and len(calls) == 2
        assert client.post(search, json={'query': '目标', 'start': 0}).status_code == 409
        store.update_run(run['id'], status='running')
        async def late_search(*_):
            store.update_run(run['id'], status='completed')
            return {'matchOffset': 3, 'pageOffset': 0, 'match': '过期搜索结果'}
        gateway.search_approval_diff = late_search
        response = client.post(search, json={'query': '目标', 'start': 0})
        assert response.status_code == 409 and '过期搜索结果' not in response.text
    store.close()


def test_pending_approval_moves_to_review_but_is_not_manual_completion():
    async def check():
        store, task, req, gateway, runs = fixture()
        pending = 1
        async def count(_):
            return pending
        gateway.pending_approvals = count
        await runs.start(task["id"], req)
        await until(lambda: (store.get(task["id"]).get("currentRun") or {}).get("pendingApprovals") == 1)
        row = store.get(task["id"])
        assert row["lane"] == "review" and row["running"]
        assert store.apply([{"id": row["id"], "revision": row["revision"]}], "done")["skipped"]
        pending = 0
        await until(lambda: store.get(task["id"])["lane"] == "running")
        gateway.status = "completed"
        await until(lambda: store.get(task["id"])["lane"] == "review")
        assert not store.get(task["id"])["running"]
        await runs.close()
    asyncio.run(check())


def test_uncertain_decisions_stay_in_review_without_becoming_pending_approvals():
    async def check():
        store, task, req, gateway, runs = fixture()
        counts = {"pendingApprovals": 0, "unconfirmedDecisions": 2}
        async def attention(_): return dict(counts)
        gateway.decision_attention = attention
        try:
            await runs.start(task["id"], req)
            await until(lambda: (store.get(task["id"]).get("currentRun") or {}).get("unconfirmedDecisions") == 2)
            row = store.get(task["id"])
            assert row["lane"] == "review" and row["running"]
            assert row["currentRun"]["pendingApprovals"] == 0
            assert store.apply([{"id": row["id"], "revision": row["revision"]}], "done")["skipped"]
            counts["unconfirmedDecisions"] = 0
            await until(lambda: store.get(task["id"])["lane"] == "running")
            counts["unconfirmedDecisions"] = 1
            await until(lambda: store.get(task["id"])["lane"] == "review")
            gateway.status = "completed"
            await until(lambda: store.run(req["requestId"])["status"] == "completed")
            assert store.run(req["requestId"])["unconfirmedDecisions"] == 0
            assert not store.get(task["id"])["running"]
        finally:
            await runs.close()
            store.close()
    asyncio.run(check())



def test_question_api_requires_own_card_and_explicit_answer():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    run, _ = store.reserve_run(task["id"], req)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
    calls = []
    async def answer(*args):
        calls.append(args)
        return {"status": "sent", "answers": args[2], "rejected": args[3]}
    gateway.respond_question = answer
    route = f'/api/local-sessions/tasks/{task["id"]}/runs/{run["id"]}/questions/owned-question'
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway,
                              run_targets=TARGETS, run_adapters=ADAPTERS)) as client:
        assert client.post(route, json={"confirm": True, "answers": [["A"]]}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(route, json={"answers": [["A"]]}).status_code == 403
        assert client.post(route.replace(task["id"], "other-card"), json={"confirm": True}).status_code == 404
        assert client.post(route, json={"confirm": True, "answers": ["wrong-shape"]}).status_code == 422
        assert not calls
        assert client.post(route, json={"confirm": True, "answers": [["A"]]}).json()["status"] == "sent"
        assert calls == [("gateway-owned-123", "owned-question", [["A"]], False)]
        assert client.post(route, json={"confirm": True, "reject": True}).json()["rejected"]
        store.update_run(run["id"], status="completed")
        assert client.post(route, json={"confirm": True, "answers": [["A"]]}).status_code == 409


def test_running_input_reserves_once_and_late_receipt_does_not_undo_manual_done():
    async def check():
        store, task, req, gateway, runs = fixture()
        req["adapter"] = "codex-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        calls, release = [], asyncio.Event()
        async def steer(*args, request_id=None):
            calls.append((*args, request_id))
            await release.wait()
            return {"status": "delivered", "turnId": "turn-one"}
        gateway.steer = steer
        message = {"requestId": "synthetic-input-123", "expectedTurnId": "turn-one", "text": "合成追加"}
        work = asyncio.create_task(runs.append_input(task["id"], run["id"], message))
        await until(lambda: bool(calls))
        assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "unconfirmed"
        assert "inputs" not in store.get(task["id"])["currentRun"]
        assert (await runs.append_input(task["id"], run["id"], message))["status"] == "unconfirmed"
        try:
            await runs.append_input(task["id"], run["id"], {**message, "text": "changed"})
            assert False
        except ValueError:
            pass
        store.update_run(run["id"], status="completed")
        row = store.get(task["id"])
        store.apply([{"id": row["id"], "revision": row["revision"]}], "done")
        release.set()
        result = await work
        assert result["status"] == "delivered" and store.get(task["id"])["lane"] == "done"
        assert await runs.append_input(task["id"], run["id"], message) == result
        assert calls == [("gateway-owned-123", "turn-one", "合成追加", "synthetic-input-123")]
        await runs.close()
    asyncio.run(check())


def test_unknown_running_input_is_durable_and_never_resent_on_restart(tmp_path):
    async def check():
        store, task, req, gateway, runs = fixture(tmp_path / "tasks.sqlite3")
        req["adapter"] = "codex-native"
        run, _ = store.reserve_run(task["id"], req)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        calls = []
        async def lost(*args, request_id=None):
            calls.append(args)
            raise ConnectionError("synthetic lost reply")
        gateway.steer = lost
        message = {"requestId": "synthetic-lost-input", "expectedTurnId": "turn-one", "text": "合成未知"}
        receipt = await runs.append_input(task["id"], run["id"], message)
        assert receipt["status"] == "unconfirmed"
        await runs.close()
        store.close()
        store = TaskStore(tmp_path / "tasks.sqlite3")
        resumed = BoardRuns(store, gateway, TARGETS, ADAPTERS)
        assert await resumed.append_input(task["id"], run["id"], message) == receipt
        try:
            await resumed.append_input(task["id"], run["id"], {**message, "requestId": "another-input-id"})
            assert False
        except ValueError as error:
            assert "待核验" in str(error)
        assert len(calls) == 1
        await resumed.close()
    asyncio.run(check())


def test_running_input_api_checks_card_confirmation_and_rejects_model_changes():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    store, task, req, gateway, _ = fixture()
    req["adapter"] = "codex-native"
    run, _ = store.reserve_run(task["id"], req)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
    gateway.status = "running"
    calls = []
    async def steer(*args, request_id=None):
        calls.append(args)
        raise ValueError("合成轮次过期")
    gateway.steer = steer
    route = f'/api/local-sessions/tasks/{task["id"]}/runs/{run["id"]}/inputs'
    message = {"requestId": "synthetic-api-input", "expectedTurnId": "turn-one", "text": "合成补充"}
    with TestClient(create_app(catalog=EmptyCatalog(), task_store=store, run_gateway=gateway,
                              run_targets=TARGETS, run_adapters=ADAPTERS)) as client:
        assert client.post(route, json={**message, "confirm": True}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(route, json=message).status_code == 403
        assert client.post(route.replace(task["id"], "wrong-card"), json={**message, "confirm": True}).status_code == 404
        assert client.post(route, json={**message, "confirm": True, "model": "never-change"}).status_code == 422
        assert client.post(route, json={**message, "confirm": True, "text": "  "}).status_code == 422
        assert not calls
        result = client.post(route, json={**message, "confirm": True}).json()
        assert result["status"] == "rejected" and result["error"] == "合成轮次过期"
        assert client.post(route, json={**message, "confirm": True}).json() == result
        assert len(calls) == 1
