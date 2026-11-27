import asyncio

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.history import search_board_history
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from test_task_history import Gateway, add_run


def test_board_search_pages_runs_without_native_catalog_reads_or_task_writes():
    store, gateway = TaskStore(), Gateway()
    for index in range(11):
        task = store.create({"title": f"任务 {index}", "tool": "codex"}, f"board-search-{index:03}")
        run = add_run(store, task["id"], f"board-run-{index:03}", answer="MATCH 后备回复")
        gateway.events[run["gatewayTaskId"]] = [{"kind": "text-delta", "itemId": "a", "delta": "😀MATCH 内容"},
            {"kind": "reasoning", "text": "PRIVATE_ONLY"}]
    before = store.list(view="all")
    first = asyncio.run(search_board_history(store, gateway, "match"))
    assert first["totalRuns"] == 11 and first["scannedRuns"] == 8 and first["nextCursor"]
    assert len(first["matches"]) == 8
    assert first["matches"][0]["task"]["id"] == "board-search-010"
    assert first["matches"][0]["anchor"] == "text:a"
    assert first["matches"][0]["matchStart"] == 2
    second = asyncio.run(search_board_history(store, gateway, "match", before=first["nextCursor"]))
    assert second["scannedRuns"] == 3 and second["nextCursor"] is None
    assert len({m["runId"] for m in first["matches"] + second["matches"]}) == 11
    assert not asyncio.run(search_board_history(store, gateway, "PRIVATE_ONLY"))["matches"]
    assert store.list(view="all") == before
    assert len(store.runs()) == 11
    store.close()


def test_board_search_only_includes_organized_records_when_requested_and_rejects_bad_cursor():
    store, gateway = TaskStore(), Gateway()
    for disposition in ["active", "archive", "trash"]:
        task = store.create({"title": disposition, "tool": "claude"}, "search-" + disposition)
        add_run(store, task["id"], "run-" + disposition, native=False, answer="VISIBLE")
        if disposition != "active":
            task = store.get(task["id"])
            store.apply([{"id": task["id"], "revision": task["revision"]}], disposition)
    visible = asyncio.run(search_board_history(store, gateway, "VISIBLE"))
    assert [m["task"]["disposition"] for m in visible["matches"]] == ["active"]
    all_records = asyncio.run(search_board_history(store, gateway, "VISIBLE", include_organized=True))
    assert {m["task"]["disposition"] for m in all_records["matches"]} == {"active", "archive", "trash"}
    assert all_records["totalRuns"] == 3
    with pytest.raises(ValueError):
        asyncio.run(search_board_history(store, gateway, "VISIBLE", before="run-archive"))
    store.close()


def test_board_search_route_uses_existing_local_auth_and_never_scans_source_catalog():
    class Catalog:
        def refresh(self):
            raise AssertionError("Search must not scan original CLI conversations")

    store = TaskStore()
    task = store.create({"title": "合成搜索"}, "route-board-search")
    add_run(store, task["id"], "route-search-run", native=False, answer="VISIBLE")
    with TestClient(create_app(catalog=Catalog(), task_store=store, run_gateway=Gateway())) as client:
        path = "/api/local-sessions/history"
        assert client.get(path, params={"q": "VISIBLE"}).status_code == 401
        headers = {"X-Local-Session-Token": client.get("/api/local-session-connection").json()["token"]}
        response = client.get(path, params={"q": "VISIBLE"}, headers=headers)
        assert response.status_code == 200 and response.json()["matches"][0]["task"]["id"] == task["id"]
        assert client.get(path, params={"q": "VISIBLE"}, headers={**headers, "Origin": "https://other.test"}).status_code == 403
        for params in [{"q": " "}, {"q": "x" * 201}, {"q": "VISIBLE", "before": "missing"}]:
            assert client.get(path, params=params, headers=headers).status_code == 422
    store.close()


def test_board_search_caps_matches_but_reports_unavailable_runs_in_the_whole_page():
    store, gateway = TaskStore(), Gateway()
    task = store.create({"title": "合成上限"}, "search-limit-task")
    missing = add_run(store, task["id"], "missing-history-run", answer="MATCH 后备")
    gateway.events[missing["gatewayTaskId"]] = RuntimeError("private failure")
    large = add_run(store, task["id"], "many-matches-run")
    gateway.events[large["gatewayTaskId"]] = [{"kind": "text", "itemId": str(index), "text": "MATCH"} for index in range(120)]
    result = asyncio.run(search_board_history(store, gateway, "MATCH"))
    assert len(result["matches"]) == 100 and result["hasMore"] is True
    assert result["scannedRuns"] == 2 and result["unavailableRuns"] == 1
    assert result["nextCursor"] is None
    assert "private failure" not in str(result)
    store.close()
