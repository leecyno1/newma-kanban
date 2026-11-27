import subprocess

from fastapi.testclient import TestClient
import pytest

from newma_workflow.workflow_runtime.local_sessions.project_changes import ProjectChanges
from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True).stdout


@pytest.fixture
def project(tmp_path):
    root = tmp_path / "sample"
    root.mkdir()
    git(root, "init", "-q")
    git(root, "config", "user.name", "Synthetic Test")
    git(root, "config", "user.email", "synthetic@example.invalid")
    (root / "src").mkdir()
    for name in ("entry.ts", "removed.ts", "before.ts"):
        (root / "src" / name).write_text("const value = 'before';\n")
    (root / ".gitignore").write_text("ignored/\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "synthetic baseline")
    return root


def changes(root):
    return ProjectChanges(ProjectFiles({"sample": {"workspace": root}}, None))


@pytest.mark.parametrize("editable", [False, True])
def test_source_reads_recheck_original_project_and_advertise_only_configured_git_writes(project, tmp_path, editable):
    path = project / "src/entry.ts"
    path.write_text("const value = 'staged';\n")
    git(project, "add", "src/entry.ts")
    path.write_text("const value = 'working';\n")
    session = {"id": "source", "tool": "codex", "title": "原会话", "cwd": str(project), "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session]}
    store = TaskStore()
    store.sync([session])
    task = store.list()[0]
    manual = store.create({"title": "manual"}, "manual")
    other = tmp_path / "other"
    other.mkdir()
    git(other, "init", "-q")
    (other / "entry.ts").write_text("OTHER_PROJECT\n")
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": project, "editable": editable}, "other": {"workspace": other}}, attachment_root=tmp_path / "attachments")
    prefix = f"/api/local-sessions/tasks/{task['id']}"
    index_before = (project / ".git/index").read_bytes()
    with TestClient(app) as client:
        assert client.get(prefix + "/source-project-changes").status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        result = client.get(prefix + "/source-project-changes", params={"targetId": "untrusted", "q": "entry", "status": "staged"})
        assert result.status_code == 200 and result.json()["targetId"] == "sample"
        assert result.json()["total"] == 1
        assert result.json()["indexWritable"] is editable and result.json()["commitsSupported"] is editable
        params = {"expectedTargetId": "sample", "path": "src/entry.ts", "stage": "staged"}
        patch = client.get(prefix + "/source-project-change", params=params).json()
        assert "+const value = 'staged';" in patch["diff"] and patch["indexAction"] == ("unstage" if editable else None)
        assert client.get(prefix + "/source-project-change", params={**params, "stage": "unstaged"}).json()["indexAction"] == ("stage" if editable else None)
        assert client.get(prefix + "/source-project-change", params={**params, "expectedTargetId": "wrong"}).status_code == 409
        assert client.get(prefix + "/project-changes", params={"targetId": "sample"}).status_code == 409
        assert client.get(prefix.replace(task["id"], manual["id"]) + "/source-project-changes").status_code == 409
        session["cwd"] = str(other)
        assert client.get(prefix + "/source-project-change", params=params).status_code == 409
        assert client.get(prefix + "/source-project-changes").json()["targetId"] == "other"
        assert "+OTHER_PROJECT" in client.get(prefix + "/source-project-change", params={"expectedTargetId": "other", "path": "entry.ts"}).json()["diff"]
        session["cwd"] = str(tmp_path / "unconfigured")
        assert client.get(prefix + "/source-project-changes").status_code == 409
        assert client.get(prefix + "/source-project-change", params=params).status_code == 409
    assert (project / ".git/index").read_bytes() == index_before
    assert path.read_text() == "const value = 'working';\n"
    assert store.runs() == []


def test_staged_and_unstaged_are_separate_and_never_attributed_to_the_run(project):
    path = project / "src/entry.ts"
    path.write_text("const value = 'staged';\n")
    git(project, "add", "src/entry.ts")
    path.write_text("const value = 'working';\n")
    index_before = (project / ".git/index").read_bytes()
    view = changes(project)
    result = view.list("sample")
    assert result["attribution"] == "workspace-not-run" and not result["hasMore"]
    assert result["files"][0]["path"] == "src/entry.ts"
    assert result["files"][0]["staged"] and result["files"][0]["unstaged"]
    assert "-const value = 'before';" in view.diff("sample", "src/entry.ts", "staged")["diff"]
    assert "+const value = 'staged';" in view.diff("sample", "src/entry.ts", "staged")["diff"]
    assert "-const value = 'staged';" in view.diff("sample", "src/entry.ts", "unstaged")["diff"]
    assert "+const value = 'working';" in view.diff("sample", "src/entry.ts", "unstaged")["diff"]
    assert (project / ".git/index").read_bytes() == index_before
    assert path.read_text() == "const value = 'working';\n"


def test_rename_delete_new_binary_and_missing_newline(project):
    git(project, "mv", "src/before.ts", "src/after.ts")
    (project / "src/removed.ts").unlink()
    (project / "src/new file.ts").write_text("new line without newline")
    (project / "src/binary.txt").write_bytes(b"\x00binary")
    view = changes(project)
    rows = {row["path"]: row for row in view.list("sample")["files"]}
    assert rows["src/after.ts"]["originalPath"] == "src/before.ts"
    assert "rename from src/before.ts" in view.diff("sample", "src/after.ts", "staged")["diff"]
    assert "-const value = 'before';" in view.diff("sample", "src/removed.ts", "unstaged")["diff"]
    patch = view.diff("sample", "src/new file.ts", "unstaged")
    assert "+new line without newline\n\\ No newline at end of file\n" in patch["diff"]
    assert view.diff("sample", "src/binary.txt", "unstaged")["binary"]
    with pytest.raises(ValueError, match="状态已变化"):
        view.diff("sample", "src/new file.ts", "staged")


def test_subdirectory_scope_literal_paths_and_excluded_files(project, tmp_path):
    (project / "outside.ts").write_text("OUTSIDE_SCOPE")
    (project / "src/entry.ts").write_text("INNER")
    (project / "src/:(glob)*.ts").write_text("LITERAL")
    (project / "src/.env").write_text("SYNTHETIC_SECRET")
    (project / "src/credentials.json").write_text("SYNTHETIC_SECRET")
    (project / "ignored").mkdir()
    (project / "ignored/hide.ts").write_text("IGNORED")
    (tmp_path / "outside.ts").write_text("OUTSIDE_LINK")
    (project / "src/link.ts").symlink_to(tmp_path / "outside.ts")
    view = changes(project / "src")
    rows = view.list("sample")["files"]
    assert {row["path"] for row in rows} == {"entry.ts", ":(glob)*.ts"}
    assert "INNER" in view.diff("sample", "entry.ts", "unstaged")["diff"]
    assert "outside.ts" not in view.diff("sample", "entry.ts", "unstaged")["diff"]
    assert "+LITERAL" in view.diff("sample", ":(glob)*.ts", "unstaged")["diff"]
    for name in ("../outside.ts", "link.ts", ".env", "credentials.json"):
        with pytest.raises(ValueError):
            view.diff("sample", name, "unstaged")


def test_git_custom_filters_and_external_diff_programs_are_not_executed(project):
    marker = project / "SHOULD_NOT_EXIST"
    git(project, "config", "filter.synthetic.clean", f"sh -c 'touch {marker}; cat'")
    git(project, "config", "filter.synthetic.process", f"sh -c 'touch {marker}; exit 1'")
    git(project, "config", "filter.synthetic.required", "true")
    git(project, "config", "diff.external", f"touch {marker}")
    (project / ".gitattributes").write_text("*.ts filter=synthetic\n")
    (project / "src/entry.ts").write_text("CHANGED_WITHOUT_FILTERS\n")
    view = changes(project)
    assert any(row["path"] == "src/entry.ts" for row in view.list("sample")["files"])
    assert "CHANGED_WITHOUT_FILTERS" in view.diff("sample", "src/entry.ts", "unstaged")["diff"]
    assert not marker.exists()


def test_large_diff_and_file_list_are_explicitly_limited(project):
    (project / "src/entry.ts").write_text("long line\n" * 60_000)
    for index in range(205):
        (project / f"src/new-{index}.ts").write_text("new\n")
    view = changes(project)
    result = view.list("sample")
    assert len(result["files"]) == 200 and result["hasMore"]
    patch = view.diff("sample", "src/entry.ts", "unstaged")
    assert patch["truncated"] and len(patch["diff"].encode()) <= 500_000
    assert patch["diff"].endswith("\n")


def test_all_change_pages_and_search_beyond_first_page_are_available(project):
    for index in range(205):
        (project / f"src/file-{index:03}.ts").write_text("new\n")
    view = changes(project)
    first = view.list("sample")
    second = view.list("sample", offset=200)
    assert first["total"] == second["total"] == 205
    assert first["offset"] == 0 and second["offset"] == 200 and second["limit"] == 200
    assert len(first["files"]) == 200 and len(second["files"]) == 5 and not second["hasMore"]
    names = [row["path"] for row in first["files"] + second["files"]]
    assert names == [f"src/file-{index:03}.ts" for index in range(205)]
    found = view.list("sample", query="FILE-204", status="untracked")
    assert found["total"] == 1 and found["files"][0]["path"] == "src/file-204.ts"
    assert "+new" in view.diff("sample", found["files"][0]["path"], "unstaged")["diff"]
    assert view.list("sample", query="missing")["total"] == 0
    for index in range(200, 205):
        (project / f"src/file-{index:03}.ts").unlink()
    collapsed = view.list("sample", offset=200)
    assert collapsed["offset"] == 0 and len(collapsed["files"]) == 200 and not collapsed["hasMore"]


def test_change_filters_match_status_and_original_rename_path_without_writes(project):
    git(project, "mv", "src/before.ts", "src/after.ts")
    (project / "src/entry.ts").write_text("working\n")
    (project / "src/new.ts").write_text("new\n")
    view = changes(project)
    index_before = (project / ".git/index").read_bytes()
    assert [row["path"] for row in view.list("sample", status="staged")["files"]] == ["src/after.ts"]
    assert [row["path"] for row in view.list("sample", status="unstaged")["files"]] == ["src/entry.ts"]
    assert [row["path"] for row in view.list("sample", status="untracked")["files"]] == ["src/new.ts"]
    renamed = view.list("sample", query="BEFORE.ts", status="staged")
    assert renamed["total"] == 1 and renamed["files"][0]["path"] == "src/after.ts"
    assert view.list("sample", status="conflict")["total"] == 0
    assert (project / ".git/index").read_bytes() == index_before
    for params in [{"query": "x" * 201}, {"status": "invalid"}, {"offset": -1}]:
        with pytest.raises(ValueError):
            view.list("sample", **params)


def test_project_changes_api_auth_scope_and_no_execution(project, tmp_path):
    (project / "src/entry.ts").write_text("API_ONLY\n")
    store = TaskStore()
    task = store.create({"title": "合成差异验收"}, "synthetic-change-task")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Reading changes must not start an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
                     run_targets={"sample": {"workspace": project, "label": "合成", "moduleId": "synthetic"}})
    with TestClient(app) as client:
        prefix = f"/api/local-sessions/tasks/{task['id']}"
        assert client.get(prefix + "/project-changes?targetId=sample").status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get("/api/local-sessions/execution-options").json()["projectChanges"]
        assert client.get(prefix + "/project-changes?targetId=sample").json()["files"][0]["path"] == "src/entry.ts"
        found = client.get(prefix + "/project-changes", params={"targetId": "sample", "q": "ENTRY", "status": "unstaged", "offset": 200})
        assert found.status_code == 200 and found.json()["total"] == 1 and found.json()["offset"] == 0
        assert client.get(prefix + "/project-changes", params={"targetId": "sample", "q": "missing"}).json()["total"] == 0
        for params in [{"offset": -1}, {"offset": "bad"}, {"status": "invalid"}, {"q": "x" * 201}]:
            assert client.get(prefix + "/project-changes", params={"targetId": "sample", **params}).status_code == 422
        response = client.get(prefix + "/project-change", params={"targetId": "sample", "path": "src/entry.ts"})
        assert response.status_code == 200 and "+API_ONLY" in response.json()["diff"]
        assert client.get(prefix + "/project-changes?targetId=other").status_code == 422
        assert client.get(prefix + "/project-change", params={"targetId": "sample", "path": "../outside.ts"}).status_code == 422
        assert client.get(prefix + "/project-change", params={"targetId": "sample", "path": "src/entry.ts", "stage": "invalid"}).status_code == 422
        assert client.get(prefix + "/project-changes?targetId=sample", headers={"Origin": "https://other.invalid"}).status_code == 403
        assert store.runs(task["id"]) == []


def editable_changes(root):
    return ProjectChanges(ProjectFiles({"sample": {"workspace": root, "editable": True}}, None))


def apply(view, name, action):
    patch = view.diff("sample", name, "staged" if action == "unstage" else "unstaged")
    return view.apply_index("sample", name, action, patch["diff"])


def test_index_stage_and_unstage_keep_working_files_and_other_index_entries(project):
    path = project / "src/entry.ts"
    path.write_text("stage one\n")
    (project / "src/before.ts").write_text("other index\n")
    git(project, "add", "src/before.ts")
    head = git(project, "rev-parse", "HEAD")
    view = editable_changes(project)
    assert apply(view, "src/entry.ts", "stage")["status"] == "applied"
    assert git(project, "show", ":src/entry.ts") == b"stage one\n"
    path.write_text("later working edit\n")
    apply(view, "src/entry.ts", "unstage")
    assert path.read_text() == "later working edit\n"
    assert git(project, "show", ":src/entry.ts") == git(project, "show", "HEAD:src/entry.ts")
    assert git(project, "show", ":src/before.ts") == b"other index\n"
    assert git(project, "rev-parse", "HEAD") == head


def test_index_new_deleted_renamed_files_and_subdirectory_scope(project):
    view = editable_changes(project / "src")
    path = project / "src/new file.ts"
    path.write_text("new without newline")
    path.chmod(0o755)
    apply(view, "new file.ts", "stage")
    assert git(project, "show", ":src/new file.ts") == b"new without newline"
    assert git(project, "ls-files", "--stage", "src/new file.ts").startswith(b"100755 ")
    apply(view, "new file.ts", "unstage")
    assert path.read_text() == "new without newline"
    (project / "src/removed.ts").unlink()
    apply(view, "removed.ts", "stage")
    assert git(project, "ls-files", "src/removed.ts") == b""
    apply(view, "removed.ts", "unstage")
    assert not (project / "src/removed.ts").exists()
    git(project, "mv", "src/before.ts", "src/after.ts")
    apply(view, "after.ts", "unstage")
    assert (project / "src/after.ts").exists() and not (project / "src/before.ts").exists()
    assert git(project, "ls-files", "src/before.ts").strip() == b"src/before.ts"
    assert git(project, "ls-files", "src/after.ts") == b""


def test_index_stale_or_forged_patch_and_readonly_target_cannot_write(project):
    path = project / "src/entry.ts"
    path.write_text("first\n")
    view = editable_changes(project)
    patch = view.diff("sample", "src/entry.ts", "unstaged")["diff"]
    before = git(project, "diff", "--cached")
    path.write_text("second\n")
    with pytest.raises(ValueError, match="差异已变化"):
        view.apply_index("sample", "src/entry.ts", "stage", patch)
    with pytest.raises(ValueError):
        view.apply_index("sample", "src/entry.ts", "stage", patch + "forged")
    with pytest.raises(PermissionError):
        changes(project).apply_index("sample", "src/entry.ts", "stage", patch)
    assert git(project, "diff", "--cached") == before


def test_index_never_runs_hooks_or_filters_and_refuses_special_files(project):
    marker = project / "SHOULD_NOT_RUN"
    hook = project / ".git/hooks/post-index-change"
    hook.write_text(f"#!/bin/sh\ntouch '{marker}'\n"); hook.chmod(0o755)
    (project / "src/entry.ts").write_text("normal\n")
    view = editable_changes(project)
    apply(view, "src/entry.ts", "stage")
    assert not marker.exists()
    git(project, "config", "filter.test.clean", f"touch '{marker}'")
    (project / ".gitattributes").write_text("*.ts filter=test\n")
    (project / "src/entry.ts").write_text("filtered\n")
    with pytest.raises(ValueError, match="过滤器"):
        apply(view, "src/entry.ts", "stage")
    assert not marker.exists()
    (project / "src/binary.txt").write_bytes(b"\0binary")
    (project / "src/nonutf.txt").write_bytes(b"\xff")
    for name in ["src/binary.txt", "src/nonutf.txt"]:
        assert view.diff("sample", name, "unstaged")["indexAction"] is None
        with pytest.raises(ValueError):
            apply(view, name, "stage")


def test_index_applies_only_confirmed_content_when_working_file_changes_after_validation(project, monkeypatch):
    path = project / "src/entry.ts"
    path.write_text("confirmed content\n")
    view = editable_changes(project)
    original = view._git
    def racing(root, args, *rest, **kwargs):
        if args[0] == "apply":
            path.write_text("new unconfirmed content\n")
        return original(root, args, *rest, **kwargs)
    monkeypatch.setattr(view, "_git", racing)
    apply(view, "src/entry.ts", "stage")
    assert git(project, "show", ":src/entry.ts") == b"confirmed content\n"
    assert path.read_text() == "new unconfirmed content\n"


def test_index_api_requires_auth_confirmation_and_editable_target(project, tmp_path):
    (project / "src/entry.ts").write_text("api stage\n")
    store = TaskStore(); task = store.create({"title": "合成暂存验收"}, "synthetic-index-task")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Index actions must not start an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
                     run_targets={"sample": {"workspace": project, "editable": True, "moduleId": "synthetic"}})
    patch = editable_changes(project).diff("sample", "src/entry.ts", "unstaged")["diff"]
    payload = {"targetId": "sample", "path": "src/entry.ts", "action": "stage", "expectedDiff": patch, "confirm": True}
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/project-index"
        assert client.post(url, json=payload).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.post(url, json={**payload, "confirm": False}).status_code == 422
        assert client.post(url, json={**payload, "path": "../outside.ts"}).status_code == 422
        assert client.post(url, json=payload, headers={"Origin": "https://other.invalid"}).status_code == 403
        store.reserve_run(task["id"], {"requestId": "index-inflight", "revision": task["revision"], "targetId": "sample", "adapter": "synthetic", "model": ""})
        for status in ("running", "unconfirmed"):
            store.update_run("index-inflight", status=status)
            assert client.post(url, json=payload).status_code == 409
        store.update_run("index-inflight", status="cancelled")
        result = client.post(url, json=payload)
        assert result.status_code == 200 and result.json()["status"] == "applied"
        assert git(project, "show", ":src/entry.ts") == b"api stage\n"
        assert len(store.runs(task["id"])) == 1


def test_index_lock_and_timeout_do_not_report_success(project, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFileConflict, ProjectFileUnconfirmed
    (project / "src/entry.ts").write_text("pending\n")
    view = editable_changes(project)
    before = git(project, "diff", "--cached")
    lock = project / ".git/index.lock"
    lock.write_text("synthetic owner")
    with pytest.raises(ProjectFileConflict):
        apply(view, "src/entry.ts", "stage")
    assert lock.read_text() == "synthetic owner"
    assert git(project, "diff", "--cached") == before
    original = subprocess.run
    def timeout(command, **kwargs):
        if "apply" in command:
            raise subprocess.TimeoutExpired(command, 8)
        return original(command, **kwargs)
    monkeypatch.setattr(subprocess, "run", timeout)
    with pytest.raises(ProjectFileUnconfirmed, match="不会自动重发"):
        apply(view, "src/entry.ts", "stage")


def test_index_stage_and_unstage_before_the_first_commit(tmp_path):
    root = tmp_path / "new-repo"; root.mkdir()
    git(root, "init", "-q")
    file = root / "first.ts"; file.write_text("first\n")
    view = editable_changes(root)
    apply(view, "first.ts", "stage")
    assert git(root, "show", ":first.ts") == b"first\n"
    apply(view, "first.ts", "unstage")
    assert git(root, "ls-files") == b"" and file.read_text() == "first\n"
