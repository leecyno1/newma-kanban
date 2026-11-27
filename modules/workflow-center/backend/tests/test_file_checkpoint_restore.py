import asyncio
from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from test_file_checkpoint_preview import setup
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
def test_restore_requires_confirmation_then_persists_and_replays_only_the_receipt(tmp_path, status):
    store, task, run, gateway, targets, adapters, _ = setup(tmp_path / "board.db", status)
    adapters[0]["fileCheckpointRestore"] = True
    calls = []
    async def restore(*args): calls.append(args); return {"files": ["app.py"]}
    gateway.restore_file_checkpoint = restore
    app = create_app(catalog=SimpleNamespace(refresh=lambda: {"sessions": [], "providers": [], "processError": False}),
        task_store=store, run_gateway=gateway, run_targets=targets, run_adapters=adapters)
    url = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/file-checkpoint-restore"
    request = {"requestId": "restore-request-1", "previewToken": str(uuid4()), "revision": store.get(task["id"])["revision"], "confirm": True}
    with TestClient(app) as client:
        assert client.post(url, json=request).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(url, json={**request, "confirm": False}).status_code == 403
        assert client.post(url, json=request, headers={"Origin": "https://other.invalid"}).status_code == 403
        assert client.post(url.replace(task["id"], "other-card"), json=request).status_code == 404
        assert client.post(url, json={**request, "threadId": "browser-thread"}).status_code == 422
        assert calls == [] and client.get(url).json() is None
        assert client.post(url, json=request).status_code == 202
        for _ in range(30):
            result = client.get(url).json()
            if result["status"] != "submitting": break
        assert result["status"] == "restored" and result["files"] == ["app.py"]
        assert client.post(url, json=request).json() == result
        assert calls == [("gateway-owned", task["id"], "synthetic", request["previewToken"])]
        assert client.post(url, json={**request, "previewToken": str(uuid4())}).status_code == 409
        assert client.post(url, json={**request, "requestId": "different-request", "revision": store.get(task["id"])["revision"]}).status_code == 409
        assert len(calls) == 1
        assert store.run(run["id"])["status"] == status
        assert store.get(task["id"])["disposition"] == "active"


@pytest.mark.parametrize("change", ["revision", "capability", "busy-project", "later"])
def test_restore_preconditions_never_reserve_or_reach_native_files(tmp_path, change):
    async def check():
        store, task, run, gateway, targets, adapters, _ = setup(tmp_path / "board.db")
        adapters[0]["fileCheckpointRestore"] = True
        calls = []
        async def restore(*args): calls.append(args); return {"files": ["app.py"]}
        gateway.restore_file_checkpoint = restore
        request = {"requestId": "restore-request-1", "previewToken": str(uuid4()), "revision": store.get(task["id"])["revision"]}
        if change == "revision": request["revision"] -= 1
        elif change == "capability": adapters[0].pop("fileCheckpointRestore")
        elif change == "later": store.reserve_run(task["id"], {**run["request"], "requestId": "newer-run", "revision": request["revision"]})
        else:
            other = store.create({"title": "same project"}, "other-card")
            store.reserve_run(other["id"], {**run["request"], "requestId": "other-running", "revision": other["revision"]})
        runs = BoardRuns(store, gateway, targets, adapters)
        try:
            with pytest.raises(ValueError): await runs.restore_file_checkpoint(task["id"], run["id"], request)
            assert calls == [] and not store.run(run["id"]).get("fileRestore")
        finally:
            await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("outcome", ["lost", "cancelled", "rejected"])
def test_unresolved_restore_blocks_same_project_and_survives_service_recreation(tmp_path, outcome):
    async def check():
        store, task, run, gateway, targets, adapters, _ = setup(tmp_path / "board.db")
        adapters[0]["fileCheckpointRestore"] = True
        started, release = asyncio.Event(), asyncio.Event()
        calls = []
        async def restore(*args):
            calls.append(args); started.set(); await release.wait()
            if outcome == "rejected": raise ValueError("文件已变化，未恢复文件")
            raise ConnectionError("synthetic lost result")
        gateway.restore_file_checkpoint = restore
        runs = BoardRuns(store, gateway, targets, adapters)
        request = {"requestId": "restore-request-1", "previewToken": str(uuid4()), "revision": store.get(task["id"])["revision"]}
        receipt = await runs.restore_file_checkpoint(task["id"], run["id"], request)
        assert receipt["status"] == "submitting"
        await started.wait()
        assert store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive")["skipped"]
        other = store.create({"title": "same project"}, "other-card")
        with pytest.raises(ValueError, match="文件回退"):
            await runs.start(other["id"], {**run["request"], "requestId": "other-new-run", "revision": other["revision"]})
        if outcome == "cancelled": await runs.close()
        else:
            release.set(); await asyncio.gather(*list(runs.jobs.values()))
            await runs.close()
        current = store.run(run["id"])["fileRestore"]
        assert current["status"] == ("rejected" if outcome == "rejected" else "unconfirmed")
        restarted = BoardRuns(store, gateway, targets, adapters)
        try:
            assert await restarted.restore_file_checkpoint(task["id"], run["id"], request) == current
            assert len(calls) == 1
            if outcome != "rejected":
                with pytest.raises(ValueError, match="文件回退"):
                    await restarted.preview_file_checkpoint(task["id"], run["id"])
                with pytest.raises(ValueError):
                    store.reserve_run(task["id"], {**run["request"], "requestId": "later-run", "revision": store.get(task["id"])["revision"]})
        finally:
            await restarted.close(); store.close()
    asyncio.run(check())
