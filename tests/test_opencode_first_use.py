"""Board Gateway assembly checks for databases first created after startup."""
import asyncio
import importlib.util
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
import httpx

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "modules/workflow-center/backend"))
spec = importlib.util.spec_from_file_location("board_gateway", ROOT / "scripts/serve-kanban-local.py")
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)


def seed(database, workspace, title):
    with sqlite3.connect(database) as db:
        db.execute("CREATE TABLE session(id, slug, directory, title, version, time_created, time_updated)")
        db.execute("CREATE TABLE message(id, session_id, time_created, data)")
        db.execute("INSERT INTO session VALUES('ses_same','fixture',?,?,'1.19.4',1,1)", (str(workspace), title))


@pytest.mark.parametrize("filename", ["opencode.db", "opencode-local.db"])
def test_live_and_history_discover_database_after_startup(tmp_path, filename):
    root = tmp_path / "opencode"
    history = gateway.BoardOpenCodeSource(root)
    live = gateway.build_live_opencode("http://127.0.0.1:1", {"NEWMA_DESK_OPENCODE_LIVE_PASSWORD": "fixture"},
                                       tmp_path / "receipts.sqlite", root)
    try:
        assert history.scope() is None
        with pytest.raises(ValueError, match="缺少"):
            live.bind_store()
        assert not root.exists()
        root.mkdir()
        selected = root / filename
        seed(selected, tmp_path, "first")
        with ThreadPoolExecutor(max_workers=4) as pool:
            connections = list(pool.map(lambda _: live.bind_store(), range(8)))
        assert all(bound is connections[0] for bound in connections)
        assert connections[0].store_scope == history.scope()
        alternate = root / ("opencode-local.db" if filename == "opencode.db" else "opencode.db")
        seed(alternate, tmp_path, "other")
        assert history.read("ses_same", tmp_path)["info"]["title"] == "first"
        selected.unlink()
        with pytest.raises(ValueError, match="不可读"):
            history.read("ses_same", tmp_path)
        assert history.scope() == connections[0].store_scope
        selected.symlink_to(alternate)
        with pytest.raises(ValueError, match="重定向"):
            history.read("ses_same", tmp_path)
    finally:
        asyncio.run(live.close())


def test_board_cannot_confirm_idle_when_a_native_approval_cannot_be_projected(tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.source_live_routes import source_live_completion_block

    paths = {
        "/global/health": {"healthy": True, "version": gateway.OpenCodeLive.VERSION},
        "/session/ses_same": {"id": "ses_same", "directory": str(tmp_path)},
        "/session/status": {}, "/question": [], "/session/ses_same/message": [],
        "/permission": [{"sessionID": "ses_same", "id": "unexpected", "permission": "edit"}],
    }

    async def check():
        connection = gateway.build_live_opencode("http://127.0.0.1:1", {"NEWMA_DESK_OPENCODE_LIVE_PASSWORD": "fixture"},
                                                tmp_path / "receipts.sqlite", tmp_path).connection
        await connection.client.aclose()
        connection.client = httpx.AsyncClient(base_url="http://127.0.0.1:1", transport=httpx.MockTransport(
            lambda request: httpx.Response(200, json=paths[request.url.path])))
        try:
            live = gateway.BoardOpenCodeLive(connection, tmp_path / "receipts.sqlite", "a" * 64)
            assert source_live_completion_block(await live.view("ses_same", tmp_path))
            paths["/permission"] = []
            assert not source_live_completion_block(await live.view("ses_same", tmp_path))
        finally:
            await connection.client.aclose()

    asyncio.run(check())
