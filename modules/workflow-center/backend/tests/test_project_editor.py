import os
import subprocess

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles, ProjectFileConflict
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def setup(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (root / ".gitignore").write_text("ignored.txt\n")
    (root / "entry.ts").write_text("export const value = 1;\n" + "// long document\n" * 1500)
    return root, ProjectFiles({"edit": {"workspace": root, "editable": True}, "read": {"workspace": root}}, None)


def test_full_document_save_empty_bom_crlf_and_executable_mode(tmp_path):
    root, files = setup(tmp_path)
    path = root / "entry.ts"
    document = files.document("edit", "entry.ts")
    assert len(document["text"]) > 12000 and document["editable"]
    saved = files.save("edit", "entry.ts", document["modified"], document["text"] + "// final\n")
    assert saved["text"] == path.read_text() and saved["text"].endswith("// final\n")
    path.write_bytes(b"\xef\xbb\xbfhello\r\nworld\r\n")
    path.chmod(0o755)
    document = files.document("edit", "entry.ts")
    assert document["bom"] and document["newline"] == "crlf" and document["text"] == "hello\nworld\n"
    files.save("edit", "entry.ts", document["modified"], "changed\n")
    assert path.read_bytes() == b"\xef\xbb\xbfchanged\r\n" and os.access(path, os.X_OK)
    path.write_bytes(b"")
    empty = files.document("edit", "entry.ts")
    files.save("edit", "entry.ts", empty["modified"], "first\n")
    assert path.read_text() == "first\n"


def test_external_changes_readonly_mixed_ignored_and_no_temp_leak(tmp_path, monkeypatch):
    root, files = setup(tmp_path)
    original = files.document("edit", "entry.ts")
    (root / "entry.ts").write_text("other editor\n")
    with pytest.raises(ProjectFileConflict):
        files.save("edit", "entry.ts", original["modified"], "my draft\n")
    assert (root / "entry.ts").read_text() == "other editor\n"
    with pytest.raises(PermissionError):
        files.save("read", "entry.ts", original["modified"], "not allowed")
    (root / "mixed.txt").write_bytes(b"one\r\ntwo\n")
    mixed = files.document("edit", "mixed.txt")
    assert mixed["newline"] == "mixed" and not mixed["editable"]
    with pytest.raises(ValueError, match="混合换行"):
        files.save("edit", "mixed.txt", mixed["modified"], "normalized\n")
    (root / "ignored.txt").write_text("ignored")
    with pytest.raises(ValueError):
        files.document("edit", "ignored.txt")
    doc = files.document("edit", "entry.ts")
    read = files._read
    calls = 0
    def racing(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            (root / "entry.ts").write_text("changed before replace\n")
        return read(*args, **kwargs)
    monkeypatch.setattr(files, "_read", racing)
    with pytest.raises(ProjectFileConflict):
        files.save("edit", "entry.ts", doc["modified"], "my draft\n")
    assert (root / "entry.ts").read_text() == "changed before replace\n"
    assert not list(root.glob(".desk-edit-*"))


def test_authenticated_api_explicit_save_no_agent_and_archive_denied(tmp_path):
    root, _ = setup(tmp_path)
    store = TaskStore()
    task = store.create({"title": "synthetic editor"}, "editor-task")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Opening or saving must not call an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
                     run_targets={"edit": {"workspace": root, "editable": True, "label": "Synthetic", "moduleId": "synthetic"},
                                  "read": {"workspace": root, "label": "Read only", "moduleId": "read-only"}})
    prefix = f"/api/local-sessions/tasks/{task['id']}/project-document"
    with TestClient(app) as client:
        assert client.get(prefix, params={"targetId": "edit", "path": "entry.ts"}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        document = client.get(prefix, params={"targetId": "edit", "path": "entry.ts"}).json()
        payload = {key: document[key] for key in ("targetId", "path", "modified")}
        payload["text"] = "saved explicitly\n"
        assert client.put(prefix, json=payload).status_code == 422
        payload["confirm"] = True
        assert client.put(prefix, json={**payload, "targetId": "read"}).status_code == 403
        response = client.put(prefix, json=payload)
        assert response.status_code == 200 and response.json()["text"] == (root / "entry.ts").read_text() == payload["text"]
        assert client.put(prefix, json=payload).status_code == 409
        assert client.get(prefix, params={"targetId": "edit", "path": "../other.txt"}).status_code == 422
        assert store.runs(task["id"]) == []
        store.reserve_run(task["id"], {"requestId": "editor-running-check", "revision": task["revision"], "targetId": "edit", "adapter": "synthetic", "model": ""})
        store.update_run("editor-running-check", status="running")
        blocked = client.put(prefix, json={**payload, "modified": response.json()["modified"]})
        assert blocked.status_code == 409 and "在途" in blocked.json()["detail"]
        store.update_run("editor-running-check", status="cancelled")
        store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive", [])
        assert client.put(prefix, json=payload).status_code == 409


def test_create_and_atomic_rename_preserve_bytes_mode_and_never_replace(tmp_path, monkeypatch):
    root, files = setup(tmp_path)
    created = files.create("edit", "new.py")
    assert created["text"] == "" and created["editable"] and (root / "new.py").stat().st_size == 0
    with pytest.raises(ProjectFileConflict):
        files.create("edit", "entry.ts")
    source = root / "entry.ts"
    source.write_bytes(b"\xef\xbb\xbfhello\r\n"); source.chmod(0o755)
    document = files.document("edit", "entry.ts")
    with pytest.raises(ProjectFileConflict):
        files.rename("edit", "entry.ts", document["modified"], "new.py")
    assert (root / "new.py").read_bytes() == b"" and source.read_bytes() == b"\xef\xbb\xbfhello\r\n"
    renamed = files.rename("edit", "entry.ts", document["modified"], "renamed.ts")
    assert not source.exists() and renamed["bom"] and renamed["newline"] == "crlf"
    assert (root / "renamed.ts").read_bytes() == b"\xef\xbb\xbfhello\r\n" and os.access(root / "renamed.ts", os.X_OK)
    # Native no-replace still protects a destination appearing immediately before the syscall.
    from newma_workflow.workflow_runtime.local_sessions import project_files
    original = project_files.rename_exclusive
    def race(source, target):
        target.write_text("other editor")
        return original(source, target)
    monkeypatch.setattr(project_files, "rename_exclusive", race)
    with pytest.raises(ProjectFileConflict):
        files.rename("edit", "renamed.ts", renamed["modified"], "raced.ts")
    assert (root / "raced.ts").read_text() == "other editor" and (root / "renamed.ts").exists()


def test_file_operations_reject_external_changes_readonly_hidden_ignored_and_links(tmp_path):
    root, files = setup(tmp_path)
    document = files.document("edit", "entry.ts")
    (root / "entry.ts").write_text("external edit\n")
    with pytest.raises(ProjectFileConflict):
        files.rename("edit", "entry.ts", document["modified"], "changed.ts")
    for target in ["../escape.ts", ".secret.ts", "runtime/result.ts", "missing/new.ts", "ignored.txt", "invalid.exe"]:
        with pytest.raises(ValueError):
            files.create("edit", target)
    (root / "linked").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ValueError):
        files.create("edit", "linked/outside.ts")
    with pytest.raises(PermissionError):
        files.create("read", "denied.ts")
    with pytest.raises(PermissionError):
        files.rename("read", "entry.ts", document["modified"], "denied.ts")
    assert not (tmp_path / "escape.ts").exists() and not (tmp_path / "outside.ts").exists()


def test_file_operation_api_confirmation_inflight_archive_and_unknown_readback(tmp_path, monkeypatch):
    root, _ = setup(tmp_path)
    store = TaskStore(); task = store.create({"title": "synthetic files"}, "file-ops-task")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("File operations must not invoke an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
        run_targets={"edit": {"workspace": root, "editable": True, "moduleId": "synthetic"}, "read": {"workspace": root, "moduleId": "read-only"}})
    prefix = f"/api/local-sessions/tasks/{task['id']}/project-document"
    payload = {"targetId": "edit", "path": "created.ts", "confirm": True}
    with TestClient(app) as client:
        assert client.post(prefix, json=payload).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(prefix, json={**payload, "confirm": False}).status_code == 422
        assert client.post(prefix, json={**payload, "targetId": "read"}).status_code == 403
        response = client.post(prefix, json=payload)
        assert response.status_code == 201 and response.json()["text"] == ""
        assert client.post(prefix, json=payload).status_code == 409
        rename = {**payload, "modified": response.json()["modified"], "destination": "renamed.ts"}
        assert client.post(prefix + "/rename", json={**rename, "confirm": False}).status_code == 422
        assert client.post(prefix + "/rename", json=rename).status_code == 200
        assert not (root / "created.ts").exists() and (root / "renamed.ts").is_file()
        store.reserve_run(task["id"], {"requestId": "ops-inflight", "revision": store.get(task["id"])["revision"], "targetId": "edit", "adapter": "synthetic", "model": ""})
        store.update_run("ops-inflight", status="running")
        assert client.post(prefix, json={**payload, "path": "blocked.ts"}).status_code == 409
        assert client.post(prefix + "/rename", json={**rename, "path": "renamed.ts", "destination": "blocked.ts"}).status_code == 409
        store.update_run("ops-inflight", status="cancelled")
        original = ProjectFiles.document
        def lost_readback(self, target, name):
            if name == "readback.ts":
                raise ValueError("Synthetic readback failed")
            return original(self, target, name)
        monkeypatch.setattr(ProjectFiles, "document", lost_readback)
        assert client.post(prefix, json={**payload, "path": "readback.ts"}).status_code == 503
        assert (root / "readback.ts").is_file()
        monkeypatch.setattr(ProjectFiles, "document", original)
        assert client.get(prefix, params={"targetId": "edit", "path": "readback.ts"}).status_code == 200
        assert client.post(prefix, json={**payload, "path": "readback.ts"}).status_code == 409
        store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], "archive", [])
        assert client.post(prefix, json={**payload, "path": "archived.ts"}).status_code == 409
