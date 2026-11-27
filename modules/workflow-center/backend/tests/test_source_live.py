from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_source_live_uses_configured_task_and_requires_token_and_confirmation(tmp_path):
    class Live:
        calls = []
        async def view(self, session, workspace):
            self.calls.append((session, str(workspace)))
            return {"status": "idle", "messages": [], "permissions": [], "pendingQuestions": 0}
        async def models(self, session, workspace):
            self.calls.append((session, str(workspace)))
            return {"supported": True, "models": [{"id": "synthetic/a", "label": "Model A"}], "note": ""}
        async def send(self, session, workspace, **kwargs):
            self.calls.append((session, str(workspace)))
            return {"status": "delivered"}
        async def respond_permission(self, session, workspace, **kwargs):
            self.calls.append((session, str(workspace)))
            return {"status": "delivered"}
        async def respond_question(self, session, workspace, **kwargs):
            self.calls.append((session, str(workspace), kwargs))
            return {"status": "delivered"}
        async def acknowledge_unknown(self, session, workspace, **kwargs):
            self.calls.append((session, str(workspace), kwargs))
            return {"status": "acknowledged"}
        async def changes(self, session, workspace):
            self.calls.append((session, str(workspace)))
            yield "ready"
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    card = catalog.card("opencode", "ses_original", "original", str(tmp_path), 0)
    catalog.refresh = lambda: {"sessions": [card], "processError": False, "providers": []}
    store = TaskStore(tmp_path / "tasks.sqlite")
    store.sync([card])
    task = store.list()[0]
    live = Live()
    client = TestClient(create_app(catalog=catalog, task_store=store, source_live=live,
                                    run_targets={"project": {"workspace": str(tmp_path)}}))
    connection = client.get("/api/local-session-connection").json()
    assert connection["sourceLiveEnabled"] is True
    url = f"/api/local-sessions/tasks/{task['id']}/source-live"
    assert client.get(url).status_code == 401
    client.headers["X-Local-Session-Token"] = connection["token"]
    assert client.get(url).json()["status"] == "idle"
    assert client.get(url + "/models").json()["models"][0]["id"] == "synthetic/a"
    body = {"revision": task["revision"], "requestId": "request-123", "text": "test", "confirm": False}
    assert client.post(url + "/messages", json=body).status_code == 403
    assert client.post(url + "/messages", json={**body, "confirm": True, "sessionId": "ses_other"}).status_code == 422
    assert client.post(url + "/messages", json={**body, "confirm": True}).json()["status"] == "delivered"
    permission = {"revision": task["revision"], "requestId": "request-456", "decision": "reject", "confirm": True}
    assert client.post(url + "/permissions/per_1", json=permission).status_code == 422
    assert client.post(url + "/permissions/per_1", json={**permission, "reviewToken": "a" * 64}).json()["status"] == "delivered"
    assert live.calls == [("ses_original", str(tmp_path))] * 4
    question = {"revision": task["revision"], "requestId": "question-123", "reviewToken": "a" * 64,
                "answers": [["A"]], "reject": False, "confirm": True}
    assert client.post(url + "/questions/que_1", json={**question, "confirm": False}).status_code == 403
    assert client.post(url + "/questions/que_1", json={**question, "sessionId": "ses_other"}).status_code == 422
    assert client.post(url + "/questions/que_1", json=question).json()["status"] == "delivered"
    assert live.calls[-1] == ("ses_original", str(tmp_path), {"question_id": "que_1", "answers": [["A"]],
        "reject": False, "request_id": "question-123", "review_token": "a" * 64, "confirm": True})
    assert client.post(url + "/unknown/question/que_1/acknowledge", json={"revision": task["revision"], "confirm": False}).status_code == 403
    assert client.post(url + "/unknown/question/que_1/acknowledge", json={"revision": task["revision"], "confirm": True}).json()["status"] == "acknowledged"
    assert live.calls[-1] == ("ses_original", str(tmp_path), {"operation": "question", "target_id": "que_1", "confirm": True})
    response = client.get(url + "/events")
    assert response.status_code == 200 and "event: change" in response.text and task["id"] in response.text
    assert "ses_original" not in response.text
    store.close()


def test_source_history_uses_task_scope_and_rechecks_after_read(tmp_path):
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    card = catalog.card("opencode", "ses_original", "original", str(tmp_path), 0)
    catalog.refresh = lambda: {"sessions": [card], "processError": False, "providers": []}
    store = TaskStore(tmp_path / "tasks.sqlite")
    store.sync([card])
    task = store.list()[0]
    class Live:
        async def history(self, session, workspace, token):
            assert session == "ses_original" and str(workspace) == str(tmp_path) and token == "cursor_1"
            card["nativeId"] = "ses_changed"
            return {"messages": [{"text": "old session"}], "nextCursor": None}
    client = TestClient(create_app(catalog=catalog, task_store=store, source_live=Live(),
                                   run_targets={"project": {"workspace": str(tmp_path)}}))
    url = f"/api/local-sessions/tasks/{task['id']}/source-live/history"
    assert client.get(url, params={"cursor": "cursor_1"}).status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    response = client.get(url, params={"cursor": "cursor_1"})
    assert response.status_code == 409 and "old session" not in response.text
    store.close()


def test_tool_detail_checks_task_scope_and_connection(tmp_path):
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    card = catalog.card("opencode", "ses_original", "original", str(tmp_path), 0)
    catalog.refresh = lambda: {"sessions": [card], "processError": False, "providers": []}
    store = TaskStore(tmp_path / "tasks.sqlite")
    store.sync([card])
    task = store.list()[0]
    class Live:
        async def tool_detail(self, session, workspace, message_id, part_id, output_window, output_cursor):
            assert (session, str(workspace), message_id, part_id, output_window, output_cursor) == ("ses_original", str(tmp_path), "msg_1", "prt_1", "tail", None)
            return {"name": "bash", "status": "completed", "output": "synthetic"}
    client = TestClient(create_app(catalog=catalog, task_store=store, source_live=Live(),
                                   run_targets={"project": {"workspace": str(tmp_path)}}))
    url = f"/api/local-sessions/tasks/{task['id']}/source-live/tool-detail"
    params = {"messageId": "msg_1", "partId": "prt_1"}
    assert client.get(url, params=params).status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    response = client.get(url, params=params)
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    assert response.json()["output"] == "synthetic"
    store.close()
