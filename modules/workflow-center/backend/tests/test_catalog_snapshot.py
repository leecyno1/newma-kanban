import sqlite3
import time

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog


def test_codex_card_scan_uses_one_fresh_read_snapshot(tmp_path, monkeypatch):
    """A concurrent CLI write must not mix turn status and activity versions."""
    root = tmp_path / ".codex"
    root.mkdir()
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model,rollout_path,archived)")
        db.executemany("INSERT INTO threads VALUES (?,?,'/tmp',0,'cli','test','/outside',0)",
                       [("first", "First"), ("second", "Second")])
    db.close()
    history = root / "thread_history_1.sqlite"
    with sqlite3.connect(history) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("CREATE TABLE thread_turns (thread_id,turn_id,status,rollout_ordinal)")
        db.execute("CREATE TABLE thread_items (thread_id,turn_id,created_at_ms)")
        db.executemany("INSERT INTO thread_turns VALUES (?,'latest','inProgress',1)",
                       [("first",), ("second",)])
        db.executemany("INSERT INTO thread_items VALUES (?,'latest',?)",
                       [(sid, time.time() * 1000) for sid in ("first", "second")])
    db.close()
    connect = sqlite3.connect
    changed, failures, readers = [], [], []

    def update_between_turn_and_activity(sql):
        if "MAX(created_at_ms)" not in sql or changed:
            return
        changed.append(True)
        writer = connect(history, timeout=0.5)
        try:
            with writer:
                writer.execute("UPDATE thread_turns SET status='completed'")
                writer.execute("DELETE FROM thread_items")
        except Exception as error:
            failures.append(error)
        finally:
            writer.close()

    def tracked(path, **kwargs):
        reader = connect(path, **kwargs)
        if "thread_history_1.sqlite" in str(path):
            assert kwargs.get("uri") and str(path).endswith("?mode=ro")
            readers.append(reader)
            reader.set_trace_callback(update_between_turn_and_activity)
        return reader

    monkeypatch.setattr(sqlite3, "connect", tracked)
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog._codex()
    assert changed and not failures
    assert {record["card"]["status"] for record in catalog.records.values()} == {"running"}
    assert {record["card"]["lastTurnStatus"] for record in catalog.records.values()} == {"inProgress"}
    catalog._codex()
    assert {record["card"]["status"] for record in catalog.records.values()} == {"idle"}
    assert {record["card"]["lastTurnStatus"] for record in catalog.records.values()} == {"completed"}
    assert len(readers) == 2
    for reader in readers:
        try:
            reader.execute("SELECT 1")
        except sqlite3.ProgrammingError:
            continue
        raise AssertionError("history read connection was not closed")
