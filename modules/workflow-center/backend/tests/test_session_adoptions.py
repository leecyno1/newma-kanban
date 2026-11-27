import asyncio
import json
import sqlite3
import time
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.adoptions import NativeAdoptions
from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.workflow_runtime.local_sessions.transcripts import decode, encode


def fixture(tmp_path, tool="claude"):
    path = tmp_path / "original.jsonl"
    def message(text):
        return ({"type": "event_msg", "payload": {"type": "user_message", "message": text}}
                if tool == "codex" else {"message": {"role": "user", "content": text}})
    path.write_text("".join(json.dumps(message(str(i))) + "\n" for i in range(75)))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    row = catalog.card(tool, "original", "原会话", str(tmp_path), 0, path=path)
    row.update(ownerDetected=False, status="unknown", replySupported=True)
    snapshot = {"sessions": [row], "processError": False, "providers": []}
    catalog.refresh = lambda: snapshot
    store = TaskStore(tmp_path / "tasks.sqlite3")
    store.sync([row])
    task = store.list()[0]
    targets = {"project": {"workspace": str(tmp_path), "moduleId": "test", "label": "合成工程"}}
    replies = Replies(runner=lambda *_: pytest.fail("must not start a simplified reply"))
    adoptions = NativeAdoptions(store, catalog, replies, targets, tools={"codex", "claude", "qoder"}, source_validators={"qoder": lambda *_: None})
    adapters = [{"id": tool + "-native", "conversation": True}]
    app = create_app(catalog=catalog, replies=replies, task_store=store, run_gateway=SimpleNamespace(),
        run_targets=targets, run_adapters=adapters, native_adoptions=adoptions, enable_replies=True,
        attachment_root=tmp_path / "attachments")
    client = TestClient(app)
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    return SimpleNamespace(**locals())


@pytest.mark.parametrize("tool", ["codex", "claude", "qoder"])
def test_adopt_same_card_preserves_history_and_no_implicit_execution(tmp_path, tool):
    f = fixture(tmp_path, tool)
    url = f"/api/local-sessions/tasks/{f.task['id']}"
    assert f.client.get(url + "/adoption-options").json()["supported"]
    body = {"revision": f.task["revision"], "confirm": True}
    assert f.client.post(url + "/adoption", json={"revision": 1}).status_code == 403
    assert f.client.post(url + "/adoption", json={**body, "threadId": "forged"}).status_code == 422
    assert f.client.post(url + "/adoption", json={**body, "revision": 99}).status_code == 409
    response = f.client.post(url + "/adoption", json=body)
    assert response.status_code == 200
    adopted = response.json()
    assert adopted["id"] == f.task["id"] and adopted["sessionId"] == f.row["id"]
    assert adopted["source"] == "session" and adopted["nativeSource"]["threadId"] == "original"
    assert len(f.store.list(view="all")) == 1 and not f.store.runs()
    with f.path.open("a") as stream:
        stream.write(json.dumps(f.message("new-native-turn")) + "\n")
    again = f.client.post(url + "/adoption", json=body).json()
    assert again["nativeSource"] == adopted["nativeSource"] and again["revision"] == adopted["revision"]
    cursor, messages = None, []
    while True:
        page = f.client.get(url + "/source-history", params={"limit": 17, **({"before": cursor} if cursor else {})}).json()
        messages = page["messages"] + messages
        cursor = page["nextCursor"]
        if not cursor:
            break
    assert [m["text"] for m in messages] == [str(i) for i in range(75)]
    assert f.catalog.messages(f.row["id"])["messages"][-1]["text"] == "new-native-turn"
    assert f.client.post(f"/api/local-sessions/{f.row['id']}/replies", json={"text": "wrong path", "requestId": "direct-reply-123", "confirm": True}).status_code == 409
    assert not f.client.get("/api/local-sessions").json()["sessions"][0]["replySupported"]
    f.client.headers.pop("X-Local-Session-Token")
    assert f.client.post(url + "/adoption", json=body).status_code == 401
    f.store.close()
    reopened = TaskStore(tmp_path / "tasks.sqlite3")
    assert reopened.get(f.task["id"])["nativeSource"] == adopted["nativeSource"]
    reopened.close()


@pytest.mark.parametrize("problem", ["owner", "active", "running", "attention", "process", "provider", "missing", "workspace", "reply"])
def test_adoption_rechecks_live_state_before_any_binding(tmp_path, problem):
    f = fixture(tmp_path)
    assert f.adoptions.options(f.task["id"])["supported"]
    if problem == "owner": f.row["ownerDetected"] = True
    if problem == "active": f.row["active"] = True
    if problem in {"running", "attention"}: f.row["status"] = problem
    if problem == "process": f.snapshot["processError"] = True
    if problem == "provider": f.snapshot["providers"] = [{"id": "claude", "error": "unavailable"}]
    if problem == "missing": f.snapshot["sessions"] = []
    if problem == "workspace": f.row["cwd"] = str(tmp_path / "elsewhere")
    if problem == "reply": f.replies.latest_by_session = lambda: {f.row["id"]: {"status": "unconfirmed"}}
    with pytest.raises(ValueError):
        f.adoptions.confirm(f.task["id"], f.task["revision"])
    assert not f.store.get(f.task["id"]).get("nativeSource") and not f.store.runs()
    f.store.close()


def test_failed_codex_turn_can_be_adopted_only_when_source_is_unowned(tmp_path):
    f = fixture(tmp_path, "codex")
    f.row.update(status="attention", lastTurnStatus="failed")
    url = f"/api/local-sessions/tasks/{f.task['id']}"
    assert f.client.get(url + "/adoption-options").json()["supported"]
    for blocked in ({"ownerDetected": True}, {"active": True}):
        f.row.update(blocked)
        response = f.client.post(url + "/adoption", json={"revision": 1, "confirm": True})
        assert response.status_code == 409 and not f.store.get(f.task["id"]).get("nativeSource")
        f.row.update(ownerDetected=False, active=False)
    response = f.client.post(url + "/adoption", json={"revision": 1, "confirm": True})
    assert response.status_code == 200 and response.json()["nativeSource"]["threadId"] == "original"
    assert not f.store.runs()
    f.row["ownerDetected"] = True
    with pytest.raises(ValueError, match="占用"):
        f.adoptions.resolve(f.task["id"], tmp_path, "codex")
    f.store.close()


def test_adopted_codex_cannot_resume_a_different_profile_with_the_same_thread_id(tmp_path):
    f = fixture(tmp_path, "codex")
    adopted = f.adoptions.confirm(f.task["id"], 1)
    assert f.adoptions.resolve(adopted["id"], tmp_path, "codex") == "original"
    other = tmp_path / "other-profile.jsonl"
    other.write_text(json.dumps(f.message("不同配置中的同名线程")) + "\n")
    f.catalog.records[f.row["id"]]["path"] = other
    assert not f.adoptions.options(adopted["id"])["supported"]
    with pytest.raises(ValueError, match="原历史"):
        f.adoptions.resolve(adopted["id"], tmp_path, "codex")
    assert not f.store.runs()
    f.store.close()


def test_failed_codex_sqlite_history_through_adoption_and_resume_recheck(tmp_path):
    f = fixture(tmp_path, "codex")
    root = tmp_path / ".codex"
    sessions = root / "sessions"
    sessions.mkdir(parents=True)
    path = sessions / "original.jsonl"
    path.write_text(json.dumps(f.message("earlier")) + "\n")
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads(id,title,cwd,updated_at,source,model_provider,rollout_path,archived)")
        db.execute("INSERT INTO threads VALUES('original','Task',?,1,'cli','test',?,0)", (str(tmp_path), str(path)))
    history = root / "thread_history_1.sqlite"
    with sqlite3.connect(history) as db:
        db.execute("CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal)")
        db.execute("CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,created_at_ms,rollout_ordinal)")
        db.execute("INSERT INTO thread_turns VALUES('original','first','failed',1)")
        db.execute("INSERT INTO thread_items VALUES('original','first','agentMessage',?,?,1)",
                   (json.dumps({"type": "agentMessage", "text": "failed result"}), 0))
    f.catalog.refresh = Catalog.refresh.__get__(f.catalog)
    url = f"/api/local-sessions/tasks/{f.task['id']}"
    assert f.client.get(url + "/adoption-options").json()["supported"]
    adopted = f.client.post(url + "/adoption", json={"revision": 1, "confirm": True})
    assert adopted.status_code == 200 and not f.store.runs()
    assert f.adoptions.resolve(f.task["id"], tmp_path, "codex") == "original"
    with sqlite3.connect(history) as db:
        db.execute("INSERT INTO thread_turns VALUES('original','second','inProgress',2)")
        db.execute("INSERT INTO thread_items VALUES('original','second','agentMessage',?,?,2)",
                   (json.dumps({"type": "agentMessage", "text": "running"}), time.time() * 1000))
    with pytest.raises(ValueError, match="占用"):
        f.adoptions.resolve(f.task["id"], tmp_path, "codex")
    assert not f.store.runs()
    f.store.close()


def test_each_resume_rechecks_source_and_rejects_changed_binding(tmp_path):
    f = fixture(tmp_path)
    adopted = f.adoptions.confirm(f.task["id"], 1)
    assert f.adoptions.resolve(adopted["id"], tmp_path, "claude") == "original"
    f.row["ownerDetected"] = True
    with pytest.raises(ValueError, match="占用"):
        f.adoptions.resolve(adopted["id"], tmp_path, "claude")
    f.row["ownerDetected"] = False
    with pytest.raises(ValueError, match="原工程"):
        f.adoptions.resolve(adopted["id"], tmp_path / "other", "claude")
    with pytest.raises(ValueError, match="原工程"):
        f.adoptions.resolve(adopted["id"], tmp_path, "codex")
    f.row["nativeId"] = "changed"
    with pytest.raises(ValueError, match="身份已变化"):
        f.adoptions.resolve(adopted["id"], tmp_path, "claude")
    f.store.close()


def test_qoder_adoption_requires_source_validation_and_rechecks_before_resume(tmp_path):
    f = fixture(tmp_path, 'qoder')
    unchecked = NativeAdoptions(f.store, f.catalog, f.replies, f.targets, tools={'qoder'})
    assert not unchecked.options(f.task['id'])['supported']
    calls = []
    def validate(workspace, session_id):
        calls.append((workspace, session_id))
        if len(calls) > 2: raise ValueError('Qoder 原会话记录已变化')
    f.adoptions.source_validators['qoder'] = validate
    assert f.adoptions.options(f.task['id'])['supported']
    adopted = f.adoptions.confirm(f.task['id'], 1)
    with pytest.raises(ValueError, match='已变化'):
        f.adoptions.resolve(adopted['id'], tmp_path, 'qoder')
    assert len(calls) == 3 and not f.store.runs()
    f.store.close()


def test_adopted_progress_has_one_owner_and_cannot_use_another_agent(tmp_path):
    f = fixture(tmp_path)
    adopted = f.adoptions.confirm(f.task["id"], 1)
    request = dict(requestId="adopted-run-123", revision=adopted["revision"], targetId="project", adapter="claude-native", text="continue")
    for update in ({"targetId": "other"}, {"adapter": "codex-native"}):
        with pytest.raises(ValueError, match="原工程"):
            f.store.reserve_run(adopted["id"], {**request, **update})
    run, _ = f.store.reserve_run(adopted["id"], request)
    f.store.update_run(run["id"], status="completed", nativeThreadId="original")
    f.store.apply([{"id": adopted["id"], "revision": f.store.get(adopted["id"])["revision"]}], "done")
    f.row.update(title="native generated title", model="old-model", status="running")
    f.store.sync([f.row])
    current = f.store.get(adopted["id"])
    assert current["title"] == adopted["title"] and current["lane"] == "done"
    assert not f.store.owned_native_threads()  # Keep the original catalog row, not a second card.
    assert len(f.store.list(view="all")) == 1
    f.store.close()


def test_native_run_needs_resolver_and_explicit_new_text(tmp_path):
    async def check():
        f = fixture(tmp_path)
        adopted = f.adoptions.confirm(f.task["id"], 1)
        request = dict(requestId="adopted-run-123", revision=adopted["revision"], targetId="project", adapter="claude-native", text="continue", model="chosen")
        runs = BoardRuns(f.store, SimpleNamespace(), f.targets, f.adapters)
        with pytest.raises(ValueError, match="未启用"):
            await runs.start(adopted["id"], request)
        runs.source_validator = f.adoptions.validate_run
        with pytest.raises(ValueError, match="接续"):
            await runs.start(adopted["id"], {**request, "text": ""})
        captured = []
        class Gateway:
            async def create(self, payload, **_):
                assert f.adoptions.resolve(payload.input["conversationId"], tmp_path, "claude") == "original"
                captured.append(payload)
                return SimpleNamespace(id="gateway-run")
            async def get(self, _):
                return SimpleNamespace(id="gateway-run", status="completed", result={"answer": "done"}, error="")
            async def list_events(self, _):
                return [SimpleNamespace(data={"kind": "thread", "threadId": "original"})]
        runs.gateway = Gateway()
        run = await runs.start(adopted["id"], request)
        for _ in range(100):
            if f.store.run(run["id"])["status"] == "completed": break
            await asyncio.sleep(.001)
        assert f.store.run(run["id"])["status"] == "completed"
        assert captured[0].input == {"conversationId": adopted["id"]}
        assert captured[0].prompt == "continue" and captured[0].model == "chosen"
        f.row["ownerDetected"] = True
        assert (await runs.start(adopted["id"], request))["id"] == run["id"]  # receipt only
        with pytest.raises(ValueError, match="占用"):
            await runs.start(adopted["id"], {**request, "requestId": "second-run-123", "revision": f.store.get(adopted["id"])["revision"]})
        assert len(captured) == 1
        await runs.close()
        f.store.close()
    asyncio.run(check())


def test_source_history_rejects_a_cursor_beyond_the_adoption_boundary(tmp_path):
    f = fixture(tmp_path)
    adopted = f.adoptions.confirm(f.task["id"], 1)
    cursor = decode(adopted["nativeSource"]["historyBoundary"], f.row["id"])
    with f.path.open("a") as stream:
        stream.write(json.dumps(f.message("new")) + "\n")
    cursor["position"] = f.path.stat().st_size
    with pytest.raises(ValueError, match="接入边界"):
        f.adoptions.history(adopted["id"], before=encode(cursor))
    f.store.close()


def test_default_service_does_not_enable_adoption(tmp_path):
    client = TestClient(create_app())
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    assert not client.get("/api/local-sessions/tasks/anything/adoption-options").json()["supported"]
    assert client.post("/api/local-sessions/tasks/anything/adoption", json={"revision": 1, "confirm": True}).status_code == 403


def test_adopted_file_access_is_pinned_to_original_project(tmp_path):
    f = fixture(tmp_path)
    f.adoptions.confirm(f.task["id"], 1)
    url = f"/api/local-sessions/tasks/{f.task['id']}"
    assert f.client.get(url + "/project-files", params={"targetId": "project"}).status_code == 200
    assert f.client.get(url + "/project-files", params={"targetId": "other"}).status_code == 403
    assert f.client.put(url + "/project-document", json={"targetId": "other", "path": "example.txt", "modified": "old", "text": "not allowed", "confirm": True}).status_code == 403
    assert not (tmp_path / "example.txt").exists()
    f.store.close()


def test_fixed_file_boundary_survives_reader_restart(tmp_path):
    f = fixture(tmp_path)
    f.catalog.messages(f.row["id"])
    f.path.write_text(json.dumps(f.message("rewritten-before-adoption")) + "\n")
    f.catalog.messages(f.row["id"])  # Advance the old reader's cache generation.
    adopted = f.adoptions.confirm(f.task["id"], 1)
    with f.path.open("a") as stream:
        stream.write(json.dumps(f.message("after-adoption")) + "\n")
    from newma_workflow.workflow_runtime.local_sessions.transcripts import TranscriptReader
    f.catalog._transcripts = TranscriptReader()
    assert [m["text"] for m in f.adoptions.history(adopted["id"])["messages"]] == ["rewritten-before-adoption"]
    f.store.close()
