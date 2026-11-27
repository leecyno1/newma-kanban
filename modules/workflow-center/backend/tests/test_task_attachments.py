import io
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.attachments import AttachmentStore
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore

TARGETS = {"sample": {"label": "合成目录", "moduleId": "synthetic-attachment-test"}}


def test_qoder_attachment_capability_must_be_explicitly_enabled(tmp_path):
    store, gateway = TaskStore(), Gateway()
    task = store.create({"title": "合成附件任务"}, "qoder-no-attachments")
    files = AttachmentStore(tmp_path)
    item = files.put(task["id"], "sample.txt", b"SYNTHETIC_FILE")
    app = create_app(task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{"id": "qoder-native", "conversation": True, "attachments": False, "models": []}],
                     attachment_root=tmp_path)
    with TestClient(app) as client:
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        response = client.post(f"/api/local-sessions/tasks/{task['id']}/runs", json={
            "requestId": "qoder-attachment-rejected", "revision": task["revision"], "targetId": "sample",
            "adapter": "qoder-native", "attachmentIds": [item["id"]], "confirm": True})
        assert response.status_code == 409 and not gateway.created
    store.close()


class Gateway:
    def __init__(self):
        self.created = []

    async def create(self, request, **scope):
        self.created.append((request, scope))
        return await self.get("synthetic-gateway")

    async def get(self, task_id):
        return SimpleNamespace(id=task_id, status="completed", result={"answer": "合成结果"}, error=None)


def test_file_snapshots_have_task_ownership_and_explicit_text_limits(tmp_path):
    files = AttachmentStore(tmp_path / "attachments")
    record = files.put("task-a", "../context.ts", ("文" * 60001).encode())
    assert record["name"] == "context.ts" and record["truncated"] and "text" not in record
    restored = AttachmentStore(files.root)
    value = restored.resolve("task-a", [record["id"]])[0]
    assert value["kind"] == "text" and len(value["text"]) == 60000
    for task, ids in [("task-b", [record["id"]]), ("task-a", ["../../private"]), ("task-a", [record["id"]] * 2)]:
        with pytest.raises(ValueError):
            files.resolve(task, ids)
    for name, data in [("app.exe", b"binary"), ("file.txt", b"\x00secret"), ("file.txt", b"\xff\xff")]:
        with pytest.raises(ValueError):
            files.put("task-a", name, data)


def test_pdf_extracts_text_and_rejects_scans_without_fake_ocr(tmp_path):
    pytest.importorskip("pypdf")
    from pypdf import PdfWriter
    files = AttachmentStore(tmp_path)
    writer = PdfWriter(); writer.add_blank_page(100, 100)
    output = io.BytesIO(); writer.write(output)
    with pytest.raises(ValueError, match="OCR"):
        files.put("task-a", "scan.pdf", output.getvalue())


def test_restored_attachment_metadata_rejects_a_missing_content_file(tmp_path):
    store = TaskStore()
    task = store.create({"title": "synthetic restored file"}, "restored-file-task")
    files = AttachmentStore(tmp_path)
    item = files.put(task["id"], "sample.txt", b"SYNTHETIC_ATTACHMENT")
    client = TestClient(create_app(task_store=store, attachment_root=tmp_path))
    client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
    url = f"/api/local-sessions/tasks/{task['id']}/attachments/{item['id']}/metadata"
    assert client.get(url).status_code == 200
    (tmp_path / item["id"] / "content").rename(tmp_path / item["id"] / "content-away")
    assert client.get(url).status_code == 404
    with pytest.raises(ValueError):
        files.resolve(task["id"], [item["id"]])
    store.close()


@pytest.mark.parametrize("adapter", ["codex-native", "claude-native", "opencode-native", "hermes-native", "qoder-native"])
def test_upload_auth_download_and_native_run_resolve_only_owned_ids(tmp_path, adapter):
    store, gateway = TaskStore(), Gateway()
    first = store.create({"title": "合成附件任务"}, "attachment-task-a")
    second = store.create({"title": "其他任务"}, "attachment-task-b")
    app = create_app(task_store=store, run_gateway=gateway, run_targets=TARGETS,
                     run_adapters=[{"id": adapter, "conversation": True, "attachments": True, "models": []}], attachment_root=tmp_path)
    with TestClient(app) as client:
        path = f"/api/local-sessions/tasks/{first['id']}/attachments"
        assert client.post(path + "?name=example.ts", content=b"SYNTHETIC_FILE").status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        uploaded = client.post(path + "?name=example.ts", content=b"SYNTHETIC_FILE")
        assert uploaded.status_code == 201
        attachment = uploaded.json()
        assert "text" not in attachment and "path" not in attachment
        assert client.get(path + "/" + attachment["id"]).content == b"SYNTHETIC_FILE"
        assert client.get(f"/api/local-sessions/tasks/{second['id']}/attachments/{attachment['id']}").status_code == 404
        request = dict(requestId="attachment-request-a", revision=1, targetId="sample", adapter=adapter,
                       attachmentIds=[attachment["id"]], confirm=True)
        wrong = client.post(f"/api/local-sessions/tasks/{second['id']}/runs", json=request)
        assert wrong.status_code == 409 and not gateway.created
        response = client.post(f"/api/local-sessions/tasks/{first['id']}/runs", json=request)
        assert response.status_code == 202
        for _ in range(100):
            if gateway.created:
                break
            client.get(f"/api/local-sessions/tasks/{first['id']}/runs")
        assert gateway.created[0][0].input["attachments"][0]["text"] == "SYNTHETIC_FILE"
        assert client.post(f"/api/local-sessions/tasks/{first['id']}/runs", json=request).status_code == 202
        assert len(gateway.created) == 1
