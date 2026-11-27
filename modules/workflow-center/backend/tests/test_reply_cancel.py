import subprocess
import sys
import time

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.reply_process import ReplyProcess, ReplyStopped
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def test_cancel_stops_only_owned_child_preserves_preview_and_is_idempotent(monkeypatch, tmp_path):
    real_spawn = subprocess.Popen
    children = []
    script = "import sys,time; sys.stdin.read(); print('{\"type\":\"thread.started\",\"thread_id\":\"owned\"}',flush=True); print('{\"type\":\"item.updated\",\"item\":{\"id\":\"a\",\"type\":\"agent_message\",\"text\":\"partial answer\"}}',flush=True); time.sleep(30)"
    def spawn(_command, **kwargs):
        child = real_spawn([sys.executable, "-u", "-c", script], **kwargs)
        children.append(child)
        return child
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.subprocess.Popen", spawn)
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.executable", lambda *args: "/synthetic")
    replies = Replies(store_path=tmp_path / "receipts.db")
    card = {"id": "codex:owned", "tool": "codex", "nativeId": "owned", "cwd": str(tmp_path)}
    job = replies.submit(card, tmp_path, "synthetic request", "request-owned")
    try:
        deadline = time.monotonic() + 3
        while not replies.get(job["id"])["answer"] and time.monotonic() < deadline:
            time.sleep(0.01)
        assert replies.get(job["id"])["answer"] == "partial answer"
        assert replies.get(job["id"])["canStop"] is True
        requested = replies.cancel(job["id"])
        assert requested["status"] == "running" and requested["stopRequested"] is True
        assert requested["canStop"] is False
        while replies.get(job["id"])["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.01)
        stopped = replies.get(job["id"])
        assert stopped["status"] == "cancelled" and stopped["answer"] == "partial answer"
        assert children[0].poll() is not None and not replies.controls
        assert replies.cancel(job["id"]) == stopped
        assert replies.submit(card, tmp_path, "synthetic request", "request-owned")["status"] == "cancelled"
        assert len(children) == 1
        saved = replies.store.load()[0]
        assert saved["status"] == "cancelled" and saved["answer"] == ""
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=3)
        replies.store.close()


def test_cancel_before_start_never_launches_and_completed_process_is_not_signalled(monkeypatch):
    control = ReplyProcess()
    control.stop()
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.subprocess.Popen", lambda *a, **k: pytest.fail("must not launch"))
    with pytest.raises(ReplyStopped):
        Replies._run({}, "/synthetic", "text", control=control)
    class Finished:
        returncode = 0
        def poll(self):
            return 0
        def terminate(self):
            pytest.fail("must not signal an exited process")
    finished = ReplyProcess()
    finished.attach(Finished()); finished.stop(); finished.check_exit()
    assert not finished.signalled


def test_stop_endpoint_requires_token_confirmation_and_owned_control():
    replies = Replies()
    replies.jobs["foreign"] = {"id": "foreign", "sessionId": "codex:source", "status": "running", "mode": "steer", "answer": "", "error": ""}
    replies.jobs["done"] = {**replies.jobs["foreign"], "id": "done", "status": "completed"}
    with TestClient(create_app(replies=replies, enable_replies=True)) as client:
        endpoint = "/api/local-sessions-replies/foreign/cancel"
        assert client.post(endpoint, json={"confirm": True}).status_code == 401
        token = client.get("/api/local-session-connection").json()["token"]
        client.headers["X-Local-Session-Token"] = token
        assert client.post(endpoint, json={"confirm": False}).status_code == 403
        assert client.post(endpoint, json={"confirm": True}).status_code == 409
        assert client.post("/api/local-sessions-replies/missing/cancel", json={"confirm": True}).status_code == 404
        result = client.post("/api/local-sessions-replies/done/cancel", json={"confirm": True})
        assert result.status_code == 200 and result.json()["status"] == "completed"
        assert replies.get("foreign")["canStop"] is False
        assert "stopRequested" not in replies.get("foreign")


def test_cancelled_source_returns_to_incomplete_without_overwriting_manual_completion():
    store = TaskStore()
    source = {"id": "codex:original", "title": "original", "tool": "codex", "status": "idle", "lastReply": {"id": "r1", "status": "running"}}
    try:
        store.sync([source]); assert store.list([source])[0]["lane"] == "running"
        source["lastReply"]["status"] = "cancelled"
        store.sync([source]); assert store.list([source])[0]["lane"] == "incomplete"
        task = store.list([source])[0]
        # Use the same store operation as the UI, then verify scans preserve it.
        store.apply([{"id": task["id"], "revision": task["revision"]}], "done", [source])
        store.sync([source]); assert store.list([source])[0]["lane"] == "done"
        source["lastReply"] = {"id": "r2", "status": "cancelled"}
        store.sync([source]); assert store.list([source])[0]["lane"] == "incomplete"
    finally:
        store.close()
