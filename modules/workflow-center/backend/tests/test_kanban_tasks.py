import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def session(status="idle", **kwargs):
    return dict(id="codex:sample", title="真实来源", tool="codex", status=status, projectName="项目", **kwargs)


def target(task):
    return dict(id=task["id"], revision=task["revision"])


def test_priority_is_board_metadata_and_survives_source_sync_and_reopen(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    live = session("running", toolSessionId="synthetic")
    store = TaskStore(path)
    store.sync([live])
    existing = store.list([live])[0]
    assert "priority" not in existing
    client = TestClient(create_app(task_store=store))
    url = f"/api/local-sessions/tasks/{existing['id']}/priority"
    assessment = {"important": True, "urgent": None, "complexity": "complex"}
    assert client.patch(url, json={"revision": existing["revision"], "priority": assessment}).status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    revision = existing["revision"]
    saved = client.patch(url, json={"revision": revision, "priority": assessment})
    assert saved.status_code == 200
    assert saved.json() == {"id": existing["id"], "revision": revision + 1, "priority": assessment}
    assert client.patch(url, json={"revision": revision + 1, "priority": assessment}).json() == saved.json()
    assert client.patch(url, json={"revision": revision, "priority": None}).status_code == 409
    assert client.patch(url, json={"revision": revision + 1, "priority": {**assessment, "urgent": "yes"}}).status_code == 422
    assert store.list([live])[0] == {**existing, "revision": revision + 1, "priorityRevision": 1, "priority": assessment}
    store.close()

    store = TaskStore(path)
    store.sync([session()])
    row = store.list()[0]
    assert row["priority"] == assessment
    assert row["lane"] == "review"
    assert store.set_priority(row["id"], row["revision"], None)["priority"] is None
    assert store.list()[0].get("priority") is None
    store.close()


def test_priority_revision_allows_progress_and_rejects_stale_assessments(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    live = session("running", toolSessionId="synthetic", lastTurnId="turn-1")
    store = TaskStore(path)
    store.sync([live])
    initial = store.list([live])[0]
    client = TestClient(create_app(task_store=store))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    url = f"/api/local-sessions/tasks/{initial['id']}/priority"
    priority = {"important": True, "urgent": True, "complexity": None}
    request = {"revision": initial["revision"], "priorityRevision": 0, "priority": priority}

    store.sync([session(lastTurnId="turn-1")])
    assert store.list()[0]["lane"] == "review"
    saved = client.patch(url, json=request)
    assert saved.status_code == 200
    assert saved.json()["priorityRevision"] == 1
    assert store.list()[0]["lane"] == "review"
    assert client.patch(url, json=request).status_code == 409
    current = {**request, "revision": saved.json()["revision"], "priorityRevision": 1}
    assert client.patch(url, json=current).json() == saved.json()
    cleared = client.patch(url, json={**current, "priority": None})
    assert cleared.status_code == 200
    assert cleared.json()["priorityRevision"] == 2
    store.close()

    store = TaskStore(path)
    assert store.list()[0]["priorityRevision"] == 2
    assert store.list()[0]["priority"] is None
    store.close()


def test_priority_review_fields_persist_and_same_values_can_confirm_a_new_turn(tmp_path):
    store = TaskStore(tmp_path / "tasks.sqlite3")
    store.sync([session("running", lastTurnId="turn-1")])
    first = store.list()[0]
    client = TestClient(create_app(task_store=store))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    url = f"/api/local-sessions/tasks/{first['id']}/priority"
    priority = {"important": False, "urgent": True, "complexity": None,
                "reason": "  等待本轮验收  ", "reviewOn": "2026-12-04"}
    request = {"revision": first["revision"], "priorityRevision": 0, "priority": priority}
    assert client.patch(url, json={**request, "priority": {**priority, "reviewOn": "2026-02-30"}}).status_code == 422
    saved = client.patch(url, json=request)
    assert saved.status_code == 200
    row = store.list()[0]
    assert row["priority"] == {**priority, "reason": "等待本轮验收"}
    assert row["priorityReviewedWork"] == "turn:turn-1"
    store.sync([session("idle", lastTurnId="turn-1", lastTurnStatus="completed")])
    assert store.list()[0]["priorityReviewedWork"] == "turn:turn-1"
    store.sync([session("running", lastTurnId="turn-2")])
    current = store.list()[0]
    assert current["priorityReviewedWork"] == "turn:turn-1"
    assert current["priority"] == row["priority"]
    renewed = client.patch(url, json={**request, "revision": current["revision"], "priorityRevision": 1}).json()
    assert renewed["priorityReviewedWork"] == "turn:turn-2"
    assert renewed["priorityRevision"] == 2
    assert store.list()[0]["lane"] == "running"
    store.close()


def test_priority_rejects_a_changed_turn_until_the_user_accepts_it(tmp_path):
    store = TaskStore(tmp_path / "tasks.sqlite3")
    store.sync([session("running", lastTurnId="turn-a")])
    first = store.list()[0]
    client = TestClient(create_app(task_store=store))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    url = f"/api/local-sessions/tasks/{first['id']}/priority"
    request = {"revision": first["revision"], "priorityRevision": 0, "expectedWork": "turn:turn-a",
               "priority": {"important": True, "urgent": False, "complexity": None, "reason": "依据"}}

    store.sync([session("running", lastTurnId="turn-b")])
    assert client.patch(url, json=request).status_code == 409
    assert client.patch(url, json={**request, "expectedWork": None}).status_code == 409
    assert "priority" not in store.list()[0]
    store.sync([session(lastTurnId="turn-b")])
    saved = client.patch(url, json={**request, "expectedWork": "turn:turn-b"})
    assert saved.status_code == 200
    assert saved.json()["priorityReviewedWork"] == "turn:turn-b"
    store.close()


def test_draft_scope_survives_reopen_and_does_not_mix_databases(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    store = TaskStore(path)
    first = TestClient(create_app(task_store=store)).get("/api/local-session-connection").json()
    assert first["draftScope"] and first["draftScope"] != first["token"]
    store.close()
    store = TaskStore(path)
    second = TestClient(create_app(task_store=store)).get("/api/local-session-connection").json()
    other = TaskStore(tmp_path / "other.sqlite3")
    assert first["draftScope"] == second["draftScope"] != other.draft_scope
    assert first["token"] != second["token"]
    store.close()
    other.close()


def test_persists_archive_and_does_not_resurrect_on_new_source_activity(tmp_path):
    path = tmp_path / "tasks.sqlite3"
    store = TaskStore(path)
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "archive")
    store.close()
    store = TaskStore(path)
    store.sync([session(model="changed")])
    assert store.list() == []
    assert len(store.list(view="archive")) == 1
    store.close()


def test_user_completion_survives_messages_and_running_to_idle_is_review():
    store = TaskStore()
    store.sync([session("running")])
    assert store.list()[0]["lane"] == "running"
    store.sync([session()])
    row = store.list()[0]
    assert row["lane"] == "review"
    store.apply([target(row)], "done")
    store.sync([session(model="new")])
    assert store.list()[0]["lane"] == "done"
    store.sync([session("running")])
    assert store.list()[0]["lane"] == "running"
    store.sync([session()])
    assert store.list()[0]["lane"] == "review"


def test_bulk_skips_running_and_stale_targets():
    store = TaskStore()
    live = session("running")
    store.sync([live])
    a = store.list()[0]
    b = store.create({"title": "新待办"}, "manual-123")
    result = store.apply([target(a), target(b)], "trash", [live])
    assert len(result["changed"]) == len(result["skipped"]) == 1
    assert len(store.list(view="trash")) == 1
    assert store.apply([target(b)], "restore")["skipped"][0]["reason"].startswith("任务已变化")


def test_fast_execution_moves_done_task_to_review_without_observing_running():
    store = TaskStore()
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "done")
    result = session(lastReply={"id": "fast-run", "status": "completed"})
    store.sync([result])
    row = store.list()[0]
    assert row["lane"] == "review"
    row = store.apply([target(row)], "done")["changed"][0]
    store.sync([result])
    assert store.list()[0]["lane"] == "done"  # Same receipt must not undo confirmation.
    store.sync([session(lastReply={"id": "older-unconfirmed", "status": "unconfirmed"})])
    store.sync([result])
    assert store.list()[0]["revision"] == row["revision"]
    store.apply([target(row)], "archive")
    store.sync([session(lastReply={"id": "another-run", "status": "unconfirmed"})])
    assert store.list(view="archive")[0]["lane"] == "done"
    store.sync([session(lastReply={"id": "another-run", "status": "completed"})])
    assert store.list(view="archive")[0]["lane"] == "review"
    assert not store.list()


def test_completion_api_skips_pending_source_work_and_preserves_manual_review():
    class Catalog:
        rows = [
            session("attention", lastTurnId="waiting-turn", lastTurnStatus="inProgress", waitingFor=["approval"]),
            {**session("unknown", lastTurnStatus="inProgress"), "id": "codex:unknown"},
            {**session("unknown"), "id": "codex:history"},
            {**session("attention", lastReply={"id": "unconfirmed", "status": "unconfirmed"}), "id": "codex:delivery"},
        ]

        def refresh(self):
            return {"sessions": self.rows, "processError": False, "providers": []}

    catalog = Catalog()
    client = TestClient(create_app(catalog=catalog))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]

    def rows():
        return {row["sessionId"]: row for row in client.get("/api/local-sessions/board").json()["tasks"]}

    def move(action, *tasks):
        response = client.post("/api/local-sessions/tasks/batch", json={"targets": list(map(target, tasks)), "action": action})
        assert response.status_code == 200
        return response.json()

    cards = rows()
    result = move("done", *cards.values())
    assert [row["sessionId"] for row in result["changed"]] == ["codex:history"]
    assert {item["id"]: item["reason"] for item in result["skipped"]} == {
        cards["codex:sample"]["id"]: "原会话仍在等待审批或回答",
        cards["codex:unknown"]["id"]: "原会话执行状态待核验",
        cards["codex:delivery"]["id"]: "投递结果待核验",
    }

    catalog.rows[0] = session(lastTurnId="waiting-turn", lastTurnStatus="completed")
    returned = move("incomplete", rows()["codex:sample"])["changed"][0]
    assert rows()["codex:sample"]["revision"] == returned["revision"]
    assert rows()["codex:sample"]["lane"] == "incomplete"
    done = move("done", returned)["changed"][0]
    assert done["disposition"] == "active"

    # A new turn that reaches approval before the board sees running reopens the card.
    catalog.rows[0] = session("attention", lastTurnId="new-turn", lastTurnStatus="inProgress", waitingFor=["input"])
    assert move("done", done)["skipped"][0]["reason"] == "任务已变化，请刷新后重试"
    assert rows()["codex:sample"]["lane"] == "review"

    catalog.rows[0] = session(lastTurnId="new-turn", lastTurnStatus="completed")
    done = move("done", rows()["codex:sample"])["changed"][0]
    catalog.rows[0] = session("unknown", lastTurnId="uncertain-turn", lastTurnStatus="inProgress")
    assert rows()["codex:sample"]["revision"] == done["revision"]
    assert rows()["codex:sample"]["lane"] == "done"
    catalog.rows[0] = session(lastTurnId="uncertain-turn", lastTurnStatus="completed")
    assert rows()["codex:sample"]["lane"] == "review"


def test_delivered_prompt_requires_its_own_finished_turn_and_keeps_that_evidence():
    with_reply = session(lastTurnId="previous", lastTurnStatus="completed",
                         lastReply={"status": "delivered", "id": "delivery", "turnId": "current"})
    store = TaskStore()
    store.sync([with_reply])
    row = store.list()[0]
    assert store.apply([target(row)], "done", [with_reply])["skipped"]
    finished = {**with_reply, "lastTurnId": "current"}
    store.sync([finished])
    accepted = store.apply([target(store.list()[0])], "done", [finished])["changed"][0]
    assert accepted["settledReplyId"] == "delivery"
    # Receipt visibility can temporarily drop while reading the native source.
    store.sync([session(lastTurnId="current", lastTurnStatus="completed")])
    store.sync([finished])
    assert store.list()[0]["revision"] == accepted["revision"]
    later = {**with_reply, "lastTurnId": "later"}
    store.sync([later])
    assert store.list()[0]["lane"] == "review"
    assert store.apply([target(store.list()[0])], "done", [later])["changed"]


def test_restore_from_trash_restores_archive_and_search_respects_view():
    store = TaskStore()
    row = store.create({"title": "显卡比价"}, "manual-123")
    row = store.apply([target(row)], "archive")["changed"][0]
    row = store.apply([target(row)], "trash")["changed"][0]
    assert not store.list(query="显卡")
    row = store.apply([target(row)], "restore")["changed"][0]
    assert row["disposition"] == "archive"
    assert len(store.list(view="archive", query="显卡")) == 1


def test_manual_create_is_idempotent_and_not_running():
    store = TaskStore()
    first = store.create({"title": "新待办"}, "manual-123")
    assert store.create({"title": "新待办"}, "manual-123") == first
    assert first["lane"] == "todo"
    assert first["sessionId"] is None


def test_api_requires_connection_and_rejects_fake_running():
    class EmptyCatalog:
        def refresh(self):
            return {"sessions": [], "processError": False, "providers": []}
    client = TestClient(create_app(catalog=EmptyCatalog()))
    assert client.get("/api/local-sessions/board").status_code == 401
    assert client.get("/api/local-sessions/board/events").status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    body = {"id": "test-task-123", "title": "新任务", "tool": "qwen"}
    row = client.post("/api/local-sessions/tasks", json=body).json()
    assert row["lane"] == "todo"
    assert client.post("/api/local-sessions/tasks", json={**body, "title": "不同任务"}).status_code == 409
    assert client.post("/api/local-sessions/tasks/batch", json={"targets": [target(row)], "action": "running"}).status_code == 422
    assert client.post("/api/local-sessions/tasks", json={**body, "id": "other-task", "title": "  "}).status_code == 422
    assert len(client.get("/api/local-sessions/board").json()["tasks"]) == 1
    updated = client.patch("/api/local-sessions/tasks/" + row["id"], json={**body, "revision": row["revision"], "description": "补充验收标准"})
    assert updated.status_code == 200
    assert updated.json()["description"] == "补充验收标准"
    assert client.patch("/api/local-sessions/tasks/" + row["id"], json={**body, "revision": row["revision"]}).status_code == 409


def test_single_task_read_requires_connection_and_does_not_scan_for_manual_tasks():
    class NoScanCatalog:
        def refresh(self):
            raise AssertionError("manual task detail must not scan local sessions")
    store = TaskStore()
    row = store.create({"title": "单卡需求"}, "manual-task-123")
    client = TestClient(create_app(catalog=NoScanCatalog(), task_store=store))
    route = "/api/local-sessions/tasks/" + row["id"]
    assert client.get(route).status_code == 401
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    result = client.get(route)
    assert result.status_code == 200
    assert result.json()["id"] == row["id"]
    assert result.json()["session"] is None
    assert result.json()["running"] is False
    assert client.get("/api/local-sessions/tasks/not-found").status_code == 404


def test_single_task_read_refreshes_only_its_source_and_preserves_archive():
    class CurrentCatalog:
        def refresh(self):
            return {"sessions": [session("running"), {**session(), "id": "qoder:unrelated", "tool": "qoder"}], "processError": False, "providers": []}
        def refresh_session(self, key):
            assert key == "codex:sample"
            return session("running")
    store = TaskStore()
    store.sync([session()])
    row = store.list()[0]
    store.apply([target(row)], "archive")
    client = TestClient(create_app(catalog=CurrentCatalog(), task_store=store))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    result = client.get("/api/local-sessions/tasks/" + row["id"]).json()
    assert result["sessionId"] == "codex:sample"
    assert result["session"]["id"] == "codex:sample"
    assert result["session"]["replySupported"] is False
    assert result["running"] is True
    assert result["disposition"] == "archive"
    assert len(store.list(view="all")) == 1


def test_unknown_history_has_no_automatic_review_without_evidence():
    store = TaskStore()
    unknown = session("unknown")
    store.sync([unknown])
    row = store.list()[0]
    assert row["lane"] == "incomplete"
    # Automatic review from older imports is repaired on the next scan.
    with store.db:
        store._save({**row, "lane": "review"})
    store.sync([unknown])
    repaired = store.list()[0]
    assert repaired["lane"] == "incomplete"
    store.apply([target(repaired)], "review", [unknown])
    store.sync([unknown])
    assert store.list()[0]["lane"] == "review"
    store.close()


def test_unverified_turn_then_result_with_same_id_enters_review():
    store = TaskStore()
    store.sync([session("unknown", lastTurnId="one", lastTurnStatus="inProgress")])
    assert store.list()[0]["lane"] == "incomplete"
    store.sync([session("idle", lastTurnId="one", lastTurnStatus="completed")])
    assert store.list()[0]["lane"] == "review"
    store.close()


def test_first_work_after_manual_prestart_assessment_survives_reload(tmp_path):
    path = tmp_path / "board.sqlite3"
    store = TaskStore(path)
    task = store.create({"title": "首次开工"}, "manual")
    priority = {"important": True, "urgent": False, "complexity": None}
    saved = store.set_priority(task["id"], task["revision"], priority, priority_revision=0, expected_work=None)
    assert saved["priorityReviewedWork"] == "before-first-run"
    assert store.set_priority(task["id"], saved["revision"], priority, priority_revision=1, expected_work=None) == saved
    store.close()
    store = TaskStore(path)
    def reserve(identifier, **extra):
        store.reserve_run(task["id"], {"revision": store.get(task["id"])["revision"], "adapter": "codex-native",
                                       "requestId": identifier, **extra})

    reserve("rejected")
    store.update_run("rejected", status="failed")
    assert "firstStartedRunId" not in store.list()[0]
    reserve("maintenance", operation="compact")
    store.update_run("maintenance", gatewayTaskId="gateway-maintenance", status="completed")
    assert "firstStartedRunId" not in store.list()[0]
    reserve("first")
    assert "firstStartedRunId" not in store.list()[0]
    store.update_run("first", gatewayTaskId="gateway-first", status="queued")
    assert "firstStartedRunId" not in store.list()[0]
    store.update_run("first", status="running")
    started = store.list()[0]
    assert started["firstStartedRunId"] == "first"
    assert started["currentRun"]["id"] == "first" and started["priorityReviewedWork"] == "before-first-run"
    reviewed = store.set_priority(task["id"], started["revision"], priority, priority_revision=1, expected_work="run:first")
    assert reviewed["priorityReviewedWork"] == "run:first" and reviewed["priorityRevision"] == 2
    store.close()


def test_board_query_matches_across_fields_and_accepts_existing_project_name():
    store = TaskStore()
    rows = [dict(id="qoder:fof", title="FOF 控制台", tool="qoder", projectName="Studio", cwd="/repo/Studio/")]
    store.sync(rows)
    for project in ("/repo/Studio", "/repo/Studio/", "Studio"):
        assert len(store.list(rows, query="  QODER  fof ", project=project)) == 1
    assert not store.list(rows, query="Qoder 不存在")
    assert not store.list(rows, project="/repo/studio")
    store.close()


@pytest.mark.parametrize("receipt_visible_at_start", [True, False])
def test_qoder_previous_receipt_cannot_finish_the_silent_current_turn(receipt_visible_at_start):
    store = TaskStore()
    base = dict(id="qoder:fof", title="FOF", tool="qoder", lastReply={"id": "old", "status": "completed"})
    def scan(status, **fields):
        source = {**base, "status": status, **fields}
        store.sync([source])
        return store.list([source])[0], source

    old_receipt = base.pop("lastReply")
    if receipt_visible_at_start:
        base["lastReply"] = old_receipt
    old, _ = scan("idle", lastTurnId="previous", lastTurnStatus="completed")
    live, _ = scan("running")
    base["lastReply"] = old_receipt
    stale, source = scan("unknown", lastActivityAt="2026-12-05T12:00:00Z")
    assert old["id"] == live["id"] == stale["id"]
    assert stale["lane"] == "running" and not stale["running"]
    assert store.apply([target(stale)], "done", [source])["skipped"]
    # Even after manually moving the card, completion needs current evidence.
    store.apply([target(stale)], "review", [source])
    assert store.apply([target(store.list()[0])], "done", [source])["skipped"]
    returned, source = scan("idle", lastTurnId="current", lastTurnStatus="completed")
    assert returned["lane"] == "review"
    done = store.apply([target(returned)], "done", [source])["changed"][0]
    assert scan("idle", lastTurnId="current", lastTurnStatus="completed")[0]["revision"] == done["revision"]
    store.close()


def test_claude_observed_return_survives_loss_of_native_state_and_reload(tmp_path):
    path = tmp_path / "board.sqlite3"
    store = TaskStore(path)
    base = dict(id="claude:job", title="验收", tool="claude")
    store.sync([{**base, "status": "running"}])
    store.sync([{**base, "status": "idle"}])
    returned = store.list()[0]
    assert returned["lane"] == "review"
    store.close()
    store = TaskStore(path)
    store.sync([{**base, "status": "unknown"}])
    assert store.list()[0]["revision"] == returned["revision"]
    assert store.list()[0]["lane"] == "review"
    store.close()


def test_queued_priority_edit_preserves_first_execution_review():
    store = TaskStore()
    task = store.create({"title": "排队调整"}, "manual")
    priority = {"important": True, "urgent": False, "complexity": None}
    saved = store.set_priority("manual", task["revision"], priority, priority_revision=0)
    store.reserve_run("manual", {"revision": saved["revision"], "adapter": "codex-native", "requestId": "job"})
    store.update_run("job", status="queued", gatewayTaskId="gateway")
    edited = store.set_priority("manual", store.get("manual")["revision"], {**priority, "urgent": True},
                                priority_revision=1, expected_work="before-first-run:job")
    assert edited["priorityReviewedWork"] == "before-first-run"
    store.update_run("job", status="running")
    started = store.list()[0]
    assert started["firstStartedRunId"] == "job"
    with pytest.raises(ValueError, match="轮次已变化"):
        store.set_priority("manual", edited["revision"], started["priority"], priority_revision=edited["priorityRevision"],
                           expected_work="before-first-run:job")
    reviewed = store.set_priority("manual", started["revision"], started["priority"], priority_revision=edited["priorityRevision"],
                                  expected_work="run:job")
    assert reviewed["priorityReviewedWork"] == "run:job"
    store.close()
