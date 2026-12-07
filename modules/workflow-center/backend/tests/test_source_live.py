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


def test_scoped_live_checks_database_for_reads_writes_and_receipts(tmp_path):
    import sqlite3

    root = tmp_path / "custom/opencode"
    root.mkdir(parents=True)
    with sqlite3.connect(root / "opencode.db") as db:
        db.execute("CREATE TABLE session(id,title,directory,time_updated,time_archived,parent_id)")
        db.execute("INSERT INTO session VALUES('ses_same','Blue',?,1,NULL,NULL)", (str(tmp_path),))
    catalog = Catalog(tmp_path, process_reader=lambda: [], opencode_root=root)
    card, = catalog.refresh()["sessions"]
    store = TaskStore()
    store.sync([card])
    task = store.session_task(card["id"])

    class Live:
        store_scope = "0" * 64
        calls = 0

        async def send(self, session, workspace, **kwargs):
            self.calls += 1
            return {"sessionId": session, "status": "delivered", "messageId": "msg_test"}

    live = Live()
    with TestClient(create_app(catalog=catalog, task_store=store, source_live=live,
                               run_targets={"project": {"workspace": str(tmp_path)}})) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        url = f"/api/local-sessions/tasks/{task['id']}/source-live"
        payload = {"revision": task["revision"], "requestId": "test-scope-1", "text": "synthetic", "confirm": True}
        assert client.get(url).status_code == 409
        assert client.get(url + "/events").status_code == 409
        assert client.post(url + "/messages", json=payload).status_code == 409
        assert live.calls == 0
        live.store_scope = card["storeScope"]
        assert client.post(url + "/messages", json=payload).json() == {
            "sessionId": "ses_same", "status": "delivered", "messageId": "msg_test", "storeScope": live.store_scope}
        assert live.calls == 1
    store.close()


def test_completion_reads_only_the_matching_live_source_and_skips_blocked_cards(tmp_path):
    scope = "a" * 64
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    live_card = catalog.card("opencode", "ses_same", "Live", str(tmp_path), 0, db=tmp_path / "a.db", store_scope=scope)
    other_card = catalog.card("opencode", "ses_same", "Other database", str(tmp_path), 0,
                              db=tmp_path / "b.db", store_scope="b" * 64)
    history = catalog.card("opencode", "ses_history", "History", str(tmp_path / "elsewhere"), 0)
    catalog.refresh = lambda: {"sessions": [live_card, other_card, history], "processError": False, "providers": []}

    class Live:
        store_scope = scope
        result = {"status": "idle", "permissionsAvailable": True, "permissions": [], "pendingQuestions": 0,
                  "pendingDelivery": False, "unconfirmedApprovals": [], "unconfirmedQuestions": []}
        calls = []
        after_read = None

        async def view(self, session, workspace):
            self.calls.append((session, workspace))
            if self.after_read:
                self.after_read()
            if isinstance(self.result, Exception):
                raise self.result
            return self.result

    live = Live()
    with TestClient(create_app(catalog=catalog, source_live=live,
                               run_targets={"project": {"workspace": str(tmp_path)}})) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        tasks = {row["sessionId"]: row for row in client.get("/api/local-sessions/board").json()["tasks"]}

        def complete(*cards):
            response = client.post("/api/local-sessions/tasks/batch", json={"action": "done", "targets": [
                {"id": tasks[card["id"]]["id"], "revision": tasks[card["id"]]["revision"]} for card in cards
            ]})
            assert response.status_code == 200
            return response.json()

        settled = live.result
        live.result = {**settled, "permissions": [{"id": "per_a"}]}
        mixed = complete(live_card, other_card, history)
        assert [row["sessionId"] for row in mixed["changed"]] == [history["id"]]
        assert [row["reason"] for row in mixed["skipped"]] == [
            "OpenCode 原会话仍在等待审批或回答", "原 OpenCode 服务与当前卡片的数据目录不匹配"]
        assert live.calls == [("ses_same", tmp_path.resolve())]
        for state, reason in [
            ({"pendingDelivery": True}, "OpenCode 投递或审批回执待核验"),
            ({"unconfirmedQuestions": ["que_1"]}, "OpenCode 投递或审批回执待核验"),
            ({"status": "busy"}, "OpenCode 原会话仍在执行"),
            ({"permissionsAvailable": False}, "OpenCode 原会话状态暂不可核验"),
        ]:
            live.result = {**settled, **state}
            assert complete(live_card)["skipped"][0]["reason"] == reason
        live.result = settled
        live.after_read = lambda: live_card.update(cwd=str(tmp_path / "elsewhere"))
        assert "来源已变化" in complete(live_card)["skipped"][0]["reason"]
        live_card["cwd"] = str(tmp_path)
        live.after_read = None
        from httpx import ConnectError
        live.result = ConnectError("synthetic connection failure")
        assert "暂不可核验" in complete(live_card)["skipped"][0]["reason"]
        live.result = settled
        catalog.refresh = lambda: {"sessions": [history], "processError": False, "providers": []}
        assert "暂不可核验" in complete(live_card)["skipped"][0]["reason"]
        catalog.refresh = lambda: {"sessions": [live_card, other_card, history], "processError": False, "providers": []}
        accepted = complete(live_card)["changed"][0]
        assert accepted["lane"] == "done" and accepted["disposition"] == "active"
