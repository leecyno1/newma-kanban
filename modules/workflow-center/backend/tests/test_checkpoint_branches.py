import asyncio
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture
def board(tmp_path):
    store = TaskStore(tmp_path / "tasks.sqlite3")
    source = store.create({"title": "历史分支测试", "description": "原始需求"}, "checkpoint-source")
    request = dict(requestId="checkpoint-run-123", revision=source["revision"], targetId="project",
                   adapter="codex-native", model="test-model", text="第二轮需求")
    store.reserve_run(source["id"], request)
    run = store.update_run(request["requestId"], status="completed", gatewayTaskId="gateway-original", nativeThreadId="native-original")
    source = store.get(source["id"])
    events = [SimpleNamespace(data={"kind": "thread", "threadId": "native-original"}),
              SimpleNamespace(data={"kind": "turn", "turnId": "turn-two"})]

    async def list_events(task_id):
        assert task_id == "gateway-original"
        return events

    # No create/fork method: creating a card must not invoke a model or native CLI.
    gateway = SimpleNamespace(list_events=list_events)
    catalog = SimpleNamespace(refresh=lambda: {"sessions": [], "providers": [], "processError": False})
    targets = {"project": {"workspace": str(tmp_path), "label": "测试工程", "moduleId": "test"}}
    adapters = [{"id": "codex-native", "conversation": True, "checkpointBranching": True}]
    with TestClient(create_app(catalog=catalog, task_store=store, run_gateway=gateway,
                               run_targets=targets, run_adapters=adapters)) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        yield SimpleNamespace(client=client, store=store, source=source, run=run, events=events,
                              targets=targets, adapters=adapters, gateway=gateway, workspace=tmp_path,
                              url=f"/api/local-sessions/tasks/{source['id']}/runs/{run['id']}")
    store.close()


@pytest.mark.parametrize("position,key", [("before", "beforeTurnId"), ("after", "lastTurnId")])
def test_checkpoint_card_is_exact_durable_and_does_not_start_execution(board, position, key):
    b = board
    options = b.client.get(b.url + "/branch-options", params={"position": position}).json()
    assert options["supported"] and options["revision"] == b.source["revision"]
    body = {"position": position, "revision": options["revision"], "confirm": True}
    result = b.client.post(b.url + "/branches", json=body)
    assert result.status_code == 201
    branch = result.json()
    assert branch["lane"] == "todo" and branch["sessionId"] is None and branch["source"] == "manual"
    assert branch["description"] == ("第二轮需求" if position == "before" else "")
    assert b.store.branch_source(branch["id"], b.workspace, b.targets) == {"threadId": "native-original", key: "turn-two"}
    assert b.client.post(b.url + "/branches", json=body).json()["id"] == branch["id"]
    assert b.client.get(b.url + "/branch-options", params={"position": position}).json()["existingTaskId"] == branch["id"]
    assert b.store.get(b.source["id"]) == b.source and b.store.run(b.run["id"]) == b.run
    assert len(b.store.runs()) == 1
    reopened = TaskStore(b.workspace / "tasks.sqlite3")
    assert reopened.branch_source(branch["id"], b.workspace, b.targets) == {"threadId": "native-original", key: "turn-two"}
    reopened.close()


def test_checkpoint_requires_token_confirmation_and_fresh_source(board):
    b = board
    body = {"position": "before", "revision": b.source["revision"], "confirm": True}
    assert b.client.post(b.url + "/branches", headers={"X-Local-Session-Token": "wrong"}, json=body).status_code == 401
    assert b.client.get(b.url + "/branch-options", headers={"X-Local-Session-Token": "wrong"}).status_code == 401
    assert b.client.post(b.url + "/branches", json={**body, "confirm": False}).status_code == 403
    assert b.client.post(b.url + "/branches", json={**body, "revision": 1}).status_code == 409
    for forged in ({"threadId": "foreign"}, {"turnId": "foreign"}, {"targetId": "other"}):
        assert b.client.post(b.url + "/branches", json={**body, **forged}).status_code == 422
    assert b.client.get(b.url + "/branch-options", params={"position": "latest"}).status_code == 422
    assert len(b.store.list()) == 1


@pytest.mark.parametrize("problem", ["missing-turn", "different-thread", "multiple-turns", "missing-run", "foreign-task", "disabled", "maintenance", "other-agent", "running", "unconfirmed"])
def test_checkpoint_rejects_ambiguous_or_unavailable_source(board, problem):
    b = board
    if problem == "missing-turn":
        b.events.pop()
    elif problem == "different-thread":
        b.events[0].data["threadId"] = "foreign"
    elif problem == "multiple-turns":
        b.events.append(SimpleNamespace(data={"kind": "turn", "turnId": "turn-three"}))
    elif problem == "missing-run":
        b.url = b.url.replace(b.run["id"], "missing-run")
    elif problem == "foreign-task":
        other = b.store.create({"title": "另一个任务"}, "other-task")
        b.url = b.url.replace(b.source["id"], other["id"])
    elif problem == "disabled":
        b.adapters[0]["checkpointBranching"] = False
    elif problem in {"maintenance", "other-agent"}:
        request = dict(b.run["request"])
        request.update({"operation": "review"} if problem == "maintenance" else {"adapter": "claude-native"})
        b.store.update_run(b.run["id"], request=request)
    else:
        request = {**b.run["request"], "requestId": "newer-active-run", "revision": b.source["revision"]}
        b.store.reserve_run(b.source["id"], request)
        b.store.update_run(request["requestId"], status=problem)
    assert not b.client.get(b.url + "/branch-options").json()["supported"]
    body = {"position": "before", "revision": b.source["revision"], "confirm": True}
    assert b.client.post(b.url + "/branches", json=body).status_code == 409
    assert not any(t.get("branchSource") for t in b.store.list(view="all"))


def test_checkpoint_read_failure_does_not_create_or_fallback(board):
    b = board
    async def unavailable(task_id):
        raise OSError("unavailable")
    b.gateway.list_events = unavailable
    assert b.client.get(b.url + "/branch-options").status_code == 503
    assert b.client.post(b.url + "/branches", json={"position": "after", "revision": b.source["revision"], "confirm": True}).status_code == 503
    assert len(b.store.list()) == 1


def test_checkpoint_before_preserves_initial_title_description_prompt(board):
    b = board
    b.store.update_run(b.run["id"], request={**b.run["request"], "text": ""})
    result = b.client.post(b.url + "/branches", json={"position": "before", "revision": b.store.get(b.source["id"])["revision"], "confirm": True})
    assert result.status_code == 201
    assert result.json()["description"] == b.run["title"] + "\n\n" + b.run["description"]


@pytest.mark.parametrize("position,field,marker", [("before", "beforeMessageId", "user-uuid"), ("after", "lastMessageId", "assistant-uuid")])
def test_claude_checkpoint_uses_committed_native_message_markers(board, position, field, marker):
    b = board
    b.adapters[0]["id"] = "claude-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "claude-native"})
    b.events[1].data = {"kind": "checkpoint", "requestMessageId": "user-uuid", "lastMessageId": "assistant-uuid"}
    options = b.client.get(b.url + "/branch-options", params={"position": position}).json()
    assert options["supported"]
    response = b.client.post(b.url + "/branches", json={"position": position, "revision": options["revision"], "confirm": True})
    assert response.status_code == 201
    branch = response.json()
    assert branch["tool"] == "claude" and branch["branchSource"]["tool"] == "claude"
    assert b.store.branch_source(branch["id"], b.workspace, b.targets, "claude") == {"threadId": "native-original", field: marker}
    with pytest.raises(ValueError):
        b.store.branch_source(branch["id"], b.workspace, b.targets, "codex")


def test_old_claude_runs_without_native_markers_do_not_guess_a_history_position(board):
    b = board
    b.adapters[0]["id"] = "claude-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "claude-native"})
    for position in ("before", "after"):
        assert not b.client.get(b.url + "/branch-options", params={"position": position}).json()["supported"]
    assert len(b.store.list()) == 1


@pytest.mark.parametrize("position,field", [("before", "beforeMessageId"), ("after", "afterMessageId")])
def test_opencode_checkpoint_card_keeps_server_owned_source_and_message(board, position, field):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    original = b.store.get(b.source["id"])
    options = b.client.get(b.url + "/branch-options", params={"position": position}).json()
    assert options["supported"]
    result = b.client.post(b.url + "/branches", json={"position": position, "revision": options["revision"], "confirm": True})
    assert result.status_code == 201
    branch = result.json()
    assert b.store.branch_source(branch["id"], b.workspace, b.targets, "opencode") == {
        "threadId": "native-original", "sourceTaskId": b.source["id"], field: "turn-two"}
    assert b.store.get(b.source["id"]) == original and b.store.run(b.run["id"])["status"] == "completed"


@pytest.mark.parametrize("problem", ["multiple-turns", "failed-after"])
def test_opencode_checkpoint_never_guesses_a_turn_boundary(board, problem):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"},
                       **({"status": "failed"} if problem == "failed-after" else {}))
    if problem == "multiple-turns":
        b.events.append(SimpleNamespace(data={"kind": "turn", "turnId": "another-message"}))
    assert not b.client.get(b.url + "/branch-options", params={"position": "after"}).json()["supported"]
    assert b.client.post(b.url + "/branches", json={"position": "after", "revision": b.store.get(b.source["id"])["revision"], "confirm": True}).status_code == 409


@pytest.mark.parametrize("status,allowed", [("delivered", False), ("queued", False), ("unconfirmed", False), ("rejected", True), ("cancelled", True)])
@pytest.mark.parametrize("position", ["before", "after"])
def test_opencode_checkpoint_checks_supplement_receipts_even_when_turn_event_is_missing(board, status, allowed, position):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    b.store.save_run_input(b.run["id"], {"requestId": "followup", "expectedTurnId": "turn-two", "text": "补充", "status": status})
    allowed = allowed or position == "before"
    options = b.client.get(b.url + "/branch-options", params={"position": position}).json()
    assert options["supported"] is allowed
    response = b.client.post(b.url + "/branches", json={"position": position, "revision": b.store.get(b.source["id"])["revision"], "confirm": True})
    assert response.status_code == (201 if allowed else 409)


def test_opencode_before_branch_uses_first_turn_when_supplements_have_native_turns(board):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    b.store.save_run_input(b.run["id"], {"requestId": "followup", "expectedTurnId": "turn-two", "text": "补充", "status": "delivered"})
    b.events.append(SimpleNamespace(data={"kind": "turn", "turnId": "turn-three"}))
    response = b.client.post(b.url + "/branches", json={"position": "before", "revision": b.store.get(b.source["id"])["revision"], "confirm": True})
    assert response.status_code == 201, response.text
    assert b.store.branch_source(response.json()["id"], b.workspace, b.targets, "opencode")["beforeMessageId"] == "turn-two"


def test_opencode_after_branch_records_all_confirmed_supplement_messages(board):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    for number in (1, 2):
        ident = f"extra-{number}"
        b.store.save_run_input(b.run["id"], {"requestId": ident, "expectedTurnId": "turn-two", "text": ident, "status": "delivered"})
        b.events.extend([SimpleNamespace(data={"kind": "input-start", "requestId": ident}),
            SimpleNamespace(data={"kind": "input-state", "requestId": ident, "status": "delivered"}),
            SimpleNamespace(data={"kind": "turn", "turnId": f"turn-extra-{number}"})])
    options = b.client.get(b.url + "/branch-options", params={"position": "after"}).json()
    assert options["supported"], options
    response = b.client.post(b.url + "/branches", json={"position": "after", "revision": options["revision"], "confirm": True})
    assert response.status_code == 201, response.text
    branch = response.json()
    assert b.store.branch_source(branch["id"], b.workspace, b.targets, "opencode") == {
        "threadId": "native-original", "sourceTaskId": b.source["id"], "afterMessageId": "turn-extra-2",
        "messageIds": ["turn-two", "turn-extra-1", "turn-extra-2"]}
    b.store.save_run_input(b.run["id"], {"requestId": "late", "expectedTurnId": "turn-two", "text": "late", "status": "unconfirmed"})
    with pytest.raises(ValueError):
        b.store.branch_source(branch["id"], b.workspace, b.targets, "opencode")


@pytest.mark.parametrize("fault", ["missing-start", "missing-delivered", "missing-turn", "foreign-receipt", "duplicate-turn", "unconfirmed"])
def test_opencode_after_branch_rejects_unmatched_supplement_events(board, fault):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    b.store.save_run_input(b.run["id"], {"requestId": "extra", "expectedTurnId": "turn-two", "text": "extra", "status": "unconfirmed" if fault == "unconfirmed" else "delivered"})
    events = [{"kind": "input-start", "requestId": "foreign" if fault == "foreign-receipt" else "extra"},
        {"kind": "input-state", "requestId": "extra", "status": "delivered"},
        {"kind": "turn", "turnId": "turn-two" if fault == "duplicate-turn" else "turn-extra"}]
    if fault == "missing-start": events.pop(0)
    if fault == "missing-delivered": events.pop(1)
    if fault == "missing-turn": events.pop(2)
    b.events.extend(SimpleNamespace(data=event) for event in events)
    assert not b.client.get(b.url + "/branch-options", params={"position": "after"}).json()["supported"]


def test_opencode_branch_launch_rechecks_late_supplement_receipt(board):
    b = board
    b.adapters[0]["id"] = "opencode-native"
    b.store.update_run(b.run["id"], request={**b.run["request"], "adapter": "opencode-native"})
    response = b.client.post(b.url + "/branches", json={"position": "after", "revision": b.store.get(b.source["id"])["revision"], "confirm": True})
    assert response.status_code == 201
    b.store.save_run_input(b.run["id"], {"requestId": "late-followup", "expectedTurnId": "turn-two", "text": "补充", "status": "delivered"})
    with pytest.raises(ValueError):
        b.store.branch_source(response.json()["id"], b.workspace, b.targets, "opencode")


def test_edited_checkpoint_prompt_does_not_reinject_the_original_draft(board):
    b = board
    branch = b.store.branch_checkpoint(b.source["id"], b.run["id"], "before", "turn-two", b.source["revision"])
    captured = []
    class Gateway:
        async def create(self, request, **scope):
            captured.append(request)
            return SimpleNamespace(id="new-branch-gateway")

        async def get(self, task_id):
            return SimpleNamespace(id=task_id, status="completed", result={"answer": "ok"}, error="")

    async def check():
        runs = BoardRuns(b.store, Gateway(), b.targets, b.adapters, poll_seconds=.001)
        await runs.start(branch["id"], {"requestId": "edited-branch-run", "revision": branch["revision"],
            "targetId": "project", "adapter": "codex-native", "text": "替换后的要求", "model": ""})
        async with asyncio.timeout(2):
            while b.store.run("edited-branch-run")["status"] != "completed":
                await asyncio.sleep(.001)
        assert len(captured) == 1 and captured[0].prompt == "替换后的要求"
        assert "description" not in captured[0].context["board"]
        assert b.store.get(branch["id"])["description"] == "第二轮需求"  # UI draft provenance is preserved.
        await runs.close()
    asyncio.run(check())
