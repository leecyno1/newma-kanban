import asyncio

import pytest
from fastapi.testclient import TestClient

from test_board_runs import fixture, TARGETS
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


ADAPTERS = [{"id": "codex-native", "backgroundTerminals": True}]


def setup_run(path):
    store, task, request, gateway, _ = fixture(path)
    request["adapter"] = "codex-native"
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
    return store, task, run, gateway, BoardRuns(store, gateway, TARGETS, ADAPTERS)


def test_background_routes_require_token_same_card_capability_and_stop_confirmation(tmp_path):
    store, task, run, gateway, _ = setup_run(tmp_path / "tasks.sqlite")
    calls = []
    async def read(*args):
        calls.append(("read", args)); return {"data": [], "nextCursor": None}
    async def stop(*args):
        calls.append(("stop", args)); return {"terminated": True}
    gateway.background_terminals, gateway.stop_background_terminal = read, stop
    class Catalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=ADAPTERS)
    url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/background-terminals"
    body = {"itemId": "item", "processId": "native-process", "cursor": "second-page", "confirm": True}
    with TestClient(app) as client:
        # Startup recovery deliberately marks old executions unknown; this is a synthetic live run.
        store.update_run(run["id"], status="running")
        assert client.get(url).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, headers={"Origin": "https://other.invalid"}).status_code == 403
        assert client.get(url.replace(task["id"], "another-card")).status_code == 404
        assert client.post(url + "/terminate", json={**body, "confirm": False}).status_code == 403
        assert calls == []
        assert client.get(url + "?cursor=second-page").json() == {"data": [], "nextCursor": None}
        assert client.post(url + "/terminate", json=body).json() == {"terminated": True}
        assert calls == [("read", ("gateway-owned-123", task["id"], "board-task-sample", "second-page")),
                         ("stop", ("gateway-owned-123", task["id"], "board-task-sample", "item", "native-process", "second-page"))]
        store.update_run(run["id"], status="completed")
        assert client.get(url).status_code == 409
        assert client.post(url + "/terminate", json=body).status_code == 409
        assert len(calls) == 2


def test_background_output_route_requires_owned_run_and_explicit_output_capability(tmp_path):
    store, task, run, gateway, _ = setup_run(tmp_path / "tasks.sqlite")
    calls = []
    async def output(*args):
        calls.append(args); return {"text": "合成输出", "truncated": False}
    gateway.background_terminal_output = output
    class Catalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    adapters = [dict(ADAPTERS[0])]
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=adapters)
    url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/background-terminals/output"
    query = {"itemId": "item", "processId": "process", "cursor": "page-two"}
    with TestClient(app) as client:
        store.update_run(run["id"], status="running")
        assert client.get(url, params=query).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, params=query).status_code == 409
        adapters[0]["backgroundTerminalOutput"] = True
        assert client.get(url.replace(task["id"], "other-card"), params=query).status_code == 404
        assert client.get(url, params={"itemId": "item"}).status_code == 422
        assert calls == []
        assert client.get(url, params=query).json() == {"text": "合成输出", "truncated": False}
        assert calls == [("gateway-owned-123", task["id"], "board-task-sample", "item", "process", "page-two")]
        store.update_run(run["id"], status="unconfirmed")
        assert client.get(url, params=query).status_code == 409
        assert len(calls) == 1


def test_background_read_rejects_late_run_and_undeclared_capability(tmp_path):
    async def check():
        store, task, run, gateway, runs = setup_run(tmp_path / "tasks.sqlite")
        calls = []
        async def read(*args):
            calls.append(args); store.update_run(run["id"], status="completed")
            return {"data": [], "nextCursor": None}
        gateway.background_terminals = read
        runs.adapters = [{"id": "codex-native"}]
        with pytest.raises(ValueError):
            await runs.background_terminals(task["id"], run["id"])
        assert calls == []
        runs.adapters = ADAPTERS
        with pytest.raises(ValueError, match="已结束"):
            await runs.background_terminals(task["id"], run["id"])
        assert len(calls) == 1
        await runs.close(); store.close()
    asyncio.run(check())


def test_completed_background_management_requires_explicit_continuation_capability(tmp_path):
    async def check():
        store, task, run, gateway, runs = setup_run(tmp_path / "tasks.sqlite")
        store.update_run(run["id"], status="completed")
        async def read(*args): return {"data": [], "nextCursor": None}
        gateway.background_terminals = read
        with pytest.raises(ValueError):
            await runs.background_terminals(task["id"], run["id"])
        runs.adapters = [{**ADAPTERS[0], "backgroundTerminalsAfterTurn": True}]
        assert await runs.background_terminals(task["id"], run["id"]) == {"data": [], "nextCursor": None}
        cancelled, _, cancelled_run, _, cancelled_runs = setup_run(tmp_path / "cancelled.sqlite")
        cancelled.update_run(cancelled_run["id"], status="cancelled")
        cancelled_runs.adapters = runs.adapters
        with pytest.raises(ValueError):
            await cancelled_runs.background_terminals(task["id"], cancelled_run["id"])
        await cancelled_runs.close(); cancelled.close()
        await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("action", ["archive", "trash"])
def test_batch_organizing_is_atomic_while_a_card_owns_background_commands(tmp_path, action):
    store, task, run, gateway, _ = setup_run(tmp_path / "tasks.sqlite")
    store.update_run(run["id"], status="completed")
    other = store.create({"title": "合成第二卡"}, "other-card")
    owned = {task["id"]}
    gateway.background_tasks = lambda: owned
    class Catalog:
        def refresh(self): return {"sessions": [], "providers": [], "processError": False}
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=gateway, run_targets=TARGETS, run_adapters=ADAPTERS)
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        before = [store.get(t["id"]) for t in [other, task]]
        payload = {"action": action, "targets": [{"id": t["id"], "revision": t["revision"]} for t in before]}
        response = client.post("/api/local-sessions/tasks/batch", json=payload)
        assert response.status_code == 409 and "后台命令" in response.json()["detail"]
        assert [store.get(t["id"]) for t in before] == before
        owned.clear()
        assert client.post("/api/local-sessions/tasks/batch", json=payload).status_code == 200
        assert all(store.get(t["id"])["disposition"] == action for t in before)
