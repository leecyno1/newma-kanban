import json
import sqlite3
from uuid import uuid4

import pytest

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.transcripts import HistoryChanged
from test_session_adoptions import fixture


def append(path, rows, mode="a"):
    with path.open(mode) as stream:
        for row in rows:
            stream.write(json.dumps(row) + "\n")


def native_rows(tool, number, *, unfinished=False):
    user, answer = str(uuid4()), str(uuid4())
    if tool == "claude":
        return [
            {"type": "user", "uuid": user, "sessionId": "original", "message": {"role": "user", "content": "USER_" + str(number)}},
            {"type": "assistant", "uuid": answer, "parentUuid": user, "sessionId": "original",
             "message": {"role": "assistant", "stop_reason": "tool_use" if unfinished else "end_turn",
                         "content": [{"type": "text", "text": "ANSWER_" + str(number)}]}}]
    rows = [{"type": "event_msg", "payload": {"type": "task_started", "turn_id": "turn-" + str(number)}},
            {"type": "event_msg", "payload": {"type": "user_message", "message": "USER_" + str(number)}},
            {"type": "event_msg", "payload": {"type": "agent_message", "message": "ANSWER_" + str(number)}}]
    if not unfinished:
        rows.append({"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-" + str(number)}})
    return rows


def prepared(tmp_path, tool="claude", *, unfinished=False):
    f = fixture(tmp_path, tool)
    f.adapters[0]["checkpointBranching"] = True
    rows = native_rows(tool, 1) + native_rows(tool, 2, unfinished=unfinished)
    append(f.path, rows, "w")
    adopted = f.adoptions.confirm(f.task["id"], f.task["revision"])
    page = f.adoptions.history(f.task["id"])
    return f, adopted, page, rows


@pytest.mark.parametrize("tool", ["claude", "codex"])
@pytest.mark.parametrize("position", ["before", "after"])
def test_source_branch_is_exact_idempotent_unstarted_and_preserves_original(tmp_path, tool, position):
    f, adopted, page, rows = prepared(tmp_path, tool)
    message = page["messages"][2 if position == "before" else 3]
    original = f.path.read_bytes()
    url = f"/api/local-sessions/tasks/{f.task['id']}"
    body = {"messageId": message["id"], "position": position, "revision": adopted["revision"], "confirm": True}
    assert f.client.post(url + "/source-branches", json={**body, "confirm": False}).status_code == 403
    assert f.client.post(url + "/source-branches", json={**body, "threadId": "forged"}).status_code == 422
    assert f.client.post(url + "/source-branches", json={**body, "revision": 999}).status_code == 409
    options = f.client.get(url + "/source-branch-options", params={"messageId": message["id"], "position": position}).json()
    assert options["supported"] and options["targetLabel"] == "合成工程"
    response = f.client.post(url + "/source-branches", json=body)
    assert response.status_code == 201, response.text
    branch = response.json()
    assert branch["source"] == "manual" and branch["lane"] == "todo" and branch["sessionId"] is None
    assert branch["description"] == ("USER_2" if position == "before" else "")
    assert f.client.post(url + "/source-branches", json=body).json() == branch
    assert f.client.get(url + "/source-branch-options", params={"messageId": message["id"], "position": position}).json()["existingTaskId"] == branch["id"]
    resolved = f.store.branch_source(branch["id"], tmp_path, f.targets, tool)
    field = ("beforeMessageId" if position == "before" else "lastMessageId") if tool == "claude" else ("beforeTurnId" if position == "before" else "lastTurnId")
    expected = rows[2 if position == "before" else 3]["uuid"] if tool == "claude" else "turn-2"
    assert resolved == {"threadId": "original", field: expected}
    assert f.path.read_bytes() == original and not f.store.runs()
    assert f.store.get(f.task["id"])["nativeSource"] == adopted["nativeSource"]
    with pytest.raises(ValueError, match="工程范围"):
        f.store.branch_source(branch["id"], tmp_path / "other", f.targets, tool)
    f.client.headers.pop("X-Local-Session-Token")
    assert f.client.post(url + "/source-branches", json=body).status_code == 401
    f.store.close()


@pytest.mark.parametrize("tool", ["claude", "codex"])
def test_fixed_boundary_excludes_appended_native_messages_and_owner_changes(tmp_path, tool):
    f, adopted, page, rows = prepared(tmp_path, tool)
    append(f.path, native_rows(tool, 3))
    newest = f.catalog.messages(f.row["id"])["messages"][-1]
    with pytest.raises(ValueError, match="接入前"):
        f.adoptions.history_branch_options(f.task["id"], newest["id"], "after")
    f.row["ownerDetected"] = True
    with pytest.raises(ValueError, match="占用"):
        f.adoptions.branch_history(f.task["id"], page["messages"][0]["id"], "before", adopted["revision"])
    assert len(f.store.list(view="all")) == 1
    f.store.close()


@pytest.mark.parametrize("tool", ["claude", "codex"])
def test_incomplete_or_tool_intermediate_reply_is_not_a_final_boundary(tmp_path, tool):
    f, adopted, page, rows = prepared(tmp_path, tool, unfinished=True)
    with pytest.raises(ValueError):
        f.adoptions.history_branch_options(f.task["id"], page["messages"][-1]["id"], "after")
    f.store.close()


def test_codex_mid_turn_followup_cannot_masquerade_as_exact_fork(tmp_path):
    f = fixture(tmp_path, "codex")
    rows = native_rows("codex", 1)
    rows[2:2] = [{"type": "event_msg", "payload": {"type": "user_message", "message": "MID_TURN"}}]
    append(f.path, rows, "w")
    f.adoptions.confirm(f.task["id"], 1)
    middle = f.adoptions.history(f.task["id"])["messages"][1]
    with pytest.raises(ValueError, match="轮中消息"):
        f.adoptions.history_branch_options(f.task["id"], middle["id"], "before")
    f.store.close()


def test_claude_hidden_records_and_changed_history_are_not_forkable(tmp_path):
    f, adopted, page, rows = prepared(tmp_path)
    with pytest.raises(ValueError):
        f.adoptions.history_branch_options(f.task["id"], "line:1", "before")
    hidden = {**rows[0], "isMeta": True}
    append(f.path, [hidden], "w")
    with pytest.raises(HistoryChanged):
        f.adoptions.history_branch_options(f.task["id"], page["messages"][0]["id"], "before")
    f.store.close()


def test_codex_database_uses_declared_first_user_and_final_reply_not_text_matching(tmp_path):
    path = tmp_path / "history.sqlite3"
    with sqlite3.connect(path) as db:
        db.executescript("CREATE TABLE thread_items(thread_id,turn_id,item_id,rollout_ordinal,created_at_ms,item_json,item_type);"
                        "CREATE TABLE thread_turns(thread_id,turn_id,status,first_user_item_id,final_agent_item_id);")
        db.execute("INSERT INTO thread_turns VALUES('native','turn','completed','u','a')")
        for ordinal, identity, kind, item in [
            (1, "u", "userMessage", {"content": [{"type": "text", "text": "same"}]}),
            (2, "mid", "agentMessage", {"text": "same"}),
            (3, "a", "agentMessage", {"text": "same"})]:
            db.execute("INSERT INTO thread_items VALUES('native','turn',?,?,?,?,?)",
                       (identity, ordinal, 0, json.dumps({**item, "type": kind}), kind))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card("codex", "native", "synthetic", str(tmp_path), 0)
    catalog.records["codex:native"]["history"] = path
    boundary = catalog.history_boundary("codex:native")
    page = catalog.messages("codex:native", before=boundary)
    first, middle, last = page["messages"]
    assert catalog.history_checkpoint("codex:native", boundary, first["id"], "before")["beforeTurnId"] == "turn"
    assert catalog.history_checkpoint("codex:native", boundary, last["id"], "after")["lastTurnId"] == "turn"
    with pytest.raises(ValueError, match="轮中消息"):
        catalog.history_checkpoint("codex:native", boundary, middle["id"], "after")
    with pytest.raises(ValueError):
        catalog.history_checkpoint("codex:native", boundary, "codex:999", "after")
