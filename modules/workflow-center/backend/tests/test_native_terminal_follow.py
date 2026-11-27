"""Confirmed business follow protocol; the Gateway remains a host dependency."""
import json
import threading
from types import SimpleNamespace

import anyio
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes import AgentTerminals, install_agent_terminal_routes
from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture
def follow(tmp_path, monkeypatch):
    folder = tmp_path / ".claude/projects/synthetic"
    folder.mkdir(parents=True)
    for sid in ("original", "switched"):
        (folder / (sid + ".jsonl")).write_text(json.dumps({"type": "user", "sessionId": sid, "cwd": str(tmp_path),
            "entrypoint": "cli", "message": {"role": "user", "content": "Synthetic " + sid}}))
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes.executable", lambda *_: "/bin/true")
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    store = TaskStore()
    store.sync(catalog.refresh()["sessions"])
    original, destination = (store.session_task("claude:" + sid) for sid in ("original", "switched"))
    observation = {"nativeId": "switched", "cwd": str(tmp_path), "observedAt": 10}
    terminal = SimpleNamespace(id="same-worker", scope=(original["id"], "project"), status="running", last_binding=None,
        agent={"tool": "claude", "nativeId": "original"}, native_events=SimpleNamespace(read=lambda **_: dict(observation)))
    terminal.info = lambda: dict(id=terminal.id, cwd=str(tmp_path), status=terminal.status, agent=terminal.agent,
        agentPid=111, nativeSession=dict(observation), **({"lastBinding": terminal.last_binding} if terminal.last_binding else {}))
    calls = []
    async def start(*args, **kwargs):
        raise AssertionError("following must never resume a second CLI")
    def get(scope, tid):
        if tid != terminal.id or tuple(scope) != terminal.scope:
            raise ValueError("旧卡不再拥有终端")
        return terminal
    async def rebind(scope, tid, next_scope, native_id, observed, request_id):
        calls.append((scope, tid, next_scope, native_id, observed, request_id))
        terminal.last_binding = {"fromScope": list(scope), "toScope": list(next_scope),
            "agent": {"tool": "claude", "nativeId": native_id}, "observation": dict(observed), "requestId": request_id}
        terminal.scope = tuple(next_scope); terminal.agent = terminal.last_binding["agent"]
        return terminal.info()
    host = SimpleNamespace(supported=True, sessions={terminal.id: terminal}, start_agent=start, rebind_agent=rebind, get=get,
        list=lambda scope: [terminal.info()] if tuple(scope) == terminal.scope else [], set_native_workspace_authorizer=lambda _: None)
    targets = {"project": {"workspace": str(tmp_path), "editable": True}}
    access = AgentTerminals(host, catalog, store, targets, Replies(), threading.RLock(), allow_workspace_access=True)
    app = FastAPI(); install_agent_terminal_routes(app, access)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, store=store, catalog=catalog, targets=targets, terminal=terminal,
            access=access, original=original, destination=destination, observation=observation, calls=calls,
            url=f"/api/local-sessions/tasks/{original['id']}/agent-terminal/follow",
            payload={"revision": original["revision"], "terminalId": terminal.id, "observation": dict(observation),
                     "requestId": "follow-original-to-switched", "confirm": True})
    store.close()


def test_confirmed_follow_keeps_both_histories_and_reads_lost_response_without_repeating(follow):
    f = follow
    before = [tuple(row) for row in f.store.db.execute("SELECT * FROM board_tasks ORDER BY id")]
    f.catalog.process_reader = lambda: [{"tool": "claude", "pid": 111, "cwd": f.observation["cwd"]}]
    assert f.client.get(f.url.removesuffix("/follow")).json()["followSupported"]
    assert f.client.get(f.url, params={"terminalId": "same-worker", "requestId": f.payload["requestId"]}).json() is None
    assert not f.calls
    response = f.client.post(f.url, json=f.payload)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["task"]["id"] == f.destination["id"] and result["task"]["session"]["nativeId"] == "switched"
    assert result["terminal"]["id"] == "same-worker" and result["terminal"]["agentPid"] == 111
    assert f.terminal.scope == (f.destination["id"], "project") and len(f.calls) == 1
    receipt = f.client.get(f.url, params={"terminalId": "same-worker", "requestId": f.payload["requestId"]})
    assert receipt.status_code == 200 and receipt.json()["task"]["id"] == f.destination["id"]
    assert f.client.post(f.url, json=f.payload).json()["terminal"]["id"] == "same-worker"
    assert len(f.calls) == 1
    assert [tuple(row) for row in f.store.db.execute("SELECT * FROM board_tasks ORDER BY id")] == before
    with pytest.raises(ValueError, match="旧卡"):
        f.access.connection_scope(f.original["id"], "project", "same-worker")
    assert f.access.connection_scope(f.destination["id"], "project", "same-worker")[0] == f.terminal.scope


@pytest.mark.parametrize("case", ["confirmation", "revision", "stale", "different-project", "other-process", "archived", "unconfirmed-reply", "missing-history"])
def test_follow_rejects_unverified_or_busy_destinations_without_touching_worker(follow, case):
    f = follow
    if case == "confirmation": f.payload["confirm"] = False
    elif case == "revision": f.payload["revision"] = 999
    elif case == "stale": f.payload["observation"]["observedAt"] = 9
    elif case == "different-project":
        f.observation["cwd"] += "/other"; f.payload["observation"] = dict(f.observation)
    elif case == "other-process":
        f.catalog.process_reader = lambda: [{"tool": "claude", "pid": 222, "cwd": f.observation["cwd"]}]
    elif case == "archived":
        f.store.apply([{"id": f.destination["id"], "revision": f.destination["revision"]}], "archive")
    elif case == "unconfirmed-reply":
        f.access.replies.latest_by_session = lambda: {"claude:switched": {"status": "unconfirmed"}}
    else:
        f.catalog.records["claude:switched"]["path"].unlink()
    response = f.client.post(f.url, json=f.payload)
    assert response.status_code == (403 if case == "confirmation" else 409), response.text
    assert not f.calls and f.terminal.scope == (f.original["id"], "project")
    assert f.terminal.agent["nativeId"] == "original"


def test_card_scoped_permission_is_not_inherited_by_follow_destination(follow):
    f = follow; f.targets["project"]["editable"] = False
    f.store.set_native_terminal_access(f.original["id"], f.original["revision"], {"sessionId": "claude:original", "tool": "claude",
        "nativeId": "original", "workspace": f.observation["cwd"], "targetId": "project"})
    f.payload["revision"] += 1
    response = f.client.post(f.url, json=f.payload)
    assert response.status_code == 409 and not f.calls
    assert not f.store.get(f.destination["id"]).get("nativeTerminalAccess")
    assert f.terminal.scope == (f.original["id"], "project")


def test_follow_only_discovers_an_unknown_real_card_after_confirmation(follow):
    f = follow
    f.store.db.execute("DELETE FROM board_tasks WHERE id=?", (f.destination["id"],)); f.store.db.commit()
    assert f.client.get(f.url.removesuffix("/follow")).status_code == 200
    assert f.store.session_task("claude:switched") is None
    result = f.client.post(f.url, json=f.payload)
    assert result.status_code == 200, result.text
    assert f.store.session_task("claude:switched")["id"] == result.json()["task"]["id"]
    assert f.store.get(f.original["id"])["sessionId"] == "claude:original" and len(f.calls) == 1


def test_follow_can_separately_authorize_only_the_confirmed_destination(follow):
    f = follow; f.targets["project"]["editable"] = False
    original_access = {"sessionId": "claude:original", "tool": "claude", "nativeId": "original",
        "workspace": f.observation["cwd"], "targetId": "project"}
    f.store.set_native_terminal_access(f.original["id"], f.original["revision"], original_access)
    response = f.client.post(f.url, json={**f.payload, "revision": f.payload["revision"] + 1, "authorizeTarget": True})
    assert response.status_code == 200, response.text
    assert f.store.get(f.original["id"])["nativeTerminalAccess"] == original_access
    assert f.store.get(f.destination["id"])["nativeTerminalAccess"] == {**original_access,
        "sessionId": "claude:switched", "nativeId": "switched"}
    assert len(f.calls) == 1 and f.terminal.scope == (f.destination["id"], "project")


def test_follow_reserves_both_cards_without_blocking_the_pty_event_loop(follow):
    f = follow
    rebind = f.access.manager.rebind_agent
    async def checked(*args):
        assert f.access.gate.acquire(blocking=False), "thread gate must not block the PTY event loop"
        f.access.gate.release()
        assert f.access.active_tasks() == {f.original["id"], f.destination["id"]}
        assert f.access.owned("claude:original") and f.access.owned("claude:switched")
        return await rebind(*args)
    f.access.manager.rebind_agent = checked
    result = f.client.post(f.url, json=f.payload)
    assert result.status_code == 200, result.text
    assert not f.access.active_tasks() and len(f.calls) == 1


def test_explicit_same_request_retry_during_move_never_starts_a_second_migration(follow):
    f = follow
    entered, release = threading.Event(), threading.Event()
    rebind = f.access.manager.rebind_agent
    responses = []

    async def pending(*args):
        entered.set()
        assert await anyio.to_thread.run_sync(lambda: release.wait(5))
        return await rebind(*args)

    f.access.manager.rebind_agent = pending
    first = threading.Thread(target=lambda: responses.append(f.client.post(f.url, json=f.payload)))
    first.start()
    try:
        assert entered.wait(5)
        repeated = f.client.post(f.url, json=f.payload)
        assert repeated.status_code == 425 and "正在变更" in repeated.json()["detail"]
        assert not f.calls
        assert f.access.active_tasks() == {f.original["id"], f.destination["id"]}
    finally:
        release.set()
        first.join(5)
    assert not first.is_alive()
    assert responses[0].status_code == 200, responses[0].text
    receipt = f.client.get(f.url, params={"terminalId": "same-worker", "requestId": f.payload["requestId"]})
    assert receipt.status_code == 200 and receipt.json()["task"]["id"] == f.destination["id"]
    assert f.client.post(f.url, json=f.payload).json()["terminal"]["id"] == "same-worker"
    assert len(f.calls) == 1 and not f.access.active_tasks()
