import asyncio
from types import SimpleNamespace
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from test_board_runs import fixture
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def setup(path, status="completed"):
    store, task, request, gateway, _ = fixture(path)
    request.update(adapter="opencode-native", mode="edit")
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status=status, gatewayTaskId="gateway-owned", nativeThreadId="owned-thread")
    rows = [SimpleNamespace(type="progress", data=data) for data in [
        {"kind": "thread", "threadId": "owned-thread"}, {"kind": "turn", "turnId": "owned-message"}]]
    async def events(_): return rows
    gateway.list_events = events
    calls, native = [], {"action": "undo"}
    async def revert(*args, **kwargs):
        calls.append((args, kwargs))
        if kwargs.get("token"):
            if native.get("error"): raise native["error"]
            result = {"action": native["action"], "files": ["app.py"]}
            native["action"] = "redo" if native["action"] == "undo" else "undo"
            return result
        return {"action": native["action"], "files": ["app.py"], "previewToken": str(uuid4())}
    gateway.native_revert = revert
    targets = {"sample": {"label": "合成工程", "workspace": str(path.parent), "moduleId": "synthetic", "editable": True}}
    adapters = [{"id": "opencode-native", "nativeRevert": True}]
    return store, task, run, gateway, targets, adapters, calls, native


@pytest.mark.parametrize("status", ["completed", "failed", "cancelled"])
def test_http_preview_confirm_undo_redo_and_replay_old_receipt(tmp_path, status):
    store, task, run, gateway, targets, adapters, calls, _ = setup(tmp_path / "board.db", status)
    app = create_app(catalog=SimpleNamespace(refresh=lambda: {"sessions": [], "providers": [], "processError": False}),
        task_store=store, run_gateway=gateway, run_targets=targets, run_adapters=adapters)
    base = f"/api/local-sessions/tasks/{task['id']}/runs/{run['id']}/native-revert"
    with TestClient(app) as client:
        assert client.get(base + "-preview").status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(base).json() is None and not calls
        before = store.get(task["id"])
        preview = client.get(base + "-preview").json()
        assert store.get(task["id"]) == before and preview["action"] == "undo"
        first = {"requestId": "undo-request", "previewToken": preview["previewToken"], "action": "undo",
                 "revision": before["revision"], "confirm": True}
        assert client.post(base, json={**first, "confirm": False}).status_code == 403
        assert client.post(base, json=first, headers={"Origin": "https://other.invalid"}).status_code == 403
        assert client.post(base, json={**first, "threadId": "browser-thread"}).status_code == 422
        assert len(calls) == 1
        assert client.post(base, json=first).status_code == 202
        for _ in range(30):
            receipt = client.get(base).json()
            if receipt["status"] != "submitting": break
        assert receipt["status"] == "applied" and receipt["action"] == "undo"
        assert store.run(run["id"])["nativeRevertState"] == "undone"
        second_preview = client.get(base + "-preview").json()
        assert second_preview["action"] == "redo"
        second = {**first, "requestId": "redo-request", "action": "redo",
                  "previewToken": second_preview["previewToken"], "revision": store.get(task["id"])["revision"]}
        assert client.post(base, json=second).status_code == 202
        for _ in range(30):
            restored = client.get(base).json()
            if restored["status"] != "submitting": break
        assert restored["status"] == "applied" and restored["action"] == "redo"
        count = len(calls)
        assert client.post(base, json=first).json() == receipt
        assert client.get(base + "?request_id=undo-request").json() == receipt
        assert client.get(base).json() == restored and len(calls) == count
        assert store.run(run["id"])["nativeRevertState"] == "restored"
        assert store.run(run["id"])["status"] == status and store.get(task["id"])["disposition"] == "active"


@pytest.mark.parametrize("change", ["later", "capability", "revision", "ambiguous-input", "other-project-run"])
def test_invalid_revert_does_not_reserve_or_mutate(tmp_path, change):
    async def check():
        store, task, run, gateway, targets, adapters, calls, _ = setup(tmp_path / "board.db")
        request = {"requestId": "undo-request", "previewToken": str(uuid4()), "action": "undo",
                   "revision": store.get(task["id"])["revision"]}
        if change == "later":
            store.reserve_run(task["id"], {**run["request"], "requestId": "later-request", "revision": request["revision"]})
        elif change == "capability": adapters[0].pop("nativeRevert")
        elif change == "revision": request["revision"] -= 1
        elif change == "ambiguous-input": store.update_run(run["id"], inputs={"lost": {"status": "unconfirmed"}})
        else:
            other = store.create({"title": "same project"}, "other-card")
            store.reserve_run(other["id"], {**run["request"], "requestId": "other-request", "revision": other["revision"]})
        board = BoardRuns(store, gateway, targets, adapters)
        try:
            with pytest.raises(ValueError): await board.native_reverts.apply(task["id"], run["id"], request)
            assert not calls and not store.run(run["id"]).get("nativeRevert")
        finally:
            await board.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("outcome", ["lost", "rejected", "cancelled"])
def test_uncertain_native_result_persists_blocks_edits_and_never_replays(tmp_path, outcome):
    async def check():
        store, task, run, gateway, targets, adapters, calls, native = setup(tmp_path / "board.db")
        entered, release = asyncio.Event(), asyncio.Event()
        original = gateway.native_revert
        async def slow(*args, **kwargs):
            entered.set(); await release.wait()
            native["error"] = ValueError("预览后文件变化，尚未执行") if outcome == "rejected" else ConnectionError("lost")
            return await original(*args, **kwargs)
        gateway.native_revert = slow
        board = BoardRuns(store, gateway, targets, adapters)
        request = {"requestId": "undo-request", "previewToken": str(uuid4()), "action": "undo",
                   "revision": store.get(task["id"])["revision"]}
        await board.native_reverts.apply(task["id"], run["id"], request)
        await entered.wait()
        assert store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive")["skipped"]
        other = store.create({"title": "same project"}, "other-card")
        with pytest.raises(ValueError):
            await board.start(other["id"], {**run["request"], "requestId": "other-request", "revision": other["revision"]})
        if outcome == "cancelled": await board.close()
        else:
            release.set(); await asyncio.gather(*list(board.jobs.values()))
            await board.close()
        receipt = store.run(run["id"])["nativeRevert"]
        assert receipt["status"] == ("rejected" if outcome == "rejected" else "unconfirmed")
        restarted = BoardRuns(store, gateway, targets, adapters)
        try:
            assert await restarted.native_reverts.apply(task["id"], run["id"], request) == receipt
            assert len(calls) == (0 if outcome == "cancelled" else 1)
            if outcome != "rejected":
                with pytest.raises(ValueError): await restarted.native_reverts.preview(task["id"], run["id"])
        finally:
            await restarted.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("status", ["submitting", "unconfirmed"])
def test_pending_native_revert_blocks_other_cards_file_writes_but_keeps_reads(tmp_path, status):
    from test_project_editor import setup as editor_setup
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    root, _ = editor_setup(tmp_path)
    store = TaskStore()
    owner = store.create({"title": "native owner"}, "owner")
    other = store.create({"title": "same project"}, "other")
    request = {"requestId": "native-run", "revision": owner["revision"], "targetId": "edit", "adapter": "opencode-native", "mode": "edit"}
    run, _ = store.reserve_run(owner["id"], request)
    store.update_run(run["id"], status="completed", nativeRevert={"status": status})
    app = create_app(task_store=store, run_gateway=SimpleNamespace(), attachment_root=tmp_path / "attachments",
        run_targets={"edit": {"workspace": root, "editable": True, "label": "Synthetic", "moduleId": "synthetic"}})
    url = f"/api/local-sessions/tasks/{other['id']}/project-document"
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        document = client.get(url, params={"targetId": "edit", "path": "entry.ts"}).json()
        before = (root / "entry.ts").read_bytes()
        body = {"targetId": "edit", "path": "entry.ts", "modified": document["modified"], "confirm": True}
        assert client.put(url, json={**body, "text": "NO"}).status_code == 409
        assert client.post(url, json={"targetId": "edit", "path": "new.ts", "confirm": True}).status_code == 409
        assert client.post(url + "/rename", json={**body, "destination": "renamed.ts"}).status_code == 409
        assert not (root / "new.ts").exists() and not (root / "renamed.ts").exists()
        assert (root / "entry.ts").read_bytes() == before


@pytest.mark.parametrize("mode", ["read", "plan", "edit"])
def test_codex_history_only_confirm_persists_receipt_without_file_undo_or_card_completion(tmp_path, mode):
    async def check():
        store, task, run, gateway, targets, _, calls, _ = setup(tmp_path / "board.db")
        request = {**run["request"], "adapter": "codex-native", "mode": mode}
        store.update_run(run["id"], request=request)
        targets["sample"]["editable"] = mode == "edit"
        original = gateway.native_revert
        async def history(*args, **kwargs):
            return {**await original(*args, **kwargs), "effect": "history", "files": []}
        gateway.native_revert = history
        board = BoardRuns(store, gateway, targets, [{"id": "codex-native", "nativeRevert": True}])
        try:
            preview = await board.native_reverts.preview(task["id"], run["id"])
            assert preview["effect"] == "history" and preview["files"] == []
            body = {"requestId": "codex-undo", "action": "undo", "previewToken": preview["previewToken"],
                    "revision": store.get(task["id"])["revision"]}
            with pytest.raises(ValueError):
                await board.native_reverts.apply(task["id"], run["id"], {**body, "action": "redo"})
            await board.native_reverts.apply(task["id"], run["id"], body)
            await asyncio.gather(*list(board.jobs.values()))
            receipt = store.run(run["id"])["nativeRevert"]
            assert receipt["effect"] == "history" and receipt["status"] == "applied" and receipt["files"] == []
            assert store.run(run["id"])["status"] == "completed" and store.run(run["id"])["nativeRevertState"] == "undone"
            assert store.get(task["id"])["disposition"] == "active"
            assert await board.native_reverts.apply(task["id"], run["id"], body) == receipt
            assert len(calls) == 2
            with pytest.raises(ValueError): await board.native_reverts.preview(task["id"], run["id"])
        finally:
            await board.close(); store.close()
    asyncio.run(check())


