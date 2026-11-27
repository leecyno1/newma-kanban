import json
import sqlite3
import time
from datetime import datetime, timezone

import pytest

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def event(kind, turn="turn-one", at=None):
    return {"type": "event_msg", "timestamp": datetime.fromtimestamp(at or time.time(), timezone.utc).isoformat(),
            "payload": {"type": kind, "turn_id": turn}}


def fixture(tmp_path, rows, *, source="cli", identity="native"):
    root = tmp_path / ".codex"
    folder = root / "sessions"; folder.mkdir(parents=True)
    path = folder / "rollout-native.jsonl"
    path.write_text("\n".join(json.dumps(row) for row in [{"type": "session_meta", "payload": {"id": identity}}, *rows]) + "\n")
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model,rollout_path,archived)")
        db.execute("INSERT INTO threads VALUES ('native','Synthetic',?,0,?,'test',?,0)", (str(tmp_path), source, str(path)))
    return Catalog(tmp_path, process_reader=lambda: []), path


def card(catalog):
    return next(row for row in catalog.refresh()["sessions"] if row["nativeId"] == "native")


def test_codex_rollout_records_real_turn_completion_without_the_desktop_database(tmp_path):
    catalog, _ = fixture(tmp_path, [event("task_started"), event("task_complete")])
    row = card(catalog)
    assert row["status"] == "idle" and not row["active"]
    assert row["lastTurnId"] == "turn-one" and row["lastTurnStatus"] == "completed"
    assert "不代表" in row["statusReason"]


def test_codex_rollout_status_expires_without_caching_liveness(tmp_path, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    from unittest.mock import Mock
    stamp = time.time()
    catalog, rollout = fixture(tmp_path, [event("task_started", at=stamp)])
    read = Mock(wraps=module.json_lines); monkeypatch.setattr(module, "json_lines", read)
    rollout_reads = lambda: sum(call.args[0] == rollout for call in read.call_args_list)
    assert card(catalog)["status"] == "running"
    count = rollout_reads()
    assert count == 2
    assert card(catalog)["active"] and rollout_reads() == count
    monkeypatch.setattr(module.time, "time", lambda: stamp + 121)
    assert card(catalog)["status"] == "unknown" and rollout_reads() == count


def test_codex_rollout_uses_latest_turn_markers_and_does_not_parse_answer_text_as_status(tmp_path):
    catalog, path = fixture(tmp_path, [event("task_complete", "old"), event("task_started", "new"),
        {"type": "response_item", "timestamp": datetime.now(timezone.utc).isoformat(),
         "payload": {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "task_complete"}]}}])
    assert card(catalog)["status"] == "running" and card(catalog)["lastTurnId"] == "new"
    with path.open("a") as stream:
        stream.write(json.dumps(event("turn_aborted", "new")) + "\n")
    assert card(catalog)["status"] == "idle" and card(catalog)["lastTurnStatus"] == "interrupted"


@pytest.mark.parametrize("identity,source", [("different", "cli"), ("native", "vscode")])
def test_codex_rollout_fallback_does_not_claim_another_identity_or_ide_source(tmp_path, identity, source):
    catalog, _ = fixture(tmp_path, [event("task_started")], identity=identity, source=source)
    assert card(catalog)["status"] == "unknown"


def test_codex_history_database_remains_primary_and_preserves_turn_identity(tmp_path):
    catalog, _ = fixture(tmp_path, [event("task_complete", "old")])
    with sqlite3.connect(tmp_path / ".codex/thread_history_1.sqlite") as db:
        db.execute("CREATE TABLE thread_turns (thread_id,turn_id,status,rollout_ordinal)")
        db.execute("CREATE TABLE thread_items (thread_id,turn_id,created_at_ms)")
        db.execute("INSERT INTO thread_turns VALUES ('native','db-turn','inProgress',1)")
        db.execute("INSERT INTO thread_items VALUES ('native','db-turn',?)", (time.time() * 1000,))
    row = card(catalog)
    assert row["status"] == "running" and row["lastTurnId"] == "db-turn"


def test_short_native_turn_enters_review_once_without_undoing_user_completion(tmp_path):
    database = tmp_path / "board.sqlite3"
    store = TaskStore(database)
    session = {"id": "codex:native", "title": "Synthetic", "tool": "codex", "status": "idle",
               "lastTurnId": "one", "lastTurnStatus": "completed"}
    try:
        store.sync([session]); task = store.list([session])[0]
        assert task["lane"] == "review" and not task["running"]
        store.apply([{"id": task["id"], "revision": task["revision"]}], "done", [session])
        done = store.get(task["id"])
        store.sync([session]); assert store.get(task["id"])["revision"] == done["revision"]
        assert store.get(task["id"])["lane"] == "done"
        store.close(); store = TaskStore(database)
        store.sync([session]); assert store.get(task["id"])["lane"] == "done"
        session = {**session, "lastTurnId": "two"}
        store.sync([session]); reviewed = store.get(task["id"])
        assert reviewed["lane"] == "review" and not reviewed["manualLane"]
        store.sync([session]); assert store.get(task["id"])["revision"] == reviewed["revision"]
        session = {**session, "lastTurnId": "three", "lastTurnStatus": "interrupted"}
        store.sync([session]); assert store.get(task["id"])["lane"] == "incomplete"
    finally:
        store.close()


def test_observed_running_turn_interruption_returns_to_incomplete():
    store = TaskStore()
    session = {"id": "codex:native", "title": "Synthetic", "tool": "codex", "status": "running",
               "lastTurnId": "one", "lastTurnStatus": "inProgress"}
    try:
        store.sync([session]); task = store.list([session])[0]
        assert task["lane"] == "running"
        session.update(status="idle", lastTurnStatus="interrupted")
        store.sync([session])
        assert store.get(task["id"])["lane"] == "incomplete"
    finally:
        store.close()
