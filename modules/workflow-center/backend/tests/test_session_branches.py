import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


class Catalog:
    def __init__(self, workspace):
        self.row = dict(id="codex:synthetic-original", nativeId="synthetic-original", title="合成原会话", tool="codex",
            cwd=str(workspace), projectName="合成工程", model="synthetic-model", status="unknown", ownerDetected=True)

    def refresh(self):
        return {"sessions": [self.row], "processError": False, "providers": []}


def fixture(tmp_path, tool="codex"):
    catalog = Catalog(tmp_path)
    catalog.row.update(tool=tool, id=tool + ":synthetic-original")
    if tool == "opencode":
        catalog.row.update(storeScope="a" * 64, id="opencode:store-" + "a" * 64 + ":synthetic-original")
    store = TaskStore(tmp_path / "tasks.sqlite3")
    store.sync([catalog.row])
    source = store.list()[0]
    targets = {"allowed": {"workspace": str(tmp_path), "label": "合成工程", "moduleId": "synthetic-module"},
               "other": {"workspace": str(tmp_path / "other"), "label": "其他", "moduleId": "other"}}
    adapters = [{"id": tool + "-native", "branching": True, "conversation": True}]
    gateway = SimpleNamespace()
    client = TestClient(create_app(catalog=catalog, task_store=store, run_gateway=gateway, run_targets=targets, run_adapters=adapters))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    return client, catalog, store, source, targets, adapters


@pytest.mark.parametrize("tool", ["codex", "claude", "opencode"])
def test_branch_preserves_source_is_durable_and_does_not_start_gateway(tmp_path, tool):
    client, catalog, store, source, targets, adapters = fixture(tmp_path, tool)
    url = f"/api/local-sessions/tasks/{source['id']}"
    options = client.get(url + "/branch-options").json()
    assert options["supported"] and options["targetId"] == "allowed"  # IDE ownership is not taken over.
    assert client.post(url + "/branches", json={"revision": source["revision"]}).status_code == 403
    assert client.post(url + "/branches", json={"revision": 9, "confirm": True}).status_code == 409
    body = {"revision": source["revision"], "confirm": True}
    one = client.post(url + "/branches", json=body)
    assert one.status_code == 201
    branch = one.json()
    assert branch["source"] == "manual" and branch["lane"] == "todo" and branch["sessionId"] is None
    assert branch["branchSource"]["threadId"] == catalog.row["nativeId"]
    assert store.get(source["id"])["revision"] == source["revision"] and not store.runs()
    assert client.post(url + "/branches", json=body).json()["id"] == branch["id"]
    assert client.get(url + "/branch-options").json()["existingTaskId"] == branch["id"]
    assert store.branch_source(branch["id"], tmp_path, targets, tool, opencode_scope=catalog.row.get("storeScope")) == catalog.row["nativeId"]
    if tool == "opencode":
        with pytest.raises(ValueError, match="数据库"):
            store.branch_source(branch["id"], tmp_path, targets, tool, opencode_scope="b" * 64)
    with pytest.raises(ValueError):
        store.branch_source(branch["id"], tmp_path, targets, "claude" if tool == "codex" else "codex")
    store.close()
    reopened = TaskStore(tmp_path / "tasks.sqlite3")
    assert reopened.branch_task(source["id"], tool)["id"] == branch["id"]
    assert len(reopened.list(view="all")) == 2 and not reopened.runs()
    reopened.close()


@pytest.mark.parametrize("tool", ["codex", "claude", "opencode"])
def test_branch_scope_and_input_are_server_owned(tmp_path, tool):
    client, catalog, store, source, targets, adapters = fixture(tmp_path, tool)
    url = f"/api/local-sessions/tasks/{source['id']}"
    body = {"revision": source["revision"], "confirm": True}
    assert client.post(url + "/branches", json={**body, "threadId": "forged"}).status_code == 422
    catalog.row["cwd"] = str(tmp_path / "not-allowed")
    assert not client.get(url + "/branch-options").json()["supported"]
    assert client.post(url + "/branches", json=body).status_code == 409
    catalog.row["cwd"] = str(tmp_path)
    catalog.row["status"] = "running"
    assert not client.get(url + "/branch-options").json()["supported"]
    catalog.row["status"] = "unknown"
    branch = client.post(url + "/branches", json=body).json()
    for update in ({"targetId": "other"}, {"adapter": "codex-cli"}, {"adapter": ("codex" if tool == "claude" else "claude") + "-native"}):
        try:
            store.reserve_run(branch["id"], dict(requestId="wrong-scope-123", revision=1,
                targetId="allowed", adapter=tool + "-native", model="", **{}) | update)
            assert False
        except ValueError as error:
            assert "原工程" in str(error)
    try:
        store.branch_source(branch["id"], tmp_path / "other", targets, tool)
        assert False
    except ValueError:
        pass
    store.close()


@pytest.mark.parametrize("tool", ["codex", "claude", "opencode"])
def test_explicit_branch_start_uses_existing_gateway_scope_without_copying_history(tmp_path, tool):
    async def check():
        client, catalog, store, source, targets, adapters = fixture(tmp_path, tool)
        branch = store.branch(source, catalog.row, "allowed", source["revision"])
        captured = []

        class Gateway:
            async def create(self, request, **kwargs):
                captured.append(request)
                return SimpleNamespace(id="branch-gateway")

            async def get(self, task_id):
                return SimpleNamespace(id=task_id, status="completed", result={"answer": "synthetic"}, error="")

        runs = BoardRuns(store, Gateway(), targets, adapters, poll_seconds=0.001)
        request = dict(requestId="branch-request-123", revision=branch["revision"], targetId="allowed",
            adapter=tool + "-native", model="next-model", text="继续原生上下文")
        await runs.start(branch["id"], request)
        for _ in range(100):
            if store.run(request["requestId"])["status"] == "completed":
                break
            await asyncio.sleep(0.001)
        assert len(captured) == 1
        assert captured[0].input == {"conversationId": branch["id"]}
        assert captured[0].prompt == request["text"] and captured[0].model == "next-model"
        assert store.get(source["id"])["revision"] == source["revision"]
        await runs.close()
        store.close()
    asyncio.run(check())
