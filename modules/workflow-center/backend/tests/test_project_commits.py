import subprocess

from fastapi.testclient import TestClient
import pytest

from newma_workflow.workflow_runtime.local_sessions.project_changes import ProjectChanges
from newma_workflow.workflow_runtime.local_sessions.project_commits import ProjectCommits
from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles, ProjectFileConflict
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], check=True, capture_output=True).stdout.decode().strip()


@pytest.fixture
def repo(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    for name, value in {"user.name": "Synthetic Author", "user.email": "test@example.invalid", "commit.gpgSign": "false", "core.hooksPath": "/dev/null"}.items():
        git(root, "config", name, value)
    (root / "src").mkdir()
    (root / "src/entry.ts").write_text("base\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", "baseline")
    return root


def commits(root, *, editable=True):
    return ProjectCommits(ProjectChanges(ProjectFiles({"sample": {"workspace": root, "editable": editable}}, None)))


def apply(view, preview, message="Reviewed change"):
    return view.commit("sample", preview["head"], preview["tree"], preview["branch"], message)


def stage(repo, text="staged\n"):
    (repo / "src/entry.ts").write_text(text)
    git(repo, "add", "src/entry.ts")


def test_commit_uses_reviewed_index_not_working_file_and_never_runs_hooks(repo):
    stage(repo)
    (repo / "src/entry.ts").write_text("UNSTAGED work\n")
    (repo / "draft.ts").write_text("untracked\n")
    hook = repo / ".git/hooks/pre-commit"
    hook.write_text("#!/bin/sh\ntouch SHOULD_NOT_EXIST\nexit 1\n")
    hook.chmod(0o755)
    git(repo, "config", "core.hooksPath", ".git/hooks")
    git(repo, "config", "commit.gpgSign", "true")
    before = (repo / ".git/index").read_bytes()
    view = commits(repo)
    preview = view.preview("sample")
    assert preview["files"] == [{"path": "src/entry.ts", "status": "M"}]
    assert "+staged" in preview["diff"] and "UNSTAGED" not in preview["diff"]
    assert (repo / ".git/index").read_bytes() == before
    receipt = apply(view, preview, "Reviewed change\n\nOnly staged content.")
    assert receipt["status"] == "committed" and receipt["branch"] == "refs/heads/main"
    assert git(repo, "show", "HEAD:src/entry.ts") == "staged"
    assert git(repo, "log", "-1", "--format=%B") == "Reviewed change\n\nOnly staged content."
    assert (repo / "src/entry.ts").read_text() == "UNSTAGED work\n"
    assert (repo / "draft.ts").read_text() == "untracked\n"
    assert (repo / ".git/index").read_bytes() == before
    assert not (repo / "SHOULD_NOT_EXIST").exists() and not (repo / ".git/index.lock").exists()
    with pytest.raises(ProjectFileConflict, match="已变化"):
        apply(view, preview)
    assert git(repo, "rev-list", "--count", "HEAD") == "2"


@pytest.mark.parametrize("change", ["index", "head", "branch"])
def test_changed_snapshot_is_rejected_without_losing_other_tools_changes(repo, change):
    stage(repo)
    view = commits(repo)
    preview = view.preview("sample")
    if change == "index":
        stage(repo, "new staged content\n")
    elif change == "head":
        git(repo, "commit", "-qm", "Other tool")
    else:
        git(repo, "branch", "other")
        git(repo, "symbolic-ref", "HEAD", "refs/heads/other")
    before = (repo / ".git/index").read_bytes()
    head = git(repo, "rev-parse", "HEAD")
    with pytest.raises(ProjectFileConflict, match="已变化"):
        apply(view, preview)
    assert (repo / ".git/index").read_bytes() == before and git(repo, "rev-parse", "HEAD") == head
    assert not (repo / ".git/index.lock").exists()


@pytest.mark.parametrize("path", ["outside.ts", "src/secrets.json", "src/.env", "src/file.png", "src/link.ts", "src/binary.txt"])
def test_preview_rejects_hidden_outside_binary_and_special_staged_files(repo, path):
    if path.endswith("link.ts"):
        (repo / path).symlink_to("entry.ts")
    elif path.endswith("binary.txt"):
        (repo / path).write_bytes(b"\0private binary")
    else:
        (repo / path).write_text("not previewable\n")
    git(repo, "add", ".")
    before = (repo / ".git/index").read_bytes()
    with pytest.raises(ValueError, match="原Git客户端"):
        commits(repo / "src").preview("sample")
    assert (repo / ".git/index").read_bytes() == before


def test_initial_commit_deletion_empty_index_and_existing_lock(tmp_path, repo):
    view = commits(repo)
    empty = view.preview("sample")
    assert empty["files"] == [] and empty["diff"] == ""
    with pytest.raises(ProjectFileConflict, match="没有待提交"):
        apply(view, empty)
    git(repo, "rm", "src/entry.ts")
    deleted = view.preview("sample")
    assert deleted["files"] == [{"path": "src/entry.ts", "status": "D"}]
    lock = repo / ".git/index.lock"
    lock.write_text("other process")
    with pytest.raises(ProjectFileConflict, match="占用"):
        apply(view, deleted)
    assert lock.read_text() == "other process"
    lock.unlink()
    apply(view, deleted)
    assert git(repo, "ls-tree", "HEAD") == ""
    new = tmp_path / "new"
    new.mkdir()
    git(new, "init", "-q", "-b", "main")
    git(new, "config", "user.name", "Synthetic Author")
    git(new, "config", "user.email", "test@example.invalid")
    assert commits(new).preview("sample")["files"] == []
    (new / "first.ts").write_text("first\n")
    git(new, "add", ".")
    initial = commits(new).preview("sample")
    assert initial["head"] is None
    apply(commits(new), initial)
    assert git(new, "rev-list", "--count", "HEAD") == "1"


def test_readonly_detached_and_in_progress_merge_do_not_commit(repo):
    stage(repo)
    with pytest.raises(PermissionError):
        commits(repo, editable=False).preview("sample")
    (repo / ".git/MERGE_HEAD").write_text(git(repo, "rev-parse", "HEAD") + "\n")
    with pytest.raises(ProjectFileConflict, match="合并"):
        commits(repo).preview("sample")
    (repo / ".git/MERGE_HEAD").unlink()
    git(repo, "checkout", "-q", "--detach")
    with pytest.raises(ValueError, match="分离HEAD"):
        commits(repo).preview("sample")


def test_nested_project_and_split_index_commit_without_changing_real_index(repo):
    stage(repo)
    git(repo, "update-index", "--split-index")
    view = commits(repo / "src")
    preview = view.preview("sample")
    assert preview["files"] == [{"path": "entry.ts", "status": "M"}]
    assert "+++ b/entry.ts" in preview["diff"]
    before = (repo / ".git/index").read_bytes()
    apply(view, preview)
    assert (repo / ".git/index").read_bytes() == before
    assert git(repo, "show", "HEAD:src/entry.ts") == "staged"


@pytest.mark.parametrize("change", ["head", "branch"])
def test_atomic_ref_update_rejects_changes_during_commit(repo, monkeypatch, change):
    stage(repo)
    view = commits(repo)
    preview = view.preview("sample")
    original = view.changes._git
    parent = preview["head"]
    def racing(root, args, *rest, **kwargs):
        result = original(root, args, *rest, **kwargs)
        if args[0] == "commit-tree":
            if change == "branch":
                git(repo, "branch", "other", parent)
                git(repo, "symbolic-ref", "HEAD", "refs/heads/other")
            else:
                alternate = subprocess.run(["git", "-C", str(repo), "commit-tree", preview["tree"], "-p", parent],
                    input=b"Other tool\n", capture_output=True, check=True).stdout.decode().strip()
                git(repo, "update-ref", "HEAD", alternate, parent)
        return result
    monkeypatch.setattr(view.changes, "_git", racing)
    with pytest.raises(ProjectFileConflict):
        apply(view, preview)
    assert git(repo, "rev-parse", "main") == (parent if change == "branch" else git(repo, "rev-parse", "HEAD"))
    assert git(repo, "log", "-1", "--format=%s") == ("baseline" if change == "branch" else "Other tool")


def test_commit_api_requires_confirmation_connection_scope_and_idle_task(repo, tmp_path):
    stage(repo)
    store = TaskStore()
    task = store.create({"title": "Synthetic commit task"}, "commit-test")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Git operations must not start an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
                     run_targets={"sample": {"workspace": repo, "editable": True, "label": "Sample", "moduleId": "synthetic"},
                                  "readonly": {"workspace": repo, "label": "Read only", "moduleId": "synthetic"}})
    with TestClient(app) as client:
        prefix = f"/api/local-sessions/tasks/{task['id']}"
        assert client.get(prefix + "/project-commit-preview", params={"targetId": "sample"}).status_code == 401
        assert client.post(prefix + "/project-commits", json={}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get("/api/local-sessions/execution-options").json()["projectCommits"]
        assert client.get(prefix + "/project-commit-preview", params={"targetId": "readonly"}).status_code == 403
        preview = client.get(prefix + "/project-commit-preview", params={"targetId": "sample"}).json()
        payload = {"targetId": "sample", "expectedHead": preview["head"], "expectedTree": preview["tree"],
                   "expectedBranch": preview["branch"], "message": "API synthetic commit", "confirm": False}
        assert client.post(prefix + "/project-commits", json=payload).status_code == 422
        payload["confirm"] = True
        assert client.post(prefix + "/project-commits", json=payload, headers={"Origin": "https://other.invalid"}).status_code == 403
        store.reserve_run(task["id"], {"requestId": "commit-inflight", "revision": task["revision"], "targetId": "sample", "adapter": "synthetic", "model": ""})
        for status in ("running", "unconfirmed"):
            store.update_run("commit-inflight", status=status)
            assert client.post(prefix + "/project-commits", json=payload).status_code == 409
        store.update_run("commit-inflight", status="cancelled")
        assert client.post(prefix + "/project-commits", json={**payload, "shell": "bad"}).status_code == 422
        result = client.post(prefix + "/project-commits", json=payload)
        assert result.status_code == 201 and result.json()["status"] == "committed"
        assert client.post(prefix + "/project-commits", json=payload).status_code == 409
        assert len(store.runs(task["id"])) == 1
