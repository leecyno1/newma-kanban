import asyncio
from types import SimpleNamespace

from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.conversation_export import export_history_page
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def seed(store, task_id, index, status="completed"):
    task = store.get(task_id)
    run, _ = store.reserve_run(task_id, {"requestId": f"export-run-{index:03d}", "revision": task["revision"],
        "targetId": "sample", "adapter": "codex-native", "model": "synthetic", "text": f"需求{index}",
        "attachmentIds": ["attachment-123"]})
    return store.update_run(run["id"], gatewayTaskId="gateway-" + run["id"], status=status, answer=f"回复{index}")


class Gateway:
    def __init__(self):
        self.reads = []

    async def list_events(self, task_id):
        self.reads.append(task_id)
        return [SimpleNamespace(type="progress", data=data) for data in [
            {"kind": "text-delta", "itemId": "reply", "delta": "公开"},
            {"kind": "text-delta", "itemId": "reply", "delta": "回复"},
            {"kind": "tool", "itemId": "shell", "name": "shell", "output": "公开输出"},
            {"kind": "question", "questionId": "q", "questions": [{"question": "选哪个？"}]},
            {"kind": "question-resolved", "questionId": "q", "answers": [["第一个"]]},
            {"kind": "reasoning", "text": "PRIVATE_REASONING"},
            {"kind": "unknown", "token": "PRIVATE_TOKEN"},
        ]]

    async def create(self, *_args, **_kwargs):
        raise AssertionError("Export must not start a model")


def test_export_pages_every_saved_run_and_only_public_projection_without_mutation():
    store, gateway = TaskStore(), Gateway()
    task = store.create({"title": "合成任务"}, "export-task-123")
    expected = [seed(store, task["id"], i)["id"] for i in range(23)]
    before_revision = store.get(task["id"])["revision"]
    cursor, collected = None, []
    while True:
        page = asyncio.run(export_history_page(store, gateway, task["id"], before=cursor))
        assert page["taskId"] == task["id"] and page["totalRuns"] == 23 and len(page["runs"]) <= 8
        collected.extend(page["runs"])
        cursor = page["nextCursor"]
        if cursor is None:
            break
    assert [run["id"] for run in collected] == expected[::-1]
    text = str(collected)
    assert "公开回复" in text and "公开输出" in text and "第一个" in text
    assert "PRIVATE_REASONING" not in text and "PRIVATE_TOKEN" not in text
    assert "targetId" not in text and "requestId" not in text
    assert collected[0]["attachmentIds"] == ["attachment-123"]
    assert store.get(task["id"])["revision"] == before_revision and len(gateway.reads) == 23
    store.close()


def test_export_marks_unreadable_events_and_unfinished_runs_without_leaking_errors():
    store = TaskStore()
    task = store.create({"title": "合成任务"}, "export-task-456")
    seed(store, task["id"], 1, status="unconfirmed")
    class Broken(Gateway):
        async def list_events(self, _):
            raise OSError("PRIVATE_CONNECTION")
    page = asyncio.run(export_history_page(store, Broken(), task["id"]))
    assert len(page["runs"][0]["warnings"]) == 2
    assert "回复1" in str(page) and "PRIVATE_CONNECTION" not in str(page)
    store.close()


def test_export_keeps_followup_receipt_status_and_reports_child_window_loss():
    store = TaskStore()
    task = store.create({"title": "合成任务"}, "export-input-123")
    run = seed(store, task["id"], 1)
    # Saved cancelled input is historical text, not proof that the model received it.
    store.update_run(run["id"], inputs={"input-1": {"text": "未送达补充", "status": "cancelled"}})
    class Children(Gateway):
        async def list_events(self, _):
            return [SimpleNamespace(type="progress", data={"kind": "tool", "itemId": "child", "name": "子任务",
                "childMessageId": str(i), "childOutput": str(i)}) for i in range(201)]
    page = asyncio.run(export_history_page(store, Children(), task["id"]))
    exported = page["runs"][0]
    assert next(block for block in exported["blocks"] if block["anchor"] == "input:input-1")["label"] == "运行中追加（cancelled）"
    assert len(exported["warnings"]) == 1 and "窗口截断" in exported["warnings"][0]
    assert len([block for block in exported["blocks"] if block["anchor"].startswith("child:")]) == 200
    store.close()


def test_export_endpoint_requires_local_auth_and_scoped_cursor_but_not_active_disposition():
    store = TaskStore()
    task = store.create({"title": "合成任务"}, "export-task-789")
    seed(store, task["id"], 1)
    other = store.create({"title": "另一个任务"}, "other-task-123")
    foreign = seed(store, other["id"], 2)
    row = store.get(task["id"])
    store.apply([{"id": row["id"], "revision": row["revision"]}], "archive")
    class Catalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}
    with TestClient(create_app(catalog=Catalog(), task_store=store, run_gateway=Gateway())) as client:
        path = f"/api/local-sessions/tasks/{task['id']}/conversation-export"
        assert client.get(path).status_code == 401
        headers = {"X-Local-Session-Token": client.get("/api/local-session-connection").json()["token"]}
        response = client.get(path, headers=headers)
        assert response.status_code == 200 and response.json()["taskId"] == task["id"]
        assert response.headers["Cache-Control"] == "no-store"
        assert client.get(path, headers={**headers, "Origin": "https://other.test"}).status_code == 403
        assert client.get(path, params={"before": foreign["id"]}, headers=headers).status_code == 422
        assert client.get(path.replace(task["id"], "missing-task-123"), headers=headers).status_code == 404
        assert store.get(task["id"])["disposition"] == "archive"
    store.close()
