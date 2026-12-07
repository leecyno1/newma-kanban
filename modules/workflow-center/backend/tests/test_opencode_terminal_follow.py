"""OpenCode confirmed follow uses its own verified local history and host worker."""
import json
import sqlite3
import threading
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes import AgentTerminals, install_agent_terminal_routes
from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture
def follow(tmp_path, monkeypatch):
    root = tmp_path / ".local/share/opencode"
    root.mkdir(parents=True)
    database = root / "opencode.db"
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE session(id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_archived INTEGER, parent_id TEXT)")
        db.executemany("INSERT INTO session VALUES(?,?,?,1,NULL,NULL)",
            [(sid, sid, str(tmp_path)) for sid in ("ses_original", "ses_switched")])
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.catalog.executable", lambda *_: "/bin/true")
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes.executable", lambda *_: "/bin/true")
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    store = TaskStore()
    cards = {row["nativeId"]: row for row in catalog.refresh()["sessions"]}
    store.sync(list(cards.values()))
    original, destination = (store.session_task(cards[sid]["id"]) for sid in ("ses_original", "ses_switched"))
    observation = {"nativeId": "ses_switched", "cwd": str(tmp_path), "observedAt": 10}
    events = SimpleNamespace(value=dict(observation))
    events.read = lambda **_: events.value
    terminal = SimpleNamespace(id="same-opencode-worker", scope=(original["id"], "project"), status="running",
        last_binding=None, observed=True, native_events=events, agent={"tool": "opencode", "nativeId": "ses_original"})
    terminal.info = lambda: dict(id=terminal.id, cwd=str(tmp_path), status=terminal.status, agent=terminal.agent,
        agentPid=111, nativeSessionEvents=terminal.observed,
        **({"nativeSession": dict(events.value)} if events.value else {"nativeSessionInactiveAt": 11}),
        **({"lastBinding": terminal.last_binding} if terminal.last_binding else {}))
    calls = []
    async def start(*args, **kwargs):
        raise AssertionError("follow must never start another CLI")
    def get(scope, tid):
        if tid != terminal.id or tuple(scope) != terminal.scope:
            raise ValueError("old card does not own this worker")
        return terminal
    async def rebind(scope, tid, next_scope, native_id, observed, request_id):
        calls.append((scope, tid, next_scope, native_id, dict(observed), request_id))
        terminal.last_binding = {"fromScope": list(scope), "toScope": list(next_scope),
            "agent": {"tool": "opencode", "nativeId": native_id}, "observation": dict(observed), "requestId": request_id}
        terminal.scope = tuple(next_scope); terminal.agent = terminal.last_binding["agent"]
        return terminal.info()
    manager = SimpleNamespace(supported=True, sessions={terminal.id: terminal}, start_agent=start, rebind_agent=rebind, get=get,
        list=lambda scope: [terminal.info()] if tuple(scope) == terminal.scope else [], set_native_workspace_authorizer=lambda _: None)
    targets = {"project": {"workspace": str(tmp_path), "editable": True}}
    access = AgentTerminals(manager, catalog, store, targets, Replies(), threading.RLock(), allow_workspace_access=True)
    app = FastAPI(); install_agent_terminal_routes(app, access)
    with TestClient(app) as client:
        yield SimpleNamespace(client=client, store=store, catalog=catalog, targets=targets, terminal=terminal, events=events,
            access=access, original=original, destination=destination, observation=observation, calls=calls, database=database,
            url=f"/api/local-sessions/tasks/{original['id']}/agent-terminal/follow",
            payload={"revision": original["revision"], "terminalId": terminal.id, "observation": dict(observation),
                     "requestId": "opencode-confirmed-follow", "confirm": True})
    store.close()


def test_confirmed_opencode_follow_preserves_histories_and_reads_original_receipt(follow):
    f = follow
    before = [tuple(row) for row in f.store.db.execute("SELECT * FROM board_tasks ORDER BY id")]
    assert f.client.get(f.url.removesuffix("/follow")).json()["followSupported"] is True
    assert not f.calls
    response = f.client.post(f.url, json=f.payload)
    assert response.status_code == 200, response.text
    assert response.json()["task"]["id"] == f.destination["id"]
    assert response.json()["terminal"]["agent"] == {"tool": "opencode", "nativeId": "ses_switched"}
    assert response.json()["terminal"]["id"] == "same-opencode-worker" and response.json()["terminal"]["agentPid"] == 111
    assert f.client.get(f.url, params={"terminalId": f.terminal.id, "requestId": f.payload["requestId"]}).json()["task"]["id"] == f.destination["id"]
    assert f.client.post(f.url, json=f.payload).status_code == 200 and len(f.calls) == 1
    assert [tuple(row) for row in f.store.db.execute("SELECT * FROM board_tasks ORDER BY id")] == before
    with pytest.raises(ValueError):
        f.access.connection_scope(f.original["id"], "project", f.terminal.id)
    assert f.access.connection_scope(f.destination["id"], "project", f.terminal.id)[0] == f.terminal.scope


@pytest.mark.parametrize("case", ["home", "stale", "missing-history", "child", "archived", "another-process", "observer-disabled", "capability-disabled"])
def test_opencode_follow_rejects_invalid_or_unavailable_foreground_without_moving_worker(follow, case):
    f = follow
    if case == "home":
        f.events.value = None
    elif case == "stale":
        f.payload["observation"]["observedAt"] = 9
    elif case in {"missing-history", "child", "archived"}:
        with sqlite3.connect(f.database) as db:
            if case == "missing-history": db.execute("DELETE FROM session WHERE id='ses_switched'")
            elif case == "child": db.execute("UPDATE session SET parent_id='ses_original' WHERE id='ses_switched'")
            else: db.execute("UPDATE session SET time_archived=1 WHERE id='ses_switched'")
    elif case == "another-process":
        f.catalog.process_reader = lambda: [{"tool": "opencode", "pid": 222, "cwd": f.observation["cwd"]}]
    else:
        f.terminal.observed = False
        if case == "observer-disabled": f.terminal.native_events = None
        assert f.client.get(f.url.removesuffix("/follow")).json()["followSupported"] is False
    response = f.client.post(f.url, json=f.payload)
    assert response.status_code == 409, response.text
    assert not f.calls and f.terminal.scope == (f.original["id"], "project")


def test_opencode_follow_requires_separate_target_workspace_authorization(follow):
    f = follow; f.targets["project"]["editable"] = False
    source = {"sessionId": f.original["sessionId"], "tool": "opencode", "nativeId": "ses_original",
        "workspace": f.observation["cwd"], "targetId": "project"}
    f.store.set_native_terminal_access(f.original["id"], f.original["revision"], source)
    payload = {**f.payload, "revision": f.original["revision"] + 1}
    refused = f.client.post(f.url, json=payload)
    assert refused.status_code == 409 and not f.calls
    assert not f.store.get(f.destination["id"]).get("nativeTerminalAccess")
    response = f.client.post(f.url, json={**payload, "authorizeTarget": True})
    assert response.status_code == 200, response.text
    assert len(f.calls) == 1
    assert f.store.get(f.original["id"])["nativeTerminalAccess"] == source
    assert f.store.get(f.destination["id"])["nativeTerminalAccess"] == {**source,
        "sessionId": f.destination["sessionId"], "nativeId": "ses_switched"}
