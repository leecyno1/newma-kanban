import subprocess

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore

PDF = b"%PDF-1.4\n% synthetic test document\n%%EOF\n"
PPTX = b"PK\x03\x04synthetic office output"


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (root / ".gitignore").write_text("ignored/\n")
    (root / "报告.pdf").write_bytes(PDF)
    (root / "slides.pptx").write_bytes(PPTX)
    (root / "fake.pdf").write_text("<html>not a PDF</html>")
    (root / "ignored").mkdir()
    (root / "ignored" / "private.pdf").write_bytes(PDF)
    (root / ".private").mkdir()
    (root / ".private" / "private.pdf").write_bytes(PDF)
    (tmp_path / "outside.pdf").write_bytes(PDF)
    (root / "linked.pdf").symlink_to(tmp_path / "outside.pdf")
    return root


def test_project_artifacts_are_scoped_and_type_checked(project, tmp_path):
    files = ProjectFiles({"sample": {"workspace": project}}, None)
    for reference in ("报告.pdf", str(project / "报告.pdf"), (project / "报告.pdf").as_uri()):
        assert files.artifact("sample", reference) == (PDF, "application/pdf")
    assert files.artifact("sample", "slides.pptx") == (PPTX, "application/vnd.openxmlformats-officedocument.presentationml.presentation")
    for reference in ("fake.pdf", "ignored/private.pdf", ".private/private.pdf", "linked.pdf", "../outside.pdf",
                      str(tmp_path / "outside.pdf"), "https://host/report.pdf", "file://remote/report.pdf"):
        with pytest.raises(ValueError):
            files.artifact("sample", reference)
    with (project / "large.pdf").open("wb") as stream:
        stream.write(PDF)
        stream.truncate(50 * 1024 * 1024 + 1)
    with pytest.raises(ValueError, match="50MB"):
        files.artifact("sample", "large.pdf")


def test_project_artifact_api_keeps_task_run_and_source_project_scope(project, tmp_path):
    session = {"id": "artifact-session", "tool": "codex", "title": "原会话", "cwd": str(project), "status": "idle"}

    class Catalog:
        def refresh(self):
            return {"sessions": [session]}

    store = TaskStore()
    task = store.create({"title": "成果"}, "artifact-task")
    other = store.create({"title": "其他"}, "other-task")
    for card, run_id in ((task, "artifact-run"), (other, "other-run")):
        store.reserve_run(card["id"], {"requestId": run_id, "revision": card["revision"], "targetId": "sample", "adapter": "codex-native"})
        store.update_run(run_id, status="completed")
    store.sync([session])
    imported = next(card for card in store.list() if card.get("sessionId"))
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": project, "label": "原工程"}}, attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/project-artifact"
        params = {"reference": "报告.pdf", "runId": "artifact-run"}
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        response = client.get(url, params=params)
        assert response.status_code == 200 and response.content == PDF
        assert response.headers["content-type"] == "application/pdf"
        assert "attachment" in response.headers["content-disposition"]
        assert "no-store" in response.headers["cache-control"]
        assert "sandbox" in response.headers["content-security-policy"]
        assert client.get(url, params={**params, "runId": "other-run"}).status_code == 409
        assert client.get(url, params={**params, "expectedTargetId": "wrong"}).status_code == 409
        assert client.get(url, params={**params, "reference": "../outside.pdf"}).status_code == 422
        source_url = url.replace(task["id"], imported["id"])
        assert client.get(source_url, params={"reference": "报告.pdf"}).content == PDF
        session["cwd"] = str(tmp_path / "unconfigured")
        assert client.get(source_url, params={"reference": "报告.pdf"}).status_code == 409
