import hashlib
import json
import os
import sqlite3

from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


SESSION = "144167fa-1822-477c-8584-dd8ec32709c5"


def scope(tool, store, project):
    return hashlib.sha256(b"\0".join((tool.encode(), os.fsencode(store.resolve()), os.fsencode(project.resolve())))).hexdigest()


def test_claude_statusline_requires_local_connection_and_matching_unique_source(tmp_path):
    project = tmp_path / "demo project"
    store = tmp_path / ".claude/projects/demo" / f"{SESSION}.jsonl"
    store.parent.mkdir(parents=True)
    store.write_text("\n".join(json.dumps(row) for row in (
        {"type": "user", "sessionId": SESSION, "cwd": str(project), "message": {"role": "user", "content": "question"}},
        {"type": "assistant", "sessionId": SESSION, "message": {"role": "assistant", "content": [{"type": "text", "text": "answer"}]}},
    )) + "\n")
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    app = create_app(catalog=catalog, task_store=TaskStore(), replies=Replies(store_path=tmp_path / "receipts.db"))
    with TestClient(app) as client:
        url = f"/api/local-sessions/statusline/claude/{SESSION}"
        params = {"scope": scope("claude", store, project)}
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, params=params, headers={"Origin": "http://elsewhere.example"}).status_code == 403
        assert client.get(url, params={"scope": scope("claude", store, tmp_path / "other")}).status_code == 404
        page = client.get(url, params={**params, "limit": 1}).json()
        assert [message["text"] for message in page["messages"]] == ["answer"]
        prior = client.get(url, params={**params, "before": page["nextCursor"]}).json()
        assert [message["text"] for message in prior["messages"]] == ["question"]
        assert not catalog.records
        duplicate = tmp_path / ".claude/projects/duplicate" / store.name
        duplicate.parent.mkdir()
        duplicate.write_bytes(store.read_bytes())
        assert client.get(url, params=params).status_code == 404


def test_codex_statusline_uses_persistence_root_not_just_same_id_and_project(tmp_path):
    project = tmp_path / "demo"
    default = tmp_path / ".codex"
    custom = tmp_path / "other-codex"
    for root, content in [(default, "default"), (custom, "custom")]:
        path = root / "sessions" / "rollout.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text("\n".join(json.dumps(row) for row in (
            {"type": "session_meta", "payload": {"id": SESSION}},
            {"type": "event_msg", "payload": {"type": "user_message", "message": content}},
        )) + "\n")
        with sqlite3.connect(root / "state_5.sqlite") as db:
            db.execute("CREATE TABLE threads(id PRIMARY KEY,title,cwd,updated_at,source,rollout_path,archived)")
            db.execute("INSERT INTO threads VALUES (?,?,?,0,'cli',?,0)", (SESSION, content, str(project), str(path)))
    catalog = Catalog(tmp_path, codex_root=custom)
    assert catalog.statusline_history("codex", SESSION, scope("codex", default, project)) is None
    assert catalog.statusline_history("codex", SESSION, scope("codex", custom, tmp_path)) is None
    page = catalog.statusline_history("codex", SESSION, scope("codex", custom, project))
    assert [message["text"] for message in page["messages"]] == ["custom"]
    assert not catalog.records


def test_claude_statusline_uses_configured_root_with_no_fallback(tmp_path, monkeypatch):
    project = tmp_path / "demo project"
    default = tmp_path / ".claude"
    custom = tmp_path / "Claude work profile"
    transcripts = {}
    for root, content in [(default, "default history"), (custom, "custom history")]:
        path = root / "projects/demo" / f"{SESSION}.jsonl"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"type": "user", "sessionId": SESSION, "cwd": str(project),
                                    "message": {"role": "user", "content": content}}) + "\n")
        transcripts[root] = path

    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(custom))
    catalog = Catalog(process_reader=lambda: [])
    app = create_app(catalog=catalog, task_store=TaskStore(), replies=Replies(store_path=tmp_path / "receipts.db"))
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        url = f"/api/local-sessions/statusline/claude/{SESSION}"
        default_params = {"scope": scope("claude", transcripts[default], project)}
        custom_params = {"scope": scope("claude", transcripts[custom], project)}
        assert client.get(url, params=default_params).status_code == 404
        custom_result = client.get(url, params=custom_params)
        assert custom_result.status_code == 200
        assert [row["text"] for row in custom_result.json()["messages"]] == ["custom history"]
        assert not catalog.records

        # The feature selects only the status line's reader. The existing board
        # and its source operations must not be silently re-bound to a new store.
        default_rows = client.get("/api/local-sessions").json()["sessions"]
        assert [row["title"] for row in default_rows if row["tool"] == "claude"] == ["default history"]
        transcripts[custom].unlink()
        assert client.get(url, params=custom_params).status_code == 404
        assert client.get(url, params=default_params).status_code == 404
