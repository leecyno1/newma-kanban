import subprocess
import asyncio
import base64

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.attachments import AttachmentStore
from newma_workflow.workflow_runtime.local_sessions.project_files import ProjectFiles
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA1sAAAAASUVORK5CYII=")


def test_directory_browses_indexed_text_files_with_folders_first_and_pages(tmp_path):
    root = workspace(tmp_path)
    (root / "src" / "nested").mkdir()
    (root / "src" / "nested" / "文件.ts").write_text("export {}")
    (root / "src" / "preview.png").write_bytes(PNG)
    for index in range(125):
        (root / f"file-{index:03}.ts").write_text("export {}")
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    first = files.directory("sample")
    assert first["directory"] == "" and first["total"] == 126
    assert first["entries"][0] == {"name": "src", "path": "src", "kind": "directory"}
    second = files.directory("sample", offset=first["nextOffset"])
    assert len(first["entries"]) == 100 and len(second["entries"]) == 26 and second["nextOffset"] is None
    assert len({entry["path"] for page in (first, second) for entry in page["entries"]}) == 126
    assert files.directory("sample", "src")["entries"] == [
        {"name": "nested", "path": "src/nested", "kind": "directory"},
        {"name": "entry.ts", "path": "src/entry.ts", "kind": "file"}]
    assert files.directory("sample", "src/nested")["entries"][0]["name"] == "文件.ts"
    assert len(files.search("sample")["files"]) == 60  # Existing quick-open contract unchanged.


def test_directory_uses_existing_scope_and_ignore_rules(tmp_path):
    root = workspace(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "private.ts").write_text("outside")
    (root / "escape").symlink_to(outside, target_is_directory=True)
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    for path in (".", "..", "../outside", str(outside), ".private", "node_modules", "escape", "src/../src", "missing"):
        with pytest.raises(ValueError):
            files.directory("sample", path)
    assert files.directory("sample", "ignored")["entries"] == []
    assert all(entry["path"] == "src" for entry in files.directory("sample")["entries"])


def test_directory_api_is_read_only_and_rechecks_original_session_project(tmp_path):
    root = workspace(tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    subprocess.run(["git", "init", "-q", str(other)], check=True)
    (other / "other.ts").write_text("other")
    session = {"id": "directory-source", "tool": "codex", "title": "source", "cwd": str(root), "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session.copy()]}
    store = TaskStore()
    manual = store.create({"title": "directory"}, "directory-task")
    store.sync([session])
    imported = next(task for task in store.list() if task.get("sessionId"))
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(), run_targets={
        "sample": {"workspace": root}, "other": {"workspace": other}}, attachment_root=tmp_path / "attachments")
    url = f"/api/local-sessions/tasks/{manual['id']}/project-files"
    source_url = f"/api/local-sessions/tasks/{imported['id']}/source-project-files"
    params = {"targetId": "sample", "directory": ""}
    with TestClient(app) as client:
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get(url, params=params).json()["entries"][0]["path"] == "src"
        assert client.get(url, params={**params, "directory": "../outside"}).status_code == 422
        assert client.get(url, params={**params, "offset": -1}).status_code == 422
        assert client.get(source_url, params={"directory": "src", "expectedTargetId": "sample"}).json()["entries"][0]["path"] == "src/entry.ts"
        session["cwd"] = str(other)
        assert client.get(source_url, params={"directory": "", "expectedTargetId": "sample"}).status_code == 409
        assert client.get(source_url, params={"directory": "", "expectedTargetId": "other"}).json()["entries"][0]["path"] == "other.ts"
        store.apply([{"id": manual["id"], "revision": manual["revision"]}], "trash", [session])
        assert client.get(url, params=params).status_code == 409
    assert store.runs() == []
    assert "PROJECT_CEDAR_851" in (root / "src" / "entry.ts").read_text()


def test_project_image_preserves_text_index_and_rejects_unsafe_files(tmp_path):
    root = workspace(tmp_path)
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    (root / "截图.png").write_bytes(PNG)
    for reference in ("截图.png", str(root / "截图.png"), (root / "截图.png").as_uri()):
        assert files.image("sample", reference) == (PNG, "image/png")
    assert "截图.png" not in files.search("sample")["files"]
    for folder in ("ignored", "node_modules", "runtime", ".private"):
        (root / folder / "hidden.png").write_bytes(PNG)
        with pytest.raises(ValueError):
            files.image("sample", folder + "/hidden.png")
    (root / "fake.png").write_text("<svg onload='alert(1)'/>")
    (root / "vector.svg").write_text("<svg/>")
    (tmp_path / "outside.png").write_bytes(PNG)
    (root / "linked.png").symlink_to(tmp_path / "outside.png")
    for reference in ("fake.png", "vector.svg", "linked.png", "../outside.png", str(tmp_path / "outside.png"), "https://host/a.png", "file://remote/a.png"):
        with pytest.raises(ValueError):
            files.image("sample", reference)
    (root / "large.png").write_bytes(PNG + bytes(10 * 1024 * 1024))
    with pytest.raises(ValueError, match="10MB"):
        files.image("sample", "large.png")


def test_project_image_api_requires_task_and_original_project_scope(tmp_path):
    root = workspace(tmp_path)
    (root / "screen.png").write_bytes(PNG)
    session = {"id": "session-image", "tool": "codex", "title": "来源会话", "cwd": str(root), "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session]}
    store = TaskStore()
    task = store.create({"title": "图片"}, "image-task")
    foreign = store.create({"title": "其他任务"}, "other-task")
    for card, run_id in ((task, "image-run"), (foreign, "foreign-run")):
        store.reserve_run(card["id"], {"requestId": run_id, "revision": card["revision"], "targetId": "sample", "adapter": "codex-native"})
        store.update_run(run_id, status="completed")
    store.sync([session])
    imported = next(card for card in store.list() if card.get("sessionId"))
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": root, "label": "原工程"}}, attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/project-image"
        params = {"reference": "screen.png", "runId": "image-run"}
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        result = client.get(url, params=params)
        assert result.status_code == 200 and result.content == PNG
        assert result.headers["content-type"] == "image/png"
        assert "no-store" in result.headers["cache-control"]
        assert result.headers["x-content-type-options"] == "nosniff"
        assert "sandbox" in result.headers["content-security-policy"]
        assert client.get(url, params={"reference": "screen.png"}).status_code == 409
        assert client.get(url, params={**params, "runId": "foreign-run"}).status_code == 409
        assert client.get(url, params={**params, "expectedTargetId": "wrong"}).status_code == 409
        source_url = url.replace(task["id"], imported["id"])
        assert client.get(source_url, params={"reference": "screen.png"}).content == PNG
        session["cwd"] = str(tmp_path / "unconfigured")
        assert client.get(source_url, params={"reference": "screen.png"}).status_code == 409
        assert len(store.runs()) == 2
        assert (root / "screen.png").read_bytes() == PNG


def workspace(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    (root / ".gitignore").write_text("ignored/\n")
    (root / "src").mkdir()
    (root / "src" / "entry.ts").write_text("export const marker = 'PROJECT_CEDAR_851';\n")
    for folder in ("ignored", "node_modules", "runtime", ".private"):
        (root / folder).mkdir()
        (root / folder / "hidden.ts").write_text("PRIVATE")
    (root / "credentials.json").write_text('{"credential":"SYNTHETIC"}')
    (root / ".env").write_text("SYNTHETIC_SECRET")
    (tmp_path / "outside.ts").write_text("OUTSIDE")
    (root / "linked.ts").symlink_to(tmp_path / "outside.ts")
    return root


def test_file_search_ranks_names_and_accepts_path_abbreviations(tmp_path):
    root = workspace(tmp_path)
    names = ["src/SourceProjectFiles.tsx", "src/main.ts", "src/SPF.ts",
             "src/SPFactory.ts", "src/useSPF.ts", "SPF/module.ts", "src/行业分析.ts",
             "src/report[1].ts"]
    for name in names:
        path = root / name
        path.parent.mkdir(exist_ok=True)
        path.write_text("export {};")
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    result = files.search("sample", "SPF")
    assert result["matchMode"] == "fuzzy"
    assert result["files"] == ["src/SPF.ts", "src/SPFactory.ts", "src/useSPF.ts",
                               "SPF/module.ts", "src/SourceProjectFiles.tsx"]
    assert files.search("sample", "SPF.ts")["files"][0] == "src/SPF.ts"
    assert files.search("sample", "sC/ma")["files"] == ["src/main.ts"]
    assert files.search("sample", "source files")["files"] == ["src/SourceProjectFiles.tsx"]
    assert files.search("sample", "行析")["files"] == ["src/行业分析.ts"]
    assert files.search("sample", "[1]")["files"] == ["src/report[1].ts"]
    assert files.search("sample", "files source")["files"] == ["src/SourceProjectFiles.tsx"]
    for query in ("hidden", "credentials", "linked", "outside", ".env", "[.*]"):
        assert files.search("sample", query)["files"] == []


def test_file_search_sorts_before_truncating_and_reindexes_changes(tmp_path):
    root = workspace(tmp_path)
    for index in range(65):
        (root / "src" / f"File{index:02}.ts").write_text("export {};")
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    result = files.search("sample", "fle")
    assert result["hasMore"] and len(result["files"]) == 60
    assert result["files"] == [f"src/File{index:02}.ts" for index in range(60)]
    exact = root / "fle.ts"
    exact.write_text("export {};")
    assert files.search("sample", "fle")["files"][0] == "fle.ts"
    exact.unlink()
    assert "fle.ts" not in files.search("sample", "fle")["files"]


@pytest.mark.parametrize("suffix,line,column", [("", 1, 1), (":12", 12, 1), (":12:4", 12, 4), ("#L12C4", 12, 4), ("#L12-L20", 12, 1)])
def test_reply_file_reference_resolves_paths_and_positions(tmp_path, suffix, line, column):
    root = workspace(tmp_path)
    files = ProjectFiles({"sample": {"workspace": root, "label": "示例工程"}}, None)
    for reference in ("src/entry.ts", "./src/entry.ts", str(root / "src/entry.ts"), (root / "src/entry.ts").as_uri()):
        result = files.reference("sample", reference + suffix)
        assert (result["path"], result["line"], result["column"]) == ("src/entry.ts", line, column)
        assert result["targetLabel"] == "示例工程" and "PROJECT_CEDAR_851" in result["text"]
    (root / "中文 文件.ts").write_text("unicode path")
    assert files.reference("sample", (root / "中文 文件.ts").as_uri())["text"] == "unicode path"


def test_reply_file_reference_preserves_project_boundaries(tmp_path):
    root = workspace(tmp_path)
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    for reference in ("../outside.ts:1", "%2e%2e/outside.ts", str(tmp_path / "outside.ts"), "linked.ts", ".env", "ignored/hidden.ts",
                      "credentials.json", "file://remote/path.ts", "https://host/file.ts", "javascript:alert(1)", "//remote/file.ts", "src/entry.ts:0", "src/entry.ts#other"):
        with pytest.raises(ValueError):
            files.reference("sample", reference)


def test_reply_reference_api_uses_original_run_or_session_workspace(tmp_path):
    root = workspace(tmp_path)
    other = tmp_path / "other"
    (other / "src").mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(other)], check=True)
    (other / "src/entry.ts").write_text("OTHER_PROJECT")
    session = {"id": "session-test", "tool": "codex", "title": "来源会话", "cwd": str(root), "status": "idle"}
    class Catalog:
        def refresh(self):
            return {"sessions": [session]}
    store = TaskStore()
    task = store.create({"title": "原工程引用"}, "reference-task")
    foreign = store.create({"title": "其他任务"}, "foreign-task")
    for card, run_id, target in ((task, "original-run", "sample"), (foreign, "foreign-run", "other")):
        store.reserve_run(card["id"], {"requestId": run_id, "revision": card["revision"], "targetId": target, "adapter": "codex-native"})
        store.update_run(run_id, status="completed")
    store.sync([session])
    imported = next(card for card in store.list() if card.get("sessionId"))
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=object(), run_targets={
        "sample": {"workspace": root, "label": "原工程", "editable": True},
        "other": {"workspace": other, "label": "其他工程", "editable": True}}, attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/project-reference"
        params = {"reference": "src/entry.ts:3:2", "runId": "original-run"}
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        result = client.get(url, params=params)
        assert result.status_code == 200 and result.json()["targetId"] == "sample"
        assert result.json()["line"] == 3 and result.json()["column"] == 2
        assert "PROJECT_CEDAR_851" in result.json()["text"]
        assert client.get(url, params={**params, "runId": "foreign-run"}).status_code == 409
        assert client.get(url, params={"reference": "src/entry.ts"}).status_code == 409
        assert client.get(url, params={**params, "reference": str(other / "src/entry.ts")}).status_code == 422
        source_url = url.replace(task["id"], imported["id"])
        result = client.get(source_url, params={"reference": "src/entry.ts#L1"})
        assert result.status_code == 200 and result.json()["editable"] is False
        assert client.put(source_url.replace("project-reference", "project-document"), json={"targetId": "sample", "path": "src/entry.ts", "modified": result.json()["modified"], "text": "NO", "confirm": True}).status_code == 409
        session["cwd"] = str(tmp_path / "unconfigured")
        assert client.get(source_url, params={"reference": "src/entry.ts"}).status_code == 409
        assert len(store.runs()) == 2
        assert "PROJECT_CEDAR_851" in (root / "src/entry.ts").read_text()


@pytest.mark.parametrize("tool", ["codex", "claude", "opencode"])
def test_source_file_search_reuses_catalog_and_revalidates_on_open(tmp_path, tool):
    root = workspace(tmp_path)
    other = tmp_path / "other"
    other.mkdir()
    subprocess.run(["git", "init", "-q", str(other)], check=True)
    (other / "different.ts").write_text("OTHER")
    session = {"id": tool + ":source", "tool": tool, "title": "来源会话", "cwd": str(root), "status": "idle"}
    class Catalog:
        records = {}
        scans = 0
        def refresh(self):
            self.scans += 1
            self.records = {session["id"]: {"card": session.copy()}}
            return {"sessions": [session.copy()]}
    catalog = Catalog()
    store = TaskStore()
    store.sync([session])
    task = store.list()[0]
    manual = store.create({"title": "手工任务"}, "manual-search-task")
    app = create_app(catalog=catalog, task_store=store, run_gateway=object(), run_targets={
        "sample": {"workspace": root, "label": "原工程", "editable": True},
        "other": {"workspace": other, "label": "其他工程", "editable": True}}, attachment_root=tmp_path / "attachments")
    prefix = f"/api/local-sessions/tasks/{task['id']}"
    with TestClient(app) as client:
        assert client.get(prefix + "/source-project-files").status_code == 401
        assert client.get(prefix + "/source-project-search", params={"q": "PROJECT_CEDAR"}).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        for query in ("", "entry", "entry ts", "s/e", "et"):
            result = client.get(prefix + "/source-project-files", params={"q": query, "targetId": "other"})
            assert result.status_code == 200
            assert result.json() == {"files": ["src/entry.ts"], "hasMore": False, "matchMode": "fuzzy", "targetId": "sample", "targetLabel": "原工程"}
        assert catalog.scans == 1  # not one global provider scan per search keystroke
        content_url = prefix + "/source-project-search"
        params_search = {"q": "project_cedar", "targetId": "other"}
        content = client.get(content_url, params=params_search)
        assert content.status_code == 200
        assert content.json()["targetId"] == "sample" and content.json()["targetLabel"] == "原工程"
        assert content.json()["matches"][0]["path"] == "src/entry.ts"
        assert client.get(content_url, params={**params_search, "caseSensitive": True}).json()["matches"] == []
        assert catalog.scans == 1
        for invalid in ("", "x\ny", "x" * 201):
            assert client.get(content_url, params={"q": invalid}).status_code == 422
        assert client.get(prefix.replace(task["id"], manual["id"]) + "/source-project-search", params=params_search).status_code == 409
        assert client.get(prefix + "/source-project-files", params={"q": "x" * 201}).status_code == 422
        assert client.get(prefix.replace(task["id"], manual["id"]) + "/source-project-files").status_code == 409
        params = {"reference": "src/entry.ts:1", "expectedTargetId": "sample"}
        result = client.get(prefix + "/project-reference", params=params)
        assert result.status_code == 200 and result.json()["editable"] is False
        assert catalog.scans == 2
        assert client.put(prefix + "/project-document", json={"targetId": "sample", "path": "src/entry.ts", "modified": result.json()["modified"], "text": "NO", "confirm": True}).status_code == 409
        session["cwd"] = str(other)
        assert client.get(prefix + "/project-reference", params=params).status_code == 409
        changed = client.get(prefix + "/source-project-files").json()
        assert changed["targetId"] == "other" and changed["files"] == ["different.ts"]
        session["cwd"] = str(tmp_path / "unconfigured")
        assert client.get(prefix + "/project-reference", params=params).status_code == 409
        assert client.get(prefix + "/source-project-files").status_code == 409
        assert client.get(content_url, params=params_search).status_code == 409
        session["cwd"] = str(root)
        catalog.refresh()
        for action, status in (("archive", 200), ("trash", 404)):
            store.apply([{"id": task["id"], "revision": store.get(task["id"])["revision"]}], action, [session])
            assert client.get(prefix + "/source-project-files").status_code == status
            assert client.get(content_url, params=params_search).status_code == status
            assert client.get(prefix + "/project-reference", params=params).status_code == status
        assert store.runs() == []
        assert "PROJECT_CEDAR_851" in (root / "src/entry.ts").read_text()


def test_project_search_preview_and_immutable_task_snapshot(tmp_path):
    root = workspace(tmp_path)
    store = AttachmentStore(tmp_path / "attachments")
    files = ProjectFiles({"sample": {"workspace": root}}, store)
    assert files.search("sample", "entry ts") == {"files": ["src/entry.ts"], "hasMore": False, "matchMode": "fuzzy"}
    assert files.search("sample")["files"] == ["src/entry.ts"]
    preview = files.preview("sample", "src/entry.ts")
    assert "PROJECT_CEDAR_851" in preview["text"] and not preview["truncated"]
    snapshot = files.snapshot("task-a", "sample", preview["path"], preview["modified"])
    assert snapshot["source"]["path"] == "src/entry.ts" and "text" not in snapshot
    (root / "src" / "entry.ts").write_text("CHANGED")
    with pytest.raises(ValueError, match="已变更"):
        files.snapshot("task-a", "sample", preview["path"], preview["modified"])
    restored = AttachmentStore(store.root)
    assert restored.resolve("task-a", [snapshot["id"]])[0]["name"] == "src/entry.ts"
    assert "PROJECT_CEDAR_851" in restored.resolve("task-a", [snapshot["id"]])[0]["text"]
    with pytest.raises(ValueError):
        restored.resolve("task-b", [snapshot["id"]])
    for name in ("../outside.ts", str(tmp_path / "outside.ts"), "linked.ts", ".env", "ignored/hidden.ts", "credentials.json"):
        with pytest.raises(ValueError):
            files.preview("sample", name)
    with pytest.raises(ValueError):
        files.search("unconfigured")


def test_project_file_api_is_explicit_authenticated_and_never_executes(tmp_path):
    root = workspace(tmp_path)
    store = TaskStore()
    task = store.create({"title": "合成工程引用任务"}, "project-file-task")
    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail("Selecting a project file must never start an Agent")
    app = create_app(task_store=store, run_gateway=Gateway(),
                     run_targets={"sample": {"workspace": root, "label": "合成工程", "moduleId": "synthetic"}},
                     attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        prefix = f"/api/local-sessions/tasks/{task['id']}"
        assert client.get(prefix + "/project-files?targetId=sample").status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        assert client.get("/api/local-sessions/execution-options").json()["projectFiles"] is True
        found = client.get(prefix + "/project-files", params={"targetId": "sample", "q": "entry"})
        assert found.status_code == 200 and found.json()["files"] == ["src/entry.ts"]
        preview = client.get(prefix + "/project-file", params={"targetId": "sample", "path": "src/entry.ts"}).json()
        response = client.post(prefix + "/project-file-snapshots", json={key: preview[key] for key in ("targetId", "path", "modified")})
        assert response.status_code == 201
        snapshot = response.json()
        assert client.get(prefix + "/attachments/" + snapshot["id"]).content == (root / "src" / "entry.ts").read_bytes()
        assert client.get(prefix + "/attachments/" + snapshot["id"] + "/metadata").json()["source"]["path"] == "src/entry.ts"
        assert client.get(prefix + "/project-file", params={"targetId": "sample", "path": "../outside.ts"}).status_code == 422
        assert client.post(prefix + "/project-file-snapshots", json={"targetId": "sample", "path": "src/entry.ts", "modified": "stale"}).status_code == 409
        assert client.get("/api/local-sessions/tasks/missing-task/project-files?targetId=sample").status_code == 409
        assert store.runs(task["id"]) == []


def test_content_search_literal_unicode_limits_and_scope(tmp_path):
    root = workspace(tmp_path)
    (root / "src/entry.ts").write_text("// 🐱 测试 Foo.bar[1]\n// foo.bar[1]\n")
    (root / ".gitignore").write_text("ignored/\nsingle.ts\n")
    (root / "single.ts").write_text("Foo.bar[1]")
    for name in ("ignored/hidden.ts", "node_modules/hidden.ts", "runtime/hidden.ts", ".private/hidden.ts", "credentials.json"):
        (root / name).write_text("Foo.bar[1]")
    files = ProjectFiles({"sample": {"workspace": root}}, None)
    result = asyncio.run(files.search_content("sample", "foo.bar[1]"))
    assert result["stopped"] is None
    assert [(m["path"], m["line"]) for m in result["matches"]] == [("src/entry.ts", 1), ("src/entry.ts", 2)]
    hit = result["matches"][0]
    assert hit["column"] == 10 and hit["matchText"] == "Foo.bar[1]"
    assert len(asyncio.run(files.search_content("sample", "Foo.bar[1]", True))["matches"]) == 1
    assert not asyncio.run(files.search_content("sample", "OUTSIDE"))["matches"]
    (root / "src/many.ts").write_text("needle\n" * 110)
    capped = asyncio.run(files.search_content("sample", "needle"))
    assert len(capped["matches"]) == 100 and capped["stopped"] == "limit"
    for query in ("", "x\ny", "x" * 201):
        with pytest.raises(ValueError):
            asyncio.run(files.search_content("sample", query))


def test_content_search_endpoint_requires_active_task_and_no_execution(tmp_path):
    root = workspace(tmp_path)
    store = TaskStore()
    task = store.create({"title": "合成全文搜索"}, "content-search-task")
    app = create_app(task_store=store, run_gateway=object(),
        run_targets={"sample": {"workspace": root, "label": "合成工程", "moduleId": "synthetic"}}, attachment_root=tmp_path / "attachments")
    with TestClient(app) as client:
        url = f"/api/local-sessions/tasks/{task['id']}/project-search"
        params = {"targetId": "sample", "q": "PROJECT_CEDAR"}
        assert client.get(url, params=params).status_code == 401
        client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
        response = client.get(url, params=params)
        assert response.status_code == 200 and response.json()["matches"][0]["path"] == "src/entry.ts"
        assert client.get(url, params={**params, "targetId": "elsewhere"}).status_code == 422
        assert client.get(url, params={**params, "q": ""}).status_code == 422
        assert client.get(url.replace(task["id"], "missing"), params=params).status_code == 409
        assert store.runs(task["id"]) == []
