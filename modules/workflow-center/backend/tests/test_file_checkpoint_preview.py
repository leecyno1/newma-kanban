import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from test_board_runs import fixture
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def setup(path, status="completed"):
    store, task, request, gateway, _ = fixture(path)
    request.update(adapter="claude-native", mode="edit")
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status=status, gatewayTaskId="gateway-owned")
    targets = {"sample": {"label": "合成工程", "moduleId": "synthetic", "workspace": str(path.parent), "editable": True}}
    adapters = [{"id": "claude-native", "fileCheckpointPreview": True}]
    calls = []
    async def preview(*args):
        calls.append(args)
        return {"files": ["app.py"], "insertions": 0, "deletions": 2}
    gateway.preview_file_checkpoint = preview
    return store, task, run, gateway, targets, adapters, calls


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
def test_read_only_preview_route_checks_auth_card_and_native_capability(tmp_path, status):
    store, task, run, gateway, targets, adapters, calls = setup(tmp_path / "board.db", status)
    catalog = SimpleNamespace(refresh=lambda: {"sessions": [], "providers": [], "processError": False})
    app = create_app(catalog=catalog, task_store=store, run_gateway=gateway, run_targets=targets, run_adapters=adapters)
    url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/file-checkpoint-preview"
    with TestClient(app) as client:
        assert client.get(url).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, headers={"Origin": "https://other.invalid"}).status_code == 403
        assert client.get(url.replace(task["id"], "other-card")).status_code == 404
        assert calls == []
        before = store.get(task["id"]), store.run(run["id"])
        assert client.get(url).json() == {"files": ["app.py"], "insertions": 0, "deletions": 2, "targetLabel": "合成工程"}
        assert calls == [("gateway-owned", task["id"], "synthetic")]
        assert (store.get(task["id"]), store.run(run["id"])) == before
        adapters[0].pop("fileCheckpointPreview")
        assert client.get(url).status_code == 409
        assert len(calls) == 1


@pytest.mark.parametrize("change", ["running", "queued", "unconfirmed", "archived", "read", "adapter", "capability", "later", "target"])
def test_invalid_preview_never_reaches_the_gateway(tmp_path, change):
    async def check():
        store, task, run, gateway, targets, adapters, calls = setup(tmp_path / "board.db", change if change in {"running", "queued", "unconfirmed"} else "completed")
        if change == "archived": store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive")
        elif change == "read": store.update_run(run["id"], request={**run["request"], "mode": "read"})
        elif change == "adapter": store.update_run(run["id"], request={**run["request"], "adapter": "codex-native"})
        elif change == "capability": adapters[0].pop("fileCheckpointPreview")
        elif change == "target": targets["sample"]["editable"] = False
        elif change == "later":
            store.reserve_run(task["id"], {**run["request"], "requestId": "synthetic-later-run", "revision": store.get(task["id"])["revision"]})
        runs = BoardRuns(store, gateway, targets, adapters)
        try:
            with pytest.raises(ValueError): await runs.preview_file_checkpoint(task["id"], run["id"])
            assert calls == []
        finally:
            await runs.close(); store.close()
    asyncio.run(check())


def test_late_preview_is_discarded_if_another_run_started(tmp_path):
    async def check():
        store, task, run, gateway, targets, adapters, _ = setup(tmp_path / "board.db")
        async def preview(*args):
            store.reserve_run(task["id"], {**run["request"], "requestId": "synthetic-later-run", "revision": store.get(task["id"])["revision"]})
            return {"files": ["app.py"]}
        gateway.preview_file_checkpoint = preview
        runs = BoardRuns(store, gateway, targets, adapters)
        try:
            with pytest.raises(ValueError, match="已变化"): await runs.preview_file_checkpoint(task["id"], run["id"])
        finally:
            await runs.close(); store.close()
    asyncio.run(check())
