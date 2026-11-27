import subprocess

from fastapi.testclient import TestClient
import pytest

from newma_workflow.workflow_runtime.local_sessions.project_changes import ProjectChanges
from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles
from newma_workflow.workflow_runtime.local_sessions.project_history import ProjectHistory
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
    return root


def commit(root, text, subject):
    (root / "src/entry.ts").write_text(text + "\n")
    git(root, "add", ".")
    git(root, "commit", "-qm", subject)
    return git(root, "rev-parse", "HEAD")


def history(root):
    return ProjectHistory(ProjectChanges(ProjectFiles({"sample": {"workspace": root}}, None)))


def test_branch_catalog_distinguishes_local_and_remote_names_without_writing(repo):
    head = commit(repo, "baseline", "baseline")
    git(repo, "branch", "origin/main")
    git(repo, "branch", "功能/取消")
    git(repo, "update-ref", "refs/remotes/origin/main", head)
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(repo, "tag", "not-a-branch")
    (repo / "src/entry.ts").write_text("working draft\n")
    before = (repo / ".git/index").read_bytes()
    catalog = history(repo / "src").branches("sample")
    assert catalog["targetId"] == "sample"
    assert {item["ref"] for item in catalog["branches"]} == {
        "refs/heads/main", "refs/heads/origin/main", "refs/heads/功能/取消", "refs/remotes/origin/main"}
    rows = {item["ref"]: item for item in catalog["branches"]}
    assert rows["refs/heads/main"] == {"ref": "refs/heads/main", "name": "main", "kind": "local", "current": True}
    assert rows["refs/heads/origin/main"]["name"] == rows["refs/remotes/origin/main"]["name"] == "origin/main"
    assert rows["refs/remotes/origin/main"]["kind"] == "remote"
    assert not rows["refs/remotes/origin/main"]["current"]
    assert (repo / ".git/index").read_bytes() == before
    assert (repo / "src/entry.ts").read_text() == "working draft\n"
    assert git(repo, "branch", "--show-current") == "main"
    git(repo, "checkout", "-q", "--detach", head)
    assert not any(item["current"] for item in history(repo).branches("sample")["branches"])


def test_unborn_branch_catalog_is_empty_and_non_git_is_explicit(repo, tmp_path):
    assert history(repo).branches("sample")["branches"] == []
    with pytest.raises(ValueError):
        history(tmp_path).branches("sample")


def test_history_pagination_is_anchored_and_never_changes_index_or_working_files(repo):
    baseline = commit(repo, "0", "baseline")
    for index in range(1, 28):
        commit(repo, str(index), f"change {index}")
    view = history(repo)
    first = view.list("sample")
    assert first["branch"] == "main" and not first["detached"] and not first["shallow"]
    assert len(first["commits"]) == 25 and first["hasMore"]
    assert first["commits"][0]["subject"] == "change 27"
    assert first["commits"][0]["author"] == "Synthetic Author"
    commit(repo, "new", "newer than snapshot")
    (repo / "src/entry.ts").write_text("working draft\n")
    before = (repo / ".git/index").read_bytes()
    second = view.list("sample", first["anchor"], 25)
    assert [item["subject"] for item in second["commits"]] == ["change 2", "change 1", "baseline"]
    assert not second["hasMore"] and second["anchor"] == first["anchor"]
    assert view.files("sample", baseline)["parentId"] is None
    assert "+0" in view.diff("sample", baseline, "src/entry.ts")["diff"]
    assert (repo / ".git/index").read_bytes() == before
    assert (repo / "src/entry.ts").read_text() == "working draft\n"


def test_nested_project_history_excludes_outside_files_and_keeps_deleted_files(repo):
    baseline = commit(repo, "before", "baseline")
    (repo / "outside.ts").write_text("OUTSIDE\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "outside only")
    git(repo, "mv", "src/entry.ts", "src/after.ts")
    (repo / "src/:(glob)*.ts").write_text("LITERAL\n")
    (repo / "src/secrets.json").write_text("PRIVATE\n")
    (repo / "src/.env").write_text("PRIVATE\n")
    (repo / "src/link.ts").symlink_to(repo / "outside.ts")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "rename with private and linked files")
    current = git(repo, "rev-parse", "HEAD")
    view = history(repo / "src")
    assert [item["subject"] for item in view.list("sample")["commits"]] == ["rename with private and linked files", "baseline"]
    files = view.files("sample", current)
    assert {(file["path"], file["status"]) for file in files["files"]} == {("entry.ts", "D"), ("after.ts", "A"), (":(glob)*.ts", "A")}
    assert "-before" in view.diff("sample", current, "entry.ts")["diff"]
    assert "+LITERAL" in view.diff("sample", current, ":(glob)*.ts")["diff"]
    assert "+before" in view.diff("sample", baseline, "entry.ts")["diff"]
    for path in ("../outside.ts", "secrets.json", ".env", "link.ts"):
        with pytest.raises(ValueError):
            view.diff("sample", current, path)


def test_merge_diff_uses_first_parent_and_rejects_unreachable_or_expression_ids(repo):
    commit(repo, "base", "baseline")
    git(repo, "checkout", "-qb", "feature")
    feature = commit(repo, "feature", "feature change")
    git(repo, "checkout", "-q", "main")
    with pytest.raises(ValueError, match="当前分支"):
        history(repo).files("sample", feature)
    (repo / "other.ts").write_text("main\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "main advance")
    parent = git(repo, "rev-parse", "HEAD")
    git(repo, "merge", "--no-ff", "-qm", "merge feature", "feature")
    head = git(repo, "rev-parse", "HEAD")
    view = history(repo)
    assert view.files("sample", head)["parentId"] == parent
    assert "-base" in view.diff("sample", head, "src/entry.ts")["diff"]
    assert "+feature" in view.diff("sample", head, "src/entry.ts")["diff"]
    for expression in ("HEAD", "--all", head + "~1", "0" * 40):
        with pytest.raises(ValueError):
            view.files("sample", expression)


def test_unborn_detached_shallow_and_non_git_are_explicit(repo, tmp_path):
    view = history(repo)
    assert view.list("sample")["head"] is None and view.list("sample")["commits"] == []
    head = commit(repo, "value", "baseline")
    git(repo, "checkout", "-q", "--detach", head)
    assert view.list("sample")["detached"] and view.list("sample")["branch"] is None
    clone = tmp_path / "shallow"
    git(tmp_path, "clone", "-q", "--depth=1", repo.as_uri(), str(clone))
    assert history(clone).list("sample")["shallow"]
    with pytest.raises(ValueError):
        history(tmp_path).list("sample")


def test_commit_files_page_and_binary_large_diffs_do_not_run_custom_programs(repo):
    commit(repo, "base", "baseline")
    (repo / "src/entry.ts").write_text("long line\n" * 60_000)
    (repo / "src/binary.txt").write_bytes(b"\0binary")
    for index in range(203):
        (repo / f"src/file-{index:03}.ts").write_text("new\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "many changes")
    head = git(repo, "rev-parse", "HEAD")
    marker = repo / "SHOULD_NOT_EXIST"
    git(repo, "config", "diff.external", f"touch {marker}")
    view = history(repo)
    assert len(view.files("sample", head)["files"]) == 200
    second = view.files("sample", head, 200)
    assert len(second["files"]) == 5 and second["total"] == 205 and not second["hasMore"]
    patch = view.diff("sample", head, "src/entry.ts")
    assert patch["truncated"] and len(patch["diff"].encode()) <= 500_000
    assert view.diff("sample", head, "src/binary.txt")["binary"]
    assert not marker.exists()


def test_history_api_requires_connection_active_task_and_project_scope(repo, tmp_path):
    head = commit(repo, "api", "API baseline")
    store = TaskStore()
    task = store.create({"title": "Synthetic history task"}, "history-test")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("History must not start an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(), attachment_root=tmp_path / "attachments",
                     run_targets={"sample": {"workspace": repo, "label": "Sample", "moduleId": "synthetic"}})
    with TestClient(app) as client:
        prefix = f"/api/local-sessions/tasks/{task['id']}"
        endpoints = ["/project-history", "/project-branches", f"/project-commits/{head}", f"/project-commits/{head}/diff"]
        for endpoint in endpoints:
            assert client.get(prefix + endpoint, params={"targetId": "sample", "path": "src/entry.ts"}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get("/api/local-sessions/execution-options").json()["projectHistory"]
        assert client.get("/api/local-sessions/execution-options").json()["projectBranches"]
        for endpoint in endpoints:
            assert client.get(prefix + endpoint, params={"targetId": "sample", "path": "src/entry.ts"}).status_code == 200
            assert client.get(prefix + endpoint, params={"targetId": "missing", "path": "src/entry.ts"}).status_code == 422
            assert client.get(prefix + endpoint, params={"targetId": "sample", "path": "src/entry.ts"}, headers={"Origin": "https://other.invalid"}).status_code == 403
        assert client.get(prefix + "/project-history", params={"targetId": "sample", "offset": -1}).status_code == 422
        assert client.get(prefix + f"/project-commits/{head}/diff", params={"targetId": "sample", "path": "../outside.ts"}).status_code == 422
        assert store.runs(task["id"]) == []


@pytest.mark.parametrize("tool", ["codex", "claude", "opencode"])
def test_source_history_is_bound_to_original_project_and_never_writes(repo, tmp_path, tool):
    head = commit(repo, "original", "Source baseline")
    (repo / "src/entry.ts").write_text("unsaved working draft\n")
    before_index = (repo / ".git/index").read_bytes()
    session = {"id": tool + ":history", "tool": tool, "title": "Source history", "cwd": str(repo), "status": "idle"}
    class Catalog:
        def refresh(self):
            pytest.fail("Source history must refresh only the selected session")
        def refresh_session(self, key):
            assert key == session["id"]
            return session.copy()
    store = TaskStore()
    store.sync([session])
    task = store.list()[0]
    manual = store.create({"title": "Manual task"}, "manual-history")
    other = tmp_path / "other"
    other.mkdir()
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(), attachment_root=tmp_path / "attachments",
                     run_targets={"sample": {"workspace": repo}, "other": {"workspace": other}})
    prefix = f"/api/local-sessions/tasks/{task['id']}"
    paths = ["/source-project-history", f"/source-project-commits/{head}", f"/source-project-commits/{head}/diff"]
    params = {"expectedTargetId": "sample", "path": "src/entry.ts"}
    with TestClient(app) as client:
        for path in paths:
            assert client.get(prefix + path, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(prefix + "/source-project-changes").json()["historySupported"]
        for path in paths:
            response = client.get(prefix + path, params=params)
            assert response.status_code == 200, response.text
            assert response.json()["targetId"] == "sample"
            assert client.get(prefix + path, params={**params, "expectedTargetId": "other"}).status_code == 409
            assert client.get(prefix + path, params=params, headers={"Origin": "https://other.invalid"}).status_code == 403
            assert client.get(prefix.replace(task["id"], manual["id"]) + path, params=params).status_code == 409
        assert client.get(prefix + paths[0], params={**params, "offset": -1}).status_code == 422
        assert "+original" in client.get(prefix + paths[-1], params=params).json()["diff"]
        assert client.get(prefix + paths[-1], params={**params, "path": "../outside.ts"}).status_code == 422
        session["cwd"] = str(other)
        for path in paths:
            assert client.get(prefix + path, params=params).status_code == 409
        session["cwd"] = str(repo)
        for action, status in (("archive", 200), ("trash", 404)):
            store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], action, [session])
            for path in paths:
                assert client.get(prefix + path, params=params).status_code == status
        assert store.runs() == []
    assert (repo / ".git/index").read_bytes() == before_index
    assert (repo / "src/entry.ts").read_text() == "unsaved working draft\n"
