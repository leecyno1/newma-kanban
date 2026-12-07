from collections import Counter
import json
import sqlite3
from pathlib import Path
import pytest

from newma_workflow.workflow_runtime.local_sessions import catalog as module


def source_fixture(home):
    for tool in ("claude", "qoder"):
        folder = home / f".{tool}/projects/demo"
        folder.mkdir(parents=True)
        for sid in ("selected", "other"):
            (folder / f"{sid}.jsonl").write_text(json.dumps({"type": "user", "sessionId": sid,
                "cwd": str(home), "entrypoint": "cli", "message": {"content": sid}}) + "\n")
    root = home / ".codex"
    (root / "sessions").mkdir(parents=True)
    with sqlite3.connect(root / "state_5.sqlite") as db:
        db.execute("CREATE TABLE threads(id,title,cwd,updated_at,source,model,rollout_path,archived)")
        for sid in ("selected", "other"):
            path = root / f"sessions/{sid}.jsonl"
            path.write_text(json.dumps({"type": "session_meta", "payload": {"id": sid}}))
            db.execute("INSERT INTO threads VALUES (?,?,?,0,'cli','test',?,0)", (sid, sid, str(home), str(path)))
    root = home / ".hermes"
    root.mkdir()
    with sqlite3.connect(root / "state.db") as db:
        db.execute("CREATE TABLE sessions(id,title,cwd,model,source,pinned,last_activity_at,started_at,archived,hidden)")
        db.executemany("INSERT INTO sessions VALUES (?,?,?,'test','cli',0,1,1,0,0)", [(sid, sid, str(home)) for sid in ("selected", "other")])
    root = home / ".local/share/opencode"
    root.mkdir(parents=True)
    with sqlite3.connect(root / "opencode.db") as db:
        db.execute("CREATE TABLE session(id,title,directory,time_updated,time_archived,parent_id)")
        db.executemany("INSERT INTO session VALUES (?,?,?,1,NULL,NULL)", [(sid, sid, str(home)) for sid in ("selected", "other")])
    root = home / ".openclaw/agents/main/sessions"
    root.mkdir(parents=True)
    (root / "sessions.json").write_text(json.dumps({sid: {"sessionId": sid, "displayName": sid,
        "cwd": str(home), "updatedAt": 1} for sid in ("selected", "other")}))


@pytest.mark.parametrize("tool", module.TOOLS)
def test_selected_refresh_rereads_source_and_process_state_without_scanning_other_providers(tmp_path, monkeypatch, tool):
    source_fixture(tmp_path)
    owners = []
    c = module.Catalog(tmp_path, process_reader=lambda: list(owners))
    selected_id = next(row["id"] for row in c.refresh()["sessions"] if row["tool"] == tool and row["nativeId"] == "selected")
    unrelated = {key: record for key, record in c.records.items() if key != selected_id}
    if tool in {"claude", "qoder"}:
        path = tmp_path / f".{tool}/projects/demo/selected.jsonl"
        with path.open("a") as stream:
            stream.write(json.dumps({"customTitle": "Updated selected"}) + "\n")
    elif tool == "openclaw":
        path = tmp_path / ".openclaw/agents/main/sessions/sessions.json"
        values = json.loads(path.read_text()); values["selected"]["displayName"] = "Updated selected"
        path.write_text(json.dumps(values))
    else:
        path, table = {"codex": (tmp_path / ".codex/state_5.sqlite", "threads"),
            "hermes": (tmp_path / ".hermes/state.db", "sessions"),
            "opencode": (tmp_path / ".local/share/opencode/opencode.db", "session")}[tool]
        with sqlite3.connect(path) as db:
            db.execute(f"UPDATE {table} SET title='Updated selected' WHERE id='selected'")
    owners.append({"tool": tool, "pid": 1234, "cwd": str(tmp_path)})
    expected = next(row for row in module.Catalog(tmp_path, process_reader=lambda: list(owners)).refresh()["sessions"] if row["id"] == selected_id)
    monkeypatch.setattr(c, "refresh", lambda: pytest.fail("selected read scanned the whole catalog"))
    for other in set(module.TOOLS) - {tool}:
        if other not in {"claude", "qoder"}:
            monkeypatch.setattr(c, "_" + other, lambda *a, **kw: pytest.fail("unrelated provider was read"))
    calls = []
    original = module.query
    monkeypatch.setattr(module, "query", lambda path, sql, params=(): (calls.append((sql, params)), original(path, sql, params))[1])
    result = c.refresh_session(selected_id)
    assert result == expected and result["title"] == "Updated selected" and result["ownerDetected"]
    assert all(c.records[key] is record for key, record in unrelated.items())
    assert all(params == ("selected",) for sql, params in calls if not sql.startswith("PRAGMA"))


def test_selected_jsonl_disappearance_or_identity_change_does_not_reuse_old_status(tmp_path, monkeypatch):
    source_fixture(tmp_path)
    c = module.Catalog(tmp_path, process_reader=lambda: [])
    c.refresh()
    path = tmp_path / ".qoder/projects/demo/selected.jsonl"
    path.write_text(json.dumps({"type": "user", "sessionId": "different", "cwd": str(tmp_path), "message": {"content": "different"}}))
    assert c.refresh_session("qoder:selected") is None
    assert "qoder:different" not in c.records
    c.refresh()
    path.unlink()
    assert c.refresh_session("qoder:different") is None



def test_codex_home_selects_only_absolute_explicit_profile(tmp_path):
    custom = tmp_path / "selected"
    assert module.codex_source_root(tmp_path, {"CODEX_HOME": str(custom)}) == custom
    assert module.codex_source_root(tmp_path, {}) == tmp_path / ".codex"
    assert module.codex_source_root(tmp_path, {"CODEX_HOME": ""}) == tmp_path / ".codex"
    with pytest.raises(ValueError):
        module.codex_source_root(tmp_path, {"CODEX_HOME": "relative"})


def test_default_catalog_honors_environment_but_explicit_test_home_is_isolated(tmp_path, monkeypatch):
    custom = tmp_path / "selected"
    monkeypatch.setenv("CODEX_HOME", str(custom))
    monkeypatch.setattr(module.Path, "home", lambda: tmp_path)
    assert module.Catalog(process_reader=lambda: []).codex_root == custom
    assert module.Catalog(tmp_path, process_reader=lambda: []).codex_root == tmp_path / ".codex"
    monkeypatch.setenv("CODEX_HOME", "relative")
    with pytest.raises(ValueError):
        module.Catalog(process_reader=lambda: [])


def test_codex_default_profile_identity_is_preserved_when_selected_via_symlink(tmp_path):
    default = tmp_path / ".codex"
    default.mkdir()
    link = tmp_path / "same-profile"
    link.symlink_to(default, target_is_directory=True)
    selected = module.Catalog(tmp_path, process_reader=lambda: [], codex_root=link)
    assert selected.card("codex", "thread-1", "title", str(tmp_path), 1)["id"] == "codex:thread-1"


def test_preferred_cli_does_not_search_path(tmp_path, monkeypatch):
    binary = tmp_path / '.local/bin/qodercli'
    binary.parent.mkdir(parents=True)
    binary.write_text('#!/bin/sh\n')
    binary.chmod(0o700)
    searches = []
    monkeypatch.setattr(module.shutil, 'which', lambda name: searches.append(name))
    assert module.executable('qoder', tmp_path) == str(binary)
    assert searches == []
    binary.unlink()
    assert module.executable('qoder', tmp_path) is None
    assert searches == ['qodercli']


def test_cli_discovery_shared_per_refresh_but_not_across_refreshes(tmp_path, monkeypatch):
    catalog = module.Catalog(tmp_path, process_reader=lambda: [])
    calls = Counter()
    installed = True

    def executable(tool, home):
        calls[tool] += 1
        return '/mock/cli' if installed else None

    def cards(tool):
        for index in range(80):
            catalog.card(tool, str(index), 'Synthetic', str(tmp_path), 0, native_source='cli')

    monkeypatch.setattr(module, 'executable', executable)
    monkeypatch.setattr(catalog, '_jsonl', cards)
    first = catalog.refresh()
    assert len(first['sessions']) == 160
    assert all(row['replySupported'] for row in first['sessions'])
    assert calls == Counter({tool: 1 for tool in module.TOOLS})
    installed = False
    second = catalog.refresh()
    assert all(not row['replySupported'] and row['replyReason'] == 'CLI 未安装' for row in second['sessions'])
    assert all(not row['installed'] for row in second['providers'])
    assert calls == Counter({tool: 2 for tool in module.TOOLS})


def test_codex_source_root_is_resolved_once_per_scan(tmp_path, monkeypatch):
    root = tmp_path / '.codex'
    root.mkdir()
    (root / 'state_5.sqlite').touch()
    allowed = root / 'sessions'
    rows = [dict(id=str(i), title='Synthetic', cwd=str(tmp_path), updated_at=0,
                 source='cli', model=None, rollout_path=str(allowed / f'{i}.jsonl')) for i in range(80)]
    monkeypatch.setattr(module, 'query', lambda path, sql: [{'name': 'model'}] if sql.startswith('PRAGMA') else rows)
    resolve = Path.resolve
    resolutions = []

    def tracked(path, *args, **kwargs):
        resolutions.append(path)
        return resolve(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'resolve', tracked)
    catalog = module.Catalog(tmp_path, process_reader=lambda: [])
    catalog._codex()
    assert len(catalog.records) == 80
    assert resolutions.count(allowed) == 1
    assert all(record['path'] is not None for record in catalog.records.values())
    rows[0]['rollout_path'] = str(tmp_path / 'outside.jsonl')
    catalog._codex()
    assert catalog.records['codex:0']['path'] is None
    assert resolutions.count(allowed) == 2
