import hashlib
import json
import os
import shlex
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies, command_for, parse_result
from newma_workflow.workflow_runtime.local_sessions.receipt_store import ReceiptStore
from newma_workflow.workflow_runtime.local_sessions.server import create_app


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    directory = tmp_path / ".qoder/projects/project"
    directory.mkdir(parents=True)
    rows = [
        {"type": "user", "sessionId": "test-session", "cwd": str(project), "entrypoint": "cli", "message": {"role": "user", "content": "测试会话"}},
        {"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "你好"}, {"type": "thinking", "thinking": "must not display"}], "stop_reason": "end_turn"}},
    ]
    (directory / "test-session.jsonl").write_text("\n".join(json.dumps(r) for r in rows))
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.catalog.executable", lambda *args: "/mock/qodercli")
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.executable", lambda *args: "/mock/qodercli")
    return Catalog(tmp_path, process_reader=lambda: [])


def test_discovery_and_recent_messages(catalog):
    result = catalog.refresh()
    assert len(result["providers"]) == 6
    card = result["sessions"][0]
    assert card["tool"] == "qoder" and card["replySupported"]
    assert card["status"] == "idle" and not card["active"]
    detail = catalog.messages(card["id"])
    assert [m["text"] for m in detail["messages"]] == ["测试会话", "你好"]
    assert "must not display" not in json.dumps(detail)


def test_openclaw_resolves_indexed_transcript_without_escaping_sessions(tmp_path):
    folder = tmp_path / ".openclaw/agents/main/sessions"
    folder.mkdir(parents=True)
    def write_transcript(path, text):
        path.write_text(json.dumps({"type": "message", "message": {"role": "user", "content": [{"type": "text", "text": text}]}}))
    write_transcript(folder / "sess.1-topic-demo.jsonl", "topic history")
    write_transcript(folder / "safe.jsonl", "safe fallback")
    write_transcript(folder / "malformed.jsonl", "malformed fallback")
    outside = tmp_path / "outside.jsonl"
    write_transcript(outside, "outside secret")
    (folder / "escape.jsonl").symlink_to(outside)
    (folder / "sessions.json").write_text(json.dumps({
        "topic": {"sessionId": "sess.1", "sessionFile": "sess.1-topic-demo.jsonl", "updatedAt": 1},
        "escape": {"sessionId": "safe", "sessionFile": str(folder / "escape.jsonl"), "updatedAt": 2},
        "malformed": {"sessionId": "malformed", "sessionFile": "bad\u0000path", "updatedAt": 2},
        "invalid": {"sessionId": "../outside", "updatedAt": 3},
    }))
    c = Catalog(tmp_path, process_reader=lambda: [])
    cards = [item for item in c.refresh()["sessions"] if item["tool"] == "openclaw"]
    assert {card["nativeId"] for card in cards} == {"sess.1", "safe", "malformed"}
    assert [m["text"] for m in c.messages("openclaw:sess.1")["messages"]] == ["topic history"]
    assert [m["text"] for m in c.messages("openclaw:safe")["messages"]] == ["safe fallback"]
    assert [m["text"] for m in c.messages("openclaw:malformed")["messages"]] == ["malformed fallback"]
    assert all(not card["replySupported"] for card in cards)


def test_openclaw_recovers_missing_index_file_and_hides_non_message_records(tmp_path):
    folder = tmp_path / ".openclaw/agents/main/sessions"
    folder.mkdir(parents=True)
    (folder / "session.jsonl").write_text("\n".join(json.dumps(row) for row in [
        {"type": "session", "id": "session"},
        {"type": "custom", "message": {"role": "assistant", "content": "internal record"}},
        {"type": "message", "message": {"role": "user", "content": "hello"}},
        {"type": "message", "message": {"role": "assistant", "content": [{"type": "thinking", "thinking": "private"}, {"type": "text", "text": "answer"}]}},
        {"type": "message", "message": {"role": "toolResult", "content": "tool secret"}},
    ]) + "\n")
    (folder / "sessions.json").write_text(json.dumps({"main": {"sessionId": "session", "sessionFile": "stale.jsonl", "updatedAt": 1}}))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.refresh()
    detail = catalog.messages("openclaw:session")
    assert [row["text"] for row in detail["messages"]] == ["hello", "answer"]
    assert "internal record" not in json.dumps(detail) and "private" not in json.dumps(detail)
    with client_for(catalog) as client:
        assert any(row["id"] == "openclaw:session" for row in client.get("/api/local-sessions").json()["sessions"])
        response = client.get("/api/local-sessions/openclaw:session/messages")
        assert response.status_code == 200
        assert [row["text"] for row in response.json()["messages"]] == ["hello", "answer"]


def test_openclaw_malformed_message_does_not_hide_other_history(tmp_path):
    folder = tmp_path / ".openclaw/agents/main/sessions"
    folder.mkdir(parents=True)
    (folder / "session.jsonl").write_text("\n".join(json.dumps(row) for row in [
        {"type": "message", "message": {"role": "user", "content": "hello"}},
        {"type": "message", "message": None},
        {"type": "message", "message": {"role": "assistant", "content": "answer"}},
    ]) + "\n")
    (folder / "sessions.json").write_text(json.dumps({"main": {"sessionId": "session"}}))
    catalog = Catalog(tmp_path, process_reader=lambda: []); catalog.refresh()
    assert [row["text"] for row in catalog.messages("openclaw:session")["messages"]] == ["hello", "answer"]


def test_source_task_detail_still_returns_live_session(catalog):
    with client_for(catalog) as client:
        tasks = client.get("/api/local-sessions/board").json()["tasks"]
        source = next(t for t in tasks if t["sessionId"] == "qoder:test-session")
        response = client.get("/api/local-sessions/tasks/" + source["id"])
        assert response.status_code == 200 and response.json()["id"] == source["id"]
        assert response.json()["session"]["id"] == "qoder:test-session"


def test_source_task_detail_and_native_status_do_not_rescan_other_cards(catalog, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    store = TaskStore()
    with client_for(catalog, task_store=store) as client:
        task = client.get("/api/local-sessions/board").json()["tasks"][0]
        monkeypatch.setattr(catalog, "refresh", lambda: pytest.fail("single card must not scan all providers"))
        monkeypatch.setattr(store, "_all", lambda: pytest.fail("single card must use its indexed source record"))
        response = client.get("/api/local-sessions/tasks/" + task["id"])
        assert response.status_code == 200 and response.json()["session"]["id"] == "qoder:test-session"
        assert response.json()["session"]["stateObservedAt"] > 0
        assert response.json()["session"]["replySupported"] is False
        assert response.json()["revision"] == task["revision"]
    store.close()


def test_source_task_detail_storage_failure_keeps_task_and_does_not_fall_back_to_another_source(catalog, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    store = TaskStore()
    with client_for(catalog, task_store=store) as client:
        task = client.get("/api/local-sessions/board").json()["tasks"][0]
        def failed(_key):
            raise sqlite3.DatabaseError("synthetic unreadable source")
        monkeypatch.setattr(catalog, "refresh_session", failed)
        response = client.get("/api/local-sessions/tasks/" + task["id"])
        assert response.status_code == 503 and "原会话暂不可读" in response.json()["detail"]
        assert store.get(task["id"])["revision"] == task["revision"]
        assert store.runs() == []
    store.close()


def test_opencode_resume_command_uses_cli_session_flag_only_for_default_data_source(tmp_path, monkeypatch):
    monkeypatch.delenv("XDG_DATA_HOME", raising=False)
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.catalog.executable", lambda tool, home: "/synthetic/bin/opencode" if tool == "opencode" else None)
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    row = catalog.card("opencode", "ses_test", "test", str(tmp_path), 0)
    assert shlex.split(row["resumeCommand"]) == ["/synthetic/bin/opencode", "--session", "ses_test"]
    assert "profileScoped" not in row
    custom = Catalog(tmp_path, process_reader=lambda: [], opencode_root=tmp_path / "other/opencode")
    assert custom.card("opencode", "ses_test", "test", str(tmp_path), 0)["resumeCommand"] == ""
    assert catalog.card("opencode", "ses_bad;rm", "test", str(tmp_path), 0)["resumeCommand"] == ""
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / ".local/share"))
    assert shlex.split(catalog.card("opencode", "ses_test", "test", str(tmp_path), 0)["resumeCommand"]) == ["/synthetic/bin/opencode", "--session", "ses_test"]
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "other"))
    assert catalog.card("opencode", "ses_test", "test", str(tmp_path), 0)["resumeCommand"] == ""
    monkeypatch.delenv("XDG_DATA_HOME")
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.catalog.executable", lambda tool, home: None)
    assert catalog.card("opencode", "ses_test", "test", str(tmp_path), 0)["resumeCommand"] == ""


def test_opencode_catalog_reads_explicit_source_root(tmp_path):
    root = tmp_path / "custom-data" / "opencode"
    root.mkdir(parents=True)
    with sqlite3.connect(root / "opencode.db") as db:
        db.execute("CREATE TABLE session(id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_archived INTEGER, parent_id TEXT)")
        db.execute("INSERT INTO session VALUES (?, ?, ?, ?, NULL, NULL)", ("ses_custom", "自定义来源", str(tmp_path), 1))
    catalog = Catalog(tmp_path / "home", process_reader=lambda: [], opencode_root=root)
    result = catalog.refresh()
    row = next(item for item in result["sessions"] if item["tool"] == "opencode")
    assert row["handoffScope"] == hashlib.sha256(os.fsencode((root / "opencode.db").resolve())).hexdigest()
    assert row["nativeId"] == "ses_custom"
    assert row["profileScoped"] is True
    assert catalog.records[row["id"]]["db"] == root / "opencode.db"


def test_opencode_catalog_includes_older_top_level_sessions_without_archived_or_children(tmp_path):
    root = tmp_path / "data" / "opencode"
    root.mkdir(parents=True)
    with sqlite3.connect(root / "opencode.db") as db:
        db.execute("CREATE TABLE session(id TEXT, title TEXT, directory TEXT, time_updated INTEGER, time_archived INTEGER, parent_id TEXT)")
        db.executemany("INSERT INTO session VALUES (?, ?, ?, ?, NULL, NULL)",
                       [(f"ses_{i:03}", f"会话 {i}", str(tmp_path), i + 1) for i in range(225)])
        db.execute("INSERT INTO session VALUES (?, ?, ?, ?, ?, NULL)", ("ses_archived", "归档", str(tmp_path), 999, 1))
        db.execute("INSERT INTO session VALUES (?, ?, ?, ?, NULL, ?)", ("ses_child", "子会话", str(tmp_path), 999, "ses_000"))
        db.execute("CREATE TABLE message(id TEXT,data TEXT)")
        db.execute("CREATE TABLE part(message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT)")
        db.execute("INSERT INTO message VALUES (?, ?)", ("msg_old", json.dumps({"role": "user"})))
        db.execute("INSERT INTO part VALUES (?, ?, ?, ?)", ("msg_old", "ses_000", 1, json.dumps({"type": "text", "text": "旧会话内容"})))
    catalog = Catalog(tmp_path / "home", process_reader=lambda: [], opencode_root=root)
    result = catalog.refresh()
    rows = [item for item in result["sessions"] if item["tool"] == "opencode"]
    assert len(rows) == 225
    assert rows[0]["nativeId"] == "ses_224"
    assert rows[-1]["nativeId"] == "ses_000"
    sid = rows[-1]["id"]
    assert catalog.records[sid]["db"] == root / "opencode.db"
    assert result["limitPerProvider"] is None
    with client_for(catalog) as client:
        board = client.get("/api/local-sessions/board").json()
        assert any(task["sessionId"] == sid for task in board["tasks"])
        detail = client.get(f"/api/local-sessions/{sid}/messages")
        assert detail.status_code == 200
        assert [message["text"] for message in detail.json()["messages"]] == ["旧会话内容"]


def test_opencode_history_shows_only_visible_conversation(catalog, tmp_path):
    path = tmp_path / "opencode.db"
    with sqlite3.connect(path) as db:
        db.executescript("CREATE TABLE message(id TEXT,data TEXT); CREATE TABLE part(message_id TEXT,session_id TEXT,time_created INT,data TEXT);")
        db.execute("INSERT INTO message VALUES (?,?)", ("msg", json.dumps({"role": "assistant"})))
        for index, part in enumerate([
            {"type": "text", "text": "Visible answer"},
            {"type": "text", "text": "Internal context", "synthetic": True},
            {"type": "text", "text": "Ignored context", "ignored": True},
            {"type": "reasoning", "text": "Private reasoning"},
        ]):
            db.execute("INSERT INTO part VALUES (?,?,?,?)", ("msg", "ses_source", index, json.dumps(part)))
    row = catalog.card("opencode", "ses_source", "Synthetic", str(tmp_path), 0, db=path)
    assert [m["text"] for m in catalog.messages(row["id"])["messages"]] == ["Visible answer"]


def test_process_exists_does_not_prove_running(catalog):
    card = catalog.refresh()["sessions"][0]
    catalog.process_reader = lambda: [{"pid": 5, "tool": "qoder", "cwd": card["cwd"], "server": False}]
    card = catalog.refresh()["sessions"][0]
    assert card["ownerDetected"] and not card["replySupported"]
    assert card["status"] != "running"


def test_codex_server_in_another_project_keeps_unverified_session_readonly(catalog, tmp_path):
    card = catalog.card("codex", "fixture-id", "Synthetic", str(tmp_path), 0, native_source="cli")
    catalog.processes = [{"pid": 42, "tool": "codex", "cwd": str(tmp_path / "other"), "server": True}]
    catalog._live_status()
    assert card["ownerDetected"] and not card["replySupported"] and not card["active"]
    assert card["ownerUnverified"] and card["status"] == "unknown" and "占用情况待核验" in card["statusReason"]
    assert "本机接口" in card["replyReason"]
    catalog.processes.append({"pid": 47, "tool": "codex", "cwd": str(tmp_path), "server": False})
    catalog._live_status()
    assert card["ownerDetected"] and not card.get("ownerUnverified") and not card["replySupported"]


def test_claude_waiting_requires_a_matching_live_owner_and_updates_board(tmp_path):
    folder = tmp_path / ".claude/projects/project"
    folder.mkdir(parents=True)
    (folder / "synthetic.jsonl").write_text(json.dumps({"type": "user", "sessionId": "synthetic", "cwd": str(tmp_path),
        "message": {"content": "合成 Claude 会话"}}))
    registration = tmp_path / ".claude/sessions/123.json"
    registration.parent.mkdir()
    owner = {"pid": 123, "tool": "claude", "cwd": str(tmp_path), "server": False}
    active = [owner]
    catalog = Catalog(tmp_path, process_reader=lambda: active)

    def register(status):
        registration.write_text(json.dumps({"pid": owner["pid"], "sessionId": "synthetic", "status": status}))

    with client_for(catalog) as client:
        register("waiting_for_permission")
        board = client.get("/api/local-sessions/board", params={"compact": True}).json()
        card = board["sessions"][0]
        task = board["tasks"][0]
        assert task["session"] == card["id"] and task["lane"] == "review"
        assert card["status"] == "attention" and card["waitingFor"] == ["approval"]
        assert not card["replySupported"]
        register("waiting_for_input")
        card = client.get(f"/api/local-sessions/tasks/{task['id']}").json()["session"]
        assert card["waitingFor"] == ["input"]
        register("working")
        card = client.get(f"/api/local-sessions/tasks/{task['id']}").json()["session"]
        assert card["status"] == "running" and "waitingFor" not in card
        register("waiting_for_input")
        active[:] = [{**owner, "pid": 124}]
        card = client.get(f"/api/local-sessions/tasks/{task['id']}").json()["session"]
        assert card["status"] == "unknown" and "waitingFor" not in card


def test_qoder_board_syncs_existing_cards_from_each_sessions_native_events(catalog, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions import catalog as module

    stamp = time.time()
    monkeypatch.setattr(module.time, "time", lambda: stamp)
    directory = catalog.home / ".qoder/projects/project"

    def append(sid, kind, *, at=None, content=None, stop=None, **meta):
        record = {"type": kind, "sessionId": sid, "cwd": str(catalog.home / "project"),
                  "timestamp": datetime.fromtimestamp(stamp if at is None else at, timezone.utc).isoformat(), **meta}
        if content is not None:
            record["message"] = {"content": content, "stop_reason": stop}
        with (directory / f"{sid}.jsonl").open("a") as stream:
            stream.write("\n" + json.dumps(record) + "\n")

    for sid in ("skills", "fof", "same-project-history", "historical-open"):
        append(sid, "user", at=stamp - 3600, content=f"Synthetic {sid}")
        if sid != "historical-open":
            append(sid, "assistant", at=stamp - 3600, content="Finished response", stop="end_turn")

    def states(client):
        response = client.get("/api/local-sessions/board", params={"compact": True})
        assert response.status_code == 200
        snapshot = response.json()
        sessions = {row["id"]: row for row in snapshot["sessions"]}
        return {task["sessionId"].removeprefix("qoder:"): (task, sessions[task["session"]])
                for task in snapshot["tasks"] if task["sessionId"] != "qoder:test-session"}

    with client_for(catalog) as client:
        baseline = states(client)
        assert baseline["skills"][0]["lane"] == baseline["fof"][0]["lane"] == "incomplete"
        append("skills", "assistant", content=[{"type": "tool_use", "id": "one"}], stop="tool_use")
        append("fof", "user", content=[{"type": "tool_result", "tool_use_id": "two"}])
        append("fof", "attachment", attachment={"type": "task_reminder"})
        append("fof", "active-leaf", explicit=False)
        append("same-project-history", "assistant", content=[{"type": "thinking"}], isSidechain=True)
        append("historical-open", "active-leaf", explicit=False)
        live = states(client)
        for sid in ("skills", "fof"):
            task, session = live[sid]
            assert task["id"] == baseline[sid][0]["id"]
            assert task["lane"] == "running" and task["running"]
            assert session["status"] == "running" and not session["replySupported"]
            detail = client.get(f"/api/local-sessions/tasks/{task['id']}").json()
            assert detail["session"]["status"] == "running"
        assert live["same-project-history"][1]["status"] == "idle"
        assert live["historical-open"][1]["status"] == "unknown"
        assert live["historical-open"][0]["lane"] == "incomplete"

        append("skills", "assistant", content="Finished new response", stop="end_turn")
        append("skills", "last-prompt")
        finished = states(client)["skills"]
        assert finished[0]["lane"] == "review" and not finished[0]["running"]
        assert finished[1]["status"] == "idle" and finished[1]["lastTurnStatus"] == "completed"

        stamp += 121
        stale = states(client)["fof"]
        assert stale[0]["lane"] == "running" and not stale[0]["running"]
        assert stale[1]["lastActivityAt"] == datetime.fromtimestamp(stamp - 121, timezone.utc).isoformat()
        assert states(client)["fof"][0]["revision"] == stale[0]["revision"]
        assert stale[1]["status"] == "unknown"
        append("fof", "user", content="Resume synthetic work")
        assert states(client)["fof"][0]["lane"] == "running"
        append("fof", "user", content=[{"type": "text", "text": "[Request interrupted by user]"}])
        stopped = states(client)["fof"]
        assert stopped[0]["lane"] == "incomplete" and not stopped[0]["running"]
        assert stopped[1]["lastTurnStatus"] == "interrupted"


def test_qoder_board_reopens_only_for_a_new_identified_result_between_reads(catalog):
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore

    path = catalog.home / ".qoder/projects/project/test-session.jsonl"
    sid = "test-session"

    def append(*records):
        with path.open("a") as stream:
            for record in records:
                stream.write("\n" + json.dumps({"sessionId": sid, **record}) + "\n")

    def terminal(number, **fields):
        return {"type": "assistant", "uuid": f"00000000-0000-4000-8000-{number:012d}",
                "message": {"id": f"msg_result_{number}", "stop_reason": "end_turn", "content": "result"}, **fields}

    store = TaskStore()
    with client_for(catalog, task_store=store) as client:
        def current():
            board = client.get("/api/local-sessions/board").json()
            task, = board["tasks"]
            return task

        def move(action):
            task = current()
            result = client.post("/api/local-sessions/tasks/batch", json={"action": action, "targets": [
                {"id": task["id"], "revision": task["revision"]}]})
            assert result.status_code == 200 and not result.json()["skipped"]

        old = terminal(1)
        imported = current()
        assert imported["lane"] == "incomplete"
        move("done")
        # Reproduce an accepted card written by a version without native Qoder IDs.
        legacy = store.get(imported["id"])
        legacy.pop("qoderResultBaseline", None)
        legacy["observedTurnId"] = None
        with store.db:
            store._save({key: value for key, value in legacy.items() if key not in {"session", "running"}})
        assert current()["lane"] == "done"
        append(old)
        baseline = current()
        assert baseline["lane"] == "done"
        assert baseline["session"]["lastTurnId"] == "msg_result_1"

        new = terminal(2)
        append({"type": "user", "message": {"content": "New short request"}}, new)
        finished = current()
        assert finished["id"] == imported["id"] and finished["lane"] == "review"
        assert finished["session"]["lastTurnId"] == "msg_result_2"
        move("done")
        append(new, old, terminal(3, isSidechain=True), terminal(4, agentId="side-agent"),
               terminal(5, sessionId="different-session"), {"type": "active-leaf", "explicit": False})
        stable = current()
        assert stable["lane"] == "done" and stable["session"]["lastTurnId"] == "msg_result_2"

        append(terminal(6, uuid="malformed"))
        assert current()["lane"] == "done"
        move("archive")
        append(terminal(7))
        archived = current()
        assert archived["lane"] == "review" and archived["disposition"] == "archive"
    store.close()


def test_codex_board_includes_history_beyond_the_first_200(catalog):
    root = catalog.home / ".codex"
    root.mkdir()
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
        db.executemany("INSERT INTO threads VALUES (?,?,?,?,'cli','test','/outside',0)",
                       [(f"thread-{i}", f"Task {i}", "/tmp", i) for i in range(230)])
        db.execute("INSERT INTO threads VALUES ('archived','Hidden','/tmp',231,'cli','test','/outside',1)")
    with client_for(catalog) as client:
        board = client.get("/api/local-sessions/board").json()
    tasks = [task for task in board["tasks"] if task["tool"] == "codex"]
    assert len(tasks) == 230
    assert any(task["sessionId"] == "codex:thread-0" for task in tasks)
    assert not any(task["sessionId"] == "codex:archived" for task in tasks)


def test_codex_custom_home_uses_the_same_profile_for_board_messages_and_models(tmp_path):
    default = tmp_path / "home" / ".codex"
    custom = tmp_path / "custom-codex"
    for root, identity in [(default, "default"), (custom, "custom")]:
        (root / "sessions").mkdir(parents=True)
        transcript = root / "sessions" / "rollout.jsonl"
        transcript.write_text(json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": identity}}) + "\n")
        (root / "models_cache.json").write_text(json.dumps({"models": [{"slug": identity + "-model"}]}))
        with sqlite3.connect(root / "state_5.sqlite") as db:
            db.execute("CREATE TABLE threads(id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?,0)", (identity, identity, str(tmp_path), 1, "cli", "test", str(transcript)))
    catalog = Catalog(tmp_path / "home", process_reader=lambda: [], codex_root=custom)
    with client_for(catalog) as client:
        board = client.get("/api/local-sessions/board").json()
        ids = {task["sessionId"] for task in board["tasks"] if task["tool"] == "codex"}
        assert len(ids) == 1
        session_id = next(iter(ids))
        assert session_id.startswith("codex:") and session_id.endswith(":custom")
        assert board["sessions"][0]["handoffScope"] == hashlib.sha256(os.fsencode(custom.resolve())).hexdigest()
        assert shlex.split(board["sessions"][0]["resumeCommand"]) == ["env", f"CODEX_HOME={custom.resolve()}", "codex", "resume", "custom"]
        assert board["sessions"][0]["url"] == ""
        assert board["sessions"][0]["profileScoped"] is True
        messages = client.get(f"/api/local-sessions/{session_id}/messages").json()["messages"]
        assert [item["text"] for item in messages] == ["custom"]
        models = client.get(f"/api/local-sessions/{session_id}/models").json()["models"]
        assert [item["id"] for item in models] == ["custom-model"]


def test_same_native_codex_thread_in_two_profiles_keeps_separate_board_tasks(tmp_path):
    home = tmp_path / "home"
    custom = tmp_path / "custom"
    for root, title in [(home / ".codex", "默认来源"), (custom, "另一来源")]:
        (root / "sessions").mkdir(parents=True)
        with sqlite3.connect(root / "state_5.sqlite") as db:
            db.execute("CREATE TABLE threads(id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
            db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?,0)", ("same-thread", title, str(tmp_path), 1, "cli", "test", str(root / "sessions" / "same.jsonl")))
    default = Catalog(home, process_reader=lambda: []).refresh()["sessions"][0]
    alternate = Catalog(home, process_reader=lambda: [], codex_root=custom).refresh()["sessions"][0]
    assert default["id"] == "codex:same-thread"
    assert alternate["id"] != default["id"]
    assert alternate["nativeId"] == default["nativeId"] == "same-thread"
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    store = TaskStore()
    store.sync([default])
    original = store.list()[0]
    store.apply([{"id": original["id"], "revision": original["revision"]}], "done", [default])
    store.sync([alternate])
    tasks = store.list(view="all")
    assert len(tasks) == 2
    assert next(t for t in tasks if t["sessionId"] == default["id"])["lane"] == "done"
    assert next(t for t in tasks if t["sessionId"] == alternate["id"])["lane"] != "done"
    store.close()


def test_board_deduplicates_codex_runs_only_in_their_own_profile(tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    root = tmp_path / "custom"
    (root / "sessions").mkdir(parents=True)
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads(id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
        db.execute("INSERT INTO threads VALUES (?,?,?,?,?,?,?,0)", ("same-thread", "自定义", str(tmp_path), 1, "cli", "test", str(root / "sessions" / "rollout.jsonl")))
    catalog = Catalog(tmp_path / "home", process_reader=lambda: [], codex_root=root)
    store = TaskStore()
    task = store.create({"title": "旧配置的看板任务"}, "owner")
    request = {"requestId": "old-run", "revision": task["revision"], "targetId": "p", "adapter": "codex-native"}
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status="completed", nativeThreadId="same-thread")
    app = create_app(catalog=catalog, task_store=store)
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        board = client.get("/api/local-sessions/board").json()
        assert any(row["nativeId"] == "same-thread" for row in board["sessions"])
        request.update(requestId="new-run", revision=store.get(task["id"])["revision"])
        run, _ = store.reserve_run(task["id"], request, codex_profile="profile-" + catalog.codex_profile)
        store.update_run(run["id"], status="completed", nativeThreadId="same-thread")
        assert not client.get("/api/local-sessions/board").json()["sessions"]
    store.close()


@pytest.mark.parametrize("tool", ["claude", "qoder"])
def test_jsonl_board_includes_all_recent_and_older_sessions(catalog, tool):
    directory = catalog.home / f".{tool}/projects/many"
    directory.mkdir(parents=True)
    for index in range(220):
        row = {"type": "user", "sessionId": f"{tool}-many-{index}", "cwd": str(catalog.home / "project"),
               "message": {"role": "user", "content": f"task {index}"}}
        (directory / f"session-{index}.jsonl").write_text(json.dumps(row))
    with client_for(catalog) as client:
        result = client.get("/api/local-sessions/board").json()
    tasks = [task for task in result["tasks"] if task["tool"] == tool and "-many-" in (task.get("sessionId") or "")]
    assert len(tasks) == 220
    assert {task["sessionId"] for task in tasks} == {f"{tool}:{tool}-many-{index}" for index in range(220)}


def test_hermes_board_includes_all_unarchived_visible_sessions(catalog):
    folder = catalog.home / ".hermes"; folder.mkdir()
    with sqlite3.connect(folder / "state.db") as db:
        db.execute("CREATE TABLE sessions(id,title,cwd,model,source,pinned,last_activity_at,started_at,archived,hidden)")
        db.executemany("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?)", [
            (f"hermes-many-{index}", f"task {index}", str(catalog.home / "project"), "model", "cli", 0, index, 0, 0, 0)
            for index in range(220)])
        db.execute("INSERT INTO sessions VALUES('hidden','hidden','','','cli',0,300,0,0,1)")
        db.execute("INSERT INTO sessions VALUES('archived','archived','','','cli',0,300,0,1,0)")
    with client_for(catalog) as client:
        result = client.get("/api/local-sessions/board").json()
    ids = {task["sessionId"] for task in result["tasks"] if task["tool"] == "hermes"}
    assert ids == {f"hermes:hermes-many-{index}" for index in range(220)}


def test_read_only_sqlite_and_archived_filter(catalog):
    root = catalog.home / ".codex"
    root.mkdir()
    path = root / "state_5.sqlite"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
        db.execute("INSERT INTO threads VALUES ('visible','title','/tmp',0,'cli','test','/outside',0)")
        db.execute("INSERT INTO threads VALUES ('hidden','secret','/tmp',0,'cli','test','/outside',1)")
    original = path.read_bytes()
    rows = catalog.refresh()["sessions"]
    assert any(r["id"] == "codex:visible" for r in rows)
    assert not any(r["id"] == "codex:hidden" for r in rows)
    assert catalog.messages("codex:visible")["messages"] == []
    assert path.read_bytes() == original


def test_hermes_discovers_acp_editor_sessions_without_enabling_replies(tmp_path):
    folder = tmp_path / ".hermes"
    folder.mkdir()
    path = folder / "state.db"
    with sqlite3.connect(path) as db:
        db.executescript("""
            CREATE TABLE sessions(id,title,cwd,model,source,pinned,last_activity_at,started_at,archived,hidden);
            CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,timestamp,active);
        """)
        db.executemany("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?,?,?)", [
            ("acp-visible", "Editor task", str(tmp_path), "model", "acp", 0, 5, 1, 0, 0),
            ("acp-archived", "Archived", str(tmp_path), "model", "acp", 0, 4, 1, 1, 0),
            ("tool-child", "Tool", str(tmp_path), "model", "tool", 0, 3, 1, 0, 0),
        ])
        db.execute("INSERT INTO messages(session_id,role,content,timestamp,active) VALUES('acp-visible','assistant','Hello ACP',1,1)")
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    result = catalog.refresh()
    cards = [item for item in result["sessions"] if item["tool"] == "hermes"]
    assert [card["nativeId"] for card in cards] == ["acp-visible"]
    assert not cards[0]["replySupported"]
    assert [item["text"] for item in catalog.messages(cards[0]["id"])["messages"]] == ["Hello ACP"]


def test_hermes_acp_launcher_is_recognized_as_a_live_owner(monkeypatch):
    from types import SimpleNamespace
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    def run(command, **kwargs):
        return SimpleNamespace(stdout="123 /opt/hermes-acp\n" if command[0] == "ps" else "p123\nn/synthetic/project\n", returncode=0)
    monkeypatch.setattr(module.subprocess, "run", run)
    assert module.processes() == [{"pid": 123, "tool": "hermes", "cwd": "/synthetic/project", "server": False}]


def client_for(catalog, **kwargs):
    client = TestClient(create_app(catalog=catalog, **kwargs))
    token = client.get("/api/local-session-connection").json()["token"]
    client.headers.update({"X-Local-Session-Token": token})
    return client


def test_connector_rejects_cross_origin_and_unauthenticated(catalog):
    client = TestClient(create_app(catalog=catalog))
    assert client.get("/api/local-sessions").status_code == 401
    assert client.get("/api/local-session-connection", headers={"Origin": "https://example.com"}).status_code == 403
    assert client.get("/api/local-session-connection", headers={"Host": "public.example.com"}).status_code == 403
    assert client.get("/api/local-session-connection", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_reply_requires_confirmation_and_never_resubmits(catalog):
    calls = []
    replies = Replies(runner=lambda card, binary, text: calls.append((card["nativeId"], text)) or "done")
    client = client_for(catalog, replies=replies, enable_replies=True)
    url = "/api/local-sessions/qoder:test-session/replies"
    payload = {"text": "继续", "requestId": "same-request", "confirm": False}
    assert client.post(url, json=payload).status_code == 403
    payload["confirm"] = True
    first = client.post(url, json=payload)
    assert first.status_code == 202
    second = client.post(url, json=payload)
    assert second.json()["id"] == first.json()["id"]
    assert calls == [("test-session", "继续")]
    assert client.post(url, json={**payload, "text": "different"}).status_code == 409
    assert client.get("/api/local-sessions").headers["cache-control"] == "no-store"


def test_reply_request_lookup_is_read_only_scoped_and_survives_restart(catalog, tmp_path):
    calls = []
    path = tmp_path / "request-lookup.sqlite3"
    replies = Replies(runner=lambda *_: calls.append(1) or "done", store_path=path)
    client = client_for(catalog, replies=replies, enable_replies=True)
    route = "/api/local-sessions/qoder:test-session/reply-requests/lookup-request"
    try:
        assert client.get(route).status_code == 404 and calls == []
        posted = client.post("/api/local-sessions/qoder:test-session/replies",
                             json={"text": "synthetic-input", "requestId": "lookup-request", "confirm": True}).json()
        found = client.get(route)
        assert found.status_code == 200 and found.json()["id"] == posted["id"]
        assert not any(key.startswith("_") for key in found.json())
        assert found.headers["cache-control"] == "no-store"
        assert client.get(route, headers={"X-Local-Session-Token": "wrong"}).status_code == 401
        assert client.get(route.replace("qoder:test-session", "qoder:other")).status_code == 404
        deadline = time.monotonic() + 2
        while replies.get(posted["id"])["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.01)
        assert replies.get(posted["id"])["status"] == "completed"
    finally:
        replies.store.close()
    recovered = Replies(runner=lambda *_: calls.append(2), store_path=path)
    try:
        result = client_for(catalog, replies=recovered).get(route)
        assert result.status_code == 200 and result.json()["id"] == posted["id"]
        assert calls == [1]
    finally:
        recovered.store.close()


def test_message_stream_state_tracks_reply_without_mutating_catalog_or_churning(catalog):
    import threading
    release = threading.Event()
    replies = Replies(runner=lambda *_: release.wait(2) and "done")
    client = client_for(catalog, replies=replies, enable_replies=True)
    route = "/api/local-sessions/qoder:test-session/messages"
    first = client.get(route).json()["session"]
    assert first["replySupported"]
    assert client.get(route).json()["session"]["stateObservedAt"] == first["stateObservedAt"]
    try:
        posted = client.post("/api/local-sessions/qoder:test-session/replies",
                             json={"text": "synthetic-state", "requestId": "state-request", "confirm": True}).json()
        during = client.get(route).json()["session"]
        assert not during["replySupported"] and during["lastReply"]["id"] == posted["id"]
        assert during["stateObservedAt"] > first["stateObservedAt"]
        assert client.get(route).json()["session"]["stateObservedAt"] == during["stateObservedAt"]
        assert catalog.records["qoder:test-session"]["card"]["replySupported"]
    finally:
        release.set()
    deadline = time.monotonic() + 2
    while replies.get(posted["id"])["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
    after = client.get(route).json()["session"]
    assert after["replySupported"] and after["lastReply"]["status"] == "completed"
    assert after["stateObservedAt"] > during["stateObservedAt"]
    assert after["lastReply"]["answer"] == ""


def test_reply_rechecks_live_ownership(catalog):
    client = client_for(catalog, enable_replies=True)
    row = client.get("/api/local-sessions").json()["sessions"][0]
    catalog.process_reader = lambda: [{"tool": "qoder", "pid": 5, "cwd": row["cwd"]}]
    response = client.post("/api/local-sessions/qoder:test-session/replies", json={"text": "hello", "requestId": "ownership-test", "confirm": True})
    assert response.status_code == 409


def test_reply_model_is_delivered_and_part_of_receipt_identity(catalog, tmp_path):
    calls = []
    path = tmp_path / "models-receipt.sqlite3"
    replies = Replies(runner=lambda card, *_: calls.append(card["requestedModel"]) or "done", store_path=path)
    client = client_for(catalog, replies=replies, enable_replies=True)
    route = "/api/local-sessions/qoder:test-session/replies"
    payload = {"text": "test", "requestId": "model-request-123", "confirm": True, "model": "model-small"}
    response = client.post(route, json=payload)
    assert response.status_code == 202
    receipt = response.json()
    assert receipt["requestedModel"] == "model-small"
    deadline = time.monotonic() + 2
    while replies.get(receipt["id"])["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
    assert calls == ["model-small"]
    replies.store.close()
    recovered = Replies(runner=lambda *_: calls.append("duplicate"), store_path=path)
    try:
        client = client_for(catalog, replies=recovered, enable_replies=True)
        assert client.post(route, json=payload).json()["id"] == receipt["id"]
        assert client.post(route, json={**payload, "model": "model-large"}).status_code == 409
        assert client.post(route, json={**payload, "model": "--bad-option"}).status_code == 422
        assert calls == ["model-small"]
    finally:
        recovered.store.close()


def test_reply_is_explicit_native_resume(catalog):
    card = catalog.refresh()["sessions"][0]
    for tool in ("codex", "claude", "qoder"):
        command = command_for({**card, "tool": tool}, "/tool")
        assert "test-session" in command
        assert not any("bypass" in arg for arg in command)
        assert "--no-session-persistence" not in command
    with pytest.raises(ValueError):
        command_for({**card, "tool": "hermes"}, "/tool")


def test_forked_or_unconfirmed_result_is_not_success():
    card = {"nativeId": "original"}
    with pytest.raises(ValueError, match="身份"):
        parse_result('{"session_id":"fork","result":"hello"}', card)
    with pytest.raises(ValueError, match="身份"):
        parse_result('{"result":"hello"}', card)
    assert parse_result('{"session_id":"original","result":"hello"}', card) == "hello"


def test_codex_live_evidence_expires_and_messages_use_native_history(catalog):
    root = catalog.home / ".codex"
    root.mkdir()
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
        db.execute("INSERT INTO threads VALUES ('native','title','/tmp',0,'cli','test','/outside',0)")
    history = root / "thread_history_1.sqlite"
    with sqlite3.connect(history) as db:
        db.execute("CREATE TABLE thread_turns (thread_id,turn_id,status,started_at,completed_at,rollout_ordinal)")
        db.execute("CREATE TABLE thread_items (thread_id,turn_id,created_at_ms,item_type,item_json,rollout_ordinal)")
        db.execute("INSERT INTO thread_turns VALUES ('native','turn','inProgress',0,NULL,1)")
        db.execute("INSERT INTO thread_items VALUES ('native','turn',?,'agentMessage',?,1)",
                   (time.time()*1000, json.dumps({"type":"agentMessage","text":"visible answer"})))
    card = next(r for r in catalog.refresh()["sessions"] if r["id"] == "codex:native")
    assert card["active"] and card["status"] == "running"
    assert catalog.messages(card["id"])["messages"][0]["text"] == "visible answer"
    with sqlite3.connect(history) as db:
        db.execute("UPDATE thread_items SET created_at_ms=0")
    card = next(r for r in catalog.refresh()["sessions"] if r["id"] == "codex:native")
    assert not card["active"] and card["status"] == "unknown"


def test_codex_status_scan_reuses_readonly_history_connection(catalog, monkeypatch):
    root = catalog.home / ".codex"
    root.mkdir()
    cases = [
        ("running", "inProgress", time.time() * 1000, "running"),
        ("stale", "inProgress", 0, "unknown"),
        ("empty", "inProgress", None, "unknown"),
        ("done", "completed", None, "idle"),
        ("failed", "failed", None, "attention"),
        ("stopped", "interrupted", None, "idle"),
    ]
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads (id,title,cwd,updated_at,source,model,rollout_path,archived)")
        for sid, _, _, _ in cases:
            db.execute("INSERT INTO threads VALUES (?,?,'/tmp',0,'cli','test','/outside',0)", (sid, sid))
    history = root / "thread_history_1.sqlite"
    with sqlite3.connect(history) as db:
        db.execute("CREATE TABLE thread_turns (thread_id,turn_id,status,started_at,completed_at,rollout_ordinal)")
        db.execute("CREATE TABLE thread_items (thread_id,turn_id,created_at_ms)")
        for sid, status, activity, _ in cases:
            db.execute("INSERT INTO thread_turns VALUES (?,'old','failed',0,0,1)", (sid,))
            db.execute("INSERT INTO thread_turns VALUES (?,'latest',?,0,NULL,2)", (sid, status))
            # Older activity must not make the latest turn appear active.
            db.execute("INSERT INTO thread_items VALUES (?,'old',?)", (sid, time.time() * 1000))
            if activity is not None:
                db.execute("INSERT INTO thread_items VALUES (?,'latest',?)", (sid, activity))
    connect = sqlite3.connect
    opened, statements = [], []
    def tracked(path, **kwargs):
        db = connect(path, **kwargs)
        if "thread_history_1.sqlite" in str(path):
            assert kwargs.get("uri") and str(path).endswith("?mode=ro")
            opened.append(db)
            db.set_trace_callback(statements.append)
        return db
    monkeypatch.setattr(sqlite3, "connect", tracked)
    rows = {row["nativeId"]: row for row in catalog.refresh()["sessions"] if row["tool"] == "codex"}
    for sid, _, _, expected in cases:
        assert rows[sid]["status"] == expected
        assert rows[sid]["active"] == (sid == "running")
        assert catalog.records["codex:" + sid]["history"] == history
    assert rows["failed"]["lastTurnStatus"] == "failed"
    assert rows["running"]["lastTurnStatus"] == "inProgress"
    assert len(opened) == 1
    assert sum("MAX(created_at_ms)" in sql for sql in statements) == 3
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        opened[0].execute("SELECT 1")
    # A new scan must observe external changes, not reuse stale status data.
    with connect(history) as db:
        db.execute("UPDATE thread_turns SET status='completed' WHERE thread_id='running'")
        db.execute("UPDATE thread_items SET created_at_ms=? WHERE thread_id='stale' AND turn_id='latest'", (time.time() * 1000,))
    rows = {row["nativeId"]: row for row in catalog.refresh()["sessions"] if row["tool"] == "codex"}
    assert rows["running"]["status"] == "idle" and not rows["running"]["active"]
    assert rows["stale"]["status"] == "running" and rows["stale"]["active"]
    assert len(opened) == 2


def test_owner_path_resolution_is_shared_only_within_one_scan(catalog, monkeypatch, tmp_path):
    from pathlib import Path
    first, other = tmp_path / "first", tmp_path / "other"
    first.mkdir(); other.mkdir()
    alias = tmp_path / "alias"; alias.symlink_to(first, target_is_directory=True)
    for index in range(80):
        catalog.card("qoder", str(index), "Synthetic", str(first), 0, native_source="cli")
    catalog.processes = [{"pid": 10, "tool": "qoder", "cwd": str(alias), "server": False}]
    resolve = Path.resolve
    paths = []
    def tracked(path, *args, **kwargs):
        paths.append(str(path))
        return resolve(path, *args, **kwargs)
    monkeypatch.setattr(Path, "resolve", tracked)
    catalog._live_status()
    assert paths.count(str(first)) == paths.count(str(alias)) == 1
    assert all(r["card"]["ownerDetected"] and not r["card"]["replySupported"] for r in catalog.records.values())
    alias.unlink(); alias.symlink_to(other, target_is_directory=True)
    catalog._live_status()
    assert paths.count(str(first)) == paths.count(str(alias)) == 2
    assert all(not r["card"]["ownerDetected"] and r["card"]["replySupported"] for r in catalog.records.values())
    catalog.processes = [{"pid": 11, "tool": "qoder", "cwd": "", "server": False}]
    catalog._live_status()
    assert all(r["card"]["ownerDetected"] and not r["card"]["replySupported"] for r in catalog.records.values())


def test_process_executable_identity_survives_spaces_in_desktop_and_cli_paths(monkeypatch):
    from types import SimpleNamespace
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    exe = {21: "/Applications/Codex Preview.app/Contents/Frameworks/Codex (Renderer)",
           22: "/Applications/Codex Preview.app/Contents/MacOS/Codex",
           23: "/Applications/Codex Preview.app/Contents/Resources/codex",
           24: "/tmp/work space/node",
           25: "/tmp/work space/qodercli-arm64"}
    args = {21: "--worker", 22: "--desktop", 23: "app-server --listen stdio://",
            24: "/opt/@anthropic-ai/claude-code/cli.js", 25: "--resume demo"}
    def run(cmd, **kwargs):
        if cmd[0] == "lsof":
            return SimpleNamespace(stdout="p23\nn/project\n")
        identities = cmd[-1] == "pid=,comm="
        return SimpleNamespace(stdout="".join(f"{pid} {path}" + ("" if identities else " " + args[pid]) + "\n"
                                              for pid, path in exe.items()))
    monkeypatch.setattr(module.subprocess, "run", run)
    rows = module.processes()
    assert [(p["pid"], p["tool"], p["server"]) for p in rows] == [
        (23, "codex", True), (24, "claude", False), (25, "qoder", False)]


def test_process_prefilter_keeps_all_supported_executable_families(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    commands = [
        "/usr/bin/codex app-server", "/usr/bin/claude", "/tmp/qodercli-arm64 --resume synthetic",
        "/usr/bin/hermes", "/usr/bin/opencode", "/usr/bin/openclaw",
        "node /opt/@anthropic-ai/claude-code/cli.js", "python3 /opt/hermes-agent/main.py",
        "node /opt/openclaw/main.js", "node /opt/opencode/index.js",
        "/Applications/Editor 'codex project'", "node /opt/unrelated.js",
    ]
    ps = "\n".join(f"{i+1} {command}" for i, command in enumerate(commands))
    ps += "\n" + "\n".join(f"{i+100} /usr/bin/unrelated --long-option=value" for i in range(100))
    identities = "\n".join(f"{i+1} {command.split()[0]}" for i, command in enumerate(commands))
    calls = []
    def run(command, **kwargs):
        calls.append(command)
        output = identities if command[-1] == "pid=,comm=" else ps if command[0] == "ps" else "p1\nn/synthetic/project\n"
        return SimpleNamespace(stdout=output, returncode=0)
    monkeypatch.setattr(module.subprocess, "run", run)
    split = Mock(wraps=module.shlex.split); monkeypatch.setattr(module.shlex, "split", split)
    found = module.processes()
    assert [p["tool"] for p in found] == ["codex", "claude", "qoder", "hermes", "opencode", "openclaw", "claude", "hermes", "openclaw", "opencode"]
    assert found[0]["server"] and found[0]["cwd"] == "/synthetic/project"
    assert len(calls) == 3
    assert split.call_count == 5



def test_unchanged_jsonl_reuses_only_card_summary_and_still_checks_ownership(catalog, monkeypatch):
    from unittest.mock import Mock
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    read = Mock(wraps=module.json_lines); monkeypatch.setattr(module, "json_lines", read)
    card = catalog.refresh()["sessions"][0]
    assert read.call_count == 2
    catalog.process_reader = lambda: [{"pid": 5, "tool": "qoder", "cwd": card["cwd"], "server": False}]
    busy = catalog.refresh()["sessions"][0]
    assert read.call_count == 2 and busy["ownerDetected"] and not busy["replySupported"]
    path = catalog.records[card["id"]]["path"]
    with path.open("a") as stream:
        stream.write("\n" + json.dumps({"type": "assistant", "message": {"role": "assistant", "content": "LIVE_NEW_BODY", "stop_reason": "end_turn"}}))
    # Reading the dialog never waits for the next card scan or uses summary text.
    assert catalog.messages(card["id"])["messages"][-1]["text"] == "LIVE_NEW_BODY"
    catalog.refresh()
    assert read.call_count == 4
    assert "LIVE_NEW_BODY" not in repr(catalog._jsonl_summaries)
    catalog.process_reader = lambda: []
    catalog.refresh()
    assert read.call_count == 4


def test_jsonl_summary_reloads_replaced_file_and_drops_removed_entries(catalog, monkeypatch):
    import os
    from unittest.mock import Mock
    from newma_workflow.workflow_runtime.local_sessions import catalog as module
    read = Mock(wraps=module.json_lines); monkeypatch.setattr(module, "json_lines", read)
    card = catalog.refresh()["sessions"][0]
    path = catalog.records[card["id"]]["path"]
    original = path.read_text(); stat = path.stat()
    replacement = path.with_suffix(".replacement")
    replacement.write_text(original.replace(json.dumps("你好"), json.dumps("再见")))
    assert replacement.stat().st_size == stat.st_size
    os.utime(replacement, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    replacement.replace(path)
    catalog.refresh()
    assert read.call_count == 4
    assert catalog.messages(card["id"])["messages"][-1]["text"] == "再见"
    with path.open("a") as stream:
        stream.write("\n" + json.dumps({"customTitle": "新的标题", "model": "new-model"}))
    current = catalog.refresh()["sessions"][0]
    assert read.call_count == 6 and current["title"] == "新的标题" and current["model"] == "new-model"
    path.unlink()
    assert not catalog.refresh()["sessions"]
    assert not catalog._jsonl_summaries["qoder"]


def test_unavailable_process_probe_disables_resume(catalog):
    def unavailable():
        raise OSError("unavailable")
    catalog.process_reader = unavailable
    snapshot = catalog.refresh()
    assert snapshot["processError"]
    assert not snapshot["sessions"][0]["replySupported"]


def test_codex_cli_uses_rollout_when_desktop_history_is_empty(catalog):
    root = catalog.home / ".codex"
    root.mkdir()
    history = root / "thread_history_1.sqlite"
    with sqlite3.connect(history) as db:
        db.execute("CREATE TABLE thread_items (thread_id,item_type,item_json,created_at_ms,rollout_ordinal)")
    rollout = root / "rollout.jsonl"
    rollout.write_text(json.dumps({"type": "response_item", "payload": {
        "type": "message", "role": "assistant", "channel": "final",
        "content": [{"type": "output_text", "text": "native CLI answer"}]}}))
    catalog.card("codex", "cli", "CLI test", "/tmp", 0, path=rollout)
    catalog.records["codex:cli"]["history"] = history
    assert catalog.messages("codex:cli")["messages"][0]["text"] == "native CLI answer"
    rollout.write_text("\n".join(json.dumps(row) for row in [
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "injected environment metadata"}},
        {"type": "event_msg", "payload": {"type": "user_message", "message": "actual user text"}},
        {"type": "event_msg", "payload": {"type": "agent_message", "message": "actual answer"}},
    ]))
    assert [m["text"] for m in catalog.messages("codex:cli")["messages"]] == ["actual user text", "actual answer"]


def test_receipt_survives_restart_without_resending_or_copying_transcript(catalog, tmp_path):
    path = tmp_path / "receipts.sqlite3"
    calls = []
    replies = Replies(runner=lambda *args: calls.append(1) or "private-answer", store_path=path)
    client = client_for(catalog, replies=replies, enable_replies=True)
    url = "/api/local-sessions/qoder:test-session/replies"
    payload = {"text": "private-prompt", "requestId": "restart-request", "confirm": True}
    first = client.post(url, json=payload).json()
    deadline = time.monotonic() + 3
    while replies.get(first["id"])["status"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
    assert replies.get(first["id"])["status"] == "completed"
    replies.store.close()
    recovered = Replies(runner=lambda *args: calls.append(2), store_path=path)
    try:
        client = client_for(catalog, replies=recovered, enable_replies=True)
        repeat = client.post(url, json=payload)
        assert repeat.status_code == 202 and repeat.json()["id"] == first["id"]
        assert repeat.json()["status"] == "completed"
        assert repeat.json()["answer"] == ""  # Read answers from the native transcript.
        assert calls == [1]
        assert client.post(url, json={**payload, "text": "changed"}).status_code == 409
        card = client.get("/api/local-sessions").json()["sessions"][0]
        assert card["lastReply"]["id"] == first["id"]
        assert "_textDigest" not in json.dumps(card)
        assert "private-prompt" not in path.read_bytes().decode(errors="ignore")
        assert "private-answer" not in path.read_bytes().decode(errors="ignore")
    finally:
        recovered.store.close()


def test_interrupted_receipt_becomes_unconfirmed_and_is_not_replayed(tmp_path):
    path = tmp_path / "receipts.sqlite3"
    store = ReceiptStore(path)
    store.save({"id": "job", "sessionId": "qoder:test", "status": "running", "answer": "",
                "error": "", "completedAt": None, "_requestId": "interrupted-request", "_textDigest": "digest"})
    store.close()
    calls = []
    replies = Replies(runner=lambda *args: calls.append(1), store_path=path)
    try:
        receipt = replies.get("job")
        assert receipt["status"] == "unconfirmed" and "中断" in receipt["error"]
        assert receipt["completedAt"] is None and calls == []
    finally:
        replies.store.close()


def test_unconfirmed_original_reply_requires_explicit_auditable_review(catalog, tmp_path):
    path = tmp_path / "review.sqlite3"
    store = ReceiptStore(path)
    store.save({"id": "review-job", "sessionId": "qoder:test-session", "status": "unconfirmed", "answer": "",
                "error": "lost", "_requestId": "review-request", "_textDigest": "digest"})
    store.close()
    calls = []
    replies = Replies(runner=lambda *_: calls.append(1), store_path=path)
    client = client_for(catalog, replies=replies, enable_replies=True)
    url = "/api/local-sessions/qoder:test-session/reply-review"
    payload = {"requestId": "review-request", "note": "已在原工具核对并停止", "confirm": True}
    try:
        assert client.post(url, json=payload, headers={"X-Local-Session-Token": "wrong"}).status_code == 401
        assert client.post(url, json={**payload, "confirm": False}).status_code == 403
        assert client.post(url.replace("qoder:test-session", "qoder:other"), json=payload).status_code == 404
        assert client.post(url, json={**payload, "note": "   "}).status_code == 422
        assert client.post("/api/local-sessions/qoder:test-session/replies", json={"text": "later", "requestId": "another-request", "confirm": True}).status_code == 409
        assert calls == []
        catalog.process_reader = lambda: [{"pid": 1, "tool": "qoder", "cwd": "", "server": False}]
        assert client.post(url, json=payload).status_code == 409
        catalog.process_reader = lambda: []
        result = client.post(url, json=payload)
        assert result.status_code == 200
        assert result.json()["status"] == "reviewed" and result.json()["reviewNote"] == payload["note"]
        assert client.post(url, json=payload).json()["id"] == "review-job"
        assert client.post(url, json={"receiptId": "review-job", "note": payload["note"], "confirm": True}).json()["status"] == "reviewed"
        assert client.post(url, json={**payload, "note": "不同记录"}).status_code == 409
        assert calls == []
    finally:
        replies.store.close()
    recovered = Replies(store_path=path)
    try:
        receipt = recovered.get("review-job")
        assert receipt["status"] == "reviewed" and receipt["reviewNote"] == payload["note"]
    finally:
        recovered.store.close()


def test_unconfirmed_receipt_remains_visible_even_after_a_newer_terminal_receipt(catalog, tmp_path):
    store = ReceiptStore(tmp_path / "multiple.sqlite3")
    for job, status in [("old", "unconfirmed"), ("new", "completed")]:
        store.save({"id": job, "sessionId": "qoder:test-session", "status": status, "answer": "", "error": "",
                    "_requestId": job + "-request", "_textDigest": "digest"})
    store.close()
    replies = Replies(store_path=tmp_path / "multiple.sqlite3")
    try:
        card = client_for(catalog, replies=replies, enable_replies=True).get("/api/local-sessions").json()["sessions"][0]
        assert card["lastReply"]["id"] == "old" and card["lastReply"]["status"] == "unconfirmed"
        assert "requestId" not in card["lastReply"]
    finally:
        replies.store.close()


def test_multiple_unconfirmed_original_replies_surface_until_each_is_reviewed(tmp_path):
    path = tmp_path / "multiple-unknown.sqlite3"
    store = ReceiptStore(path)
    for job in ("old", "new"):
        store.save({"id": job, "sessionId": "qoder:test-session", "status": "unconfirmed", "answer": "", "error": "",
                    "_requestId": job + "-request", "_textDigest": "digest"})
    store.close()
    replies = Replies(store_path=path)
    try:
        assert replies.latest_by_session()["qoder:test-session"]["id"] == "new"
        replies.review("qoder:test-session", "已检查新记录", job_id="new")
        assert replies.latest_by_session()["qoder:test-session"]["id"] == "old"
        replies.review("qoder:test-session", "已检查旧记录", job_id="old")
        assert replies.latest_by_session()["qoder:test-session"]["status"] == "reviewed"
    finally:
        replies.store.close()


def test_review_missing_reply_prevents_late_dispatch_and_survives_restart(catalog, tmp_path):
    path = tmp_path / "missing-review.sqlite3"
    calls = []
    replies = Replies(runner=lambda *_: calls.append(1) or "done", store_path=path)
    client = client_for(catalog, replies=replies, enable_replies=True)
    base = "/api/local-sessions/qoder:test-session"
    review = {"requestId": "missing-request", "text": "原始草稿", "model": "", "note": "已检查原会话", "confirm": True}
    try:
        assert client.get(base + "/reply-requests/missing-request").status_code == 404
        assert client.post(base + "/reply-review-missing", json={**review, "confirm": False}).status_code == 403
        assert client.post(base + "/reply-review-missing", json=review, headers={"X-Local-Session-Token": "wrong"}).status_code == 401
        catalog.process_reader = lambda: [{"pid": 1, "tool": "qoder", "cwd": "", "server": False}]
        assert client.post(base + "/reply-review-missing", json=review).status_code == 409
        catalog.process_reader = lambda: []
        response = client.post(base + "/reply-review-missing", json=review)
        assert response.status_code == 200 and response.json()["status"] == "reviewed"
        assert response.json()["source"] == "local-unreserved"
        assert client.post(base + "/reply-review-missing", json=review).json()["id"] == response.json()["id"]
        assert client.post(base + "/reply-review-missing", json={**review, "note": "另一条记录"}).status_code == 409
        late = client.post(base + "/replies", json={"requestId": "missing-request", "text": "原始草稿", "confirm": True})
        assert late.status_code == 202 and late.json()["id"] == response.json()["id"]
        assert client.post(base + "/replies", json={"requestId": "missing-request", "text": "不同内容", "confirm": True}).status_code == 409
        assert calls == [] and "原始草稿" not in path.read_bytes().decode(errors="ignore")
    finally:
        replies.store.close()
    recovered = Replies(runner=lambda *_: calls.append(2), store_path=path)
    try:
        assert recovered.get_request("qoder:test-session", "missing-request")["source"] == "local-unreserved"
        assert calls == []
    finally:
        recovered.store.close()


def test_review_missing_and_late_submit_are_serialized(catalog, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    import threading
    catalog.refresh()
    card = catalog.records["qoder:test-session"]["card"]
    calls, barrier = [], threading.Barrier(2)
    replies = Replies(runner=lambda *_: calls.append(1) or "done", store_path=tmp_path / "race.sqlite3")
    def review():
        barrier.wait()
        try:
            return replies.review_missing(card["id"], "race-request", "原内容", "", "已检查")
        except ValueError:
            return None
    def submit():
        barrier.wait()
        return replies.submit(card, catalog.home, "原内容", "race-request")
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            first, second = pool.submit(review), pool.submit(submit)
            checked, submitted = first.result(timeout=5), second.result(timeout=5)
        assert len(replies.jobs) == 1
        if checked:
            assert submitted["id"] == checked["id"] and submitted["status"] == "reviewed"
            assert calls == []
        else:
            deadline = time.monotonic() + 2
            while replies.get(submitted["id"])["status"] == "running" and time.monotonic() < deadline:
                time.sleep(.01)
            assert calls == [1] and replies.get(submitted["id"])["status"] == "completed"
    finally:
        replies.store.close()


def test_review_missing_does_not_replace_existing_receipt_or_run_without_storage(tmp_path):
    memory = Replies()
    with pytest.raises(ValueError, match="持久保存"):
        memory.review_missing("qoder:one", "missing-request", "内容", "", "已核验")
    path = tmp_path / "existing.sqlite3"
    store = ReceiptStore(path)
    store.save({"id": "already", "sessionId": "qoder:one", "status": "completed", "answer": "", "error": "",
                "_requestId": "existing-request", "_textDigest": "digest"})
    store.close()
    replies = Replies(store_path=path)
    try:
        with pytest.raises(ValueError, match="已有回执"):
            replies.review_missing("qoder:one", "existing-request", "内容", "", "已核验")
        with pytest.raises(ValueError, match="已有回执"):
            replies.review_missing("qoder:other", "existing-request", "内容", "", "已核验")
        assert replies.get("already")["status"] == "completed" and len(replies.jobs) == 1
    finally:
        replies.store.close()


def test_review_missing_store_failure_does_not_claim_success(catalog, tmp_path, monkeypatch):
    replies = Replies(store_path=tmp_path / "review-save-failure.sqlite3")
    monkeypatch.setattr(replies.store, "save", lambda _: (_ for _ in ()).throw(sqlite3.OperationalError("disk full")))
    try:
        client = client_for(catalog, replies=replies, enable_replies=True)
        response = client.post("/api/local-sessions/qoder:test-session/reply-review-missing", json={
            "requestId": "missing-save-failure", "text": "合成内容", "model": "", "note": "已核验", "confirm": True})
        assert response.status_code == 503
        assert replies.get_request("qoder:test-session", "missing-save-failure") is None
        assert not replies.jobs
    finally:
        replies.store.close()


def test_receipt_write_failure_does_not_launch_cli(catalog, tmp_path, monkeypatch):
    calls = []
    replies = Replies(runner=lambda *args: calls.append(1), store_path=tmp_path / "receipts.sqlite3")
    def fail(_):
        raise sqlite3.OperationalError("disk full")
    monkeypatch.setattr(replies.store, "save", fail)
    try:
        client = client_for(catalog, replies=replies, enable_replies=True)
        response = client.post("/api/local-sessions/qoder:test-session/replies",
                               json={"text": "hello", "requestId": "failed-save", "confirm": True})
        assert response.status_code == 503
        assert not calls and not replies.jobs
    finally:
        replies.store.close()


def test_receipt_database_has_one_owner(tmp_path):
    path = tmp_path / "receipts.sqlite3"
    store = ReceiptStore(path)
    try:
        with pytest.raises(ValueError, match="另一看板"):
            ReceiptStore(path)
    finally:
        store.close()


def test_receipt_database_lock_crosses_processes_and_releases_on_close(tmp_path):
    path = tmp_path / "shared receipts.sqlite3"
    child = [
        sys.executable, "-X", "utf8", "-c",
        "import sys; from pathlib import Path; "
        "from newma_workflow.workflow_runtime.local_sessions.receipt_store import ReceiptStore; "
        "ReceiptStore(Path(sys.argv[1])).close()",
        str(path),
    ]
    store = ReceiptStore(path)
    try:
        result = subprocess.run(child, capture_output=True, text=True, encoding="utf-8", timeout=10)
        assert result.returncode != 0
        assert "另一看板服务使用" in result.stderr
    finally:
        store.close()
    subprocess.run(child, capture_output=True, check=True, timeout=10)


def test_opencode_same_id_shared_task_store_keeps_legacy_and_both_sources_separate(tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore

    home = tmp_path / "home"
    def scan(root, title):
        root.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(root / "opencode.db") as db:
            db.execute("CREATE TABLE IF NOT EXISTS session(id TEXT PRIMARY KEY,title,directory,time_updated,time_archived,parent_id)")
            db.execute("INSERT OR REPLACE INTO session VALUES('ses_same',?,?,1,NULL,NULL)", (title, str(tmp_path)))
        catalog = Catalog(home, process_reader=lambda: [], opencode_root=root)
        return catalog.refresh()["sessions"][0]

    red = scan(home / ".local/share/opencode", "RED")
    blue = scan(tmp_path / "blue/opencode", "BLUE")
    store = TaskStore(tmp_path / "tasks.sqlite")
    legacy = {**red, "id": "opencode:ses_same", "title": "旧记录"}
    store.sync([legacy])
    old = store.session_task(legacy["id"])
    store.apply([{"id": old["id"], "revision": old["revision"]}], "done", [legacy])
    store.sync([red])
    red_task = store.session_task(red["id"])
    assert red_task["id"] != old["id"]
    store.apply([{"id": red_task["id"], "revision": red_task["revision"]}], "done", [red])
    store.close()
    with_store = TaskStore(tmp_path / "tasks.sqlite")
    try:
        with_store.sync([blue])
        blue_task = with_store.session_task(blue["id"])
        assert blue_task["id"] not in {old["id"], red_task["id"]}
        assert blue_task["lane"] != "done"
        assert with_store.get(old["id"], [blue])["session"] is None
        with_store.sync([red])
        assert with_store.session_task(red["id"])["lane"] == "done"
        assert with_store.get(old["id"])["lane"] == "done"
        assert with_store.get(blue_task["id"], [red])["session"] is None
    finally:
        with_store.close()
