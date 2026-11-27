import asyncio
from types import SimpleNamespace

from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.history import search_history
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


class Gateway:
    def __init__(self):
        self.events, self.reads = {}, []

    async def list_events(self, task_id):
        self.reads.append(task_id)
        value = self.events.get(task_id, [])
        if isinstance(value, Exception):
            raise value
        return [SimpleNamespace(data=d, type=d.get("_eventType", "progress")) for d in value]

    async def create(self, *_args, **_kwargs):
        raise AssertionError("Search must never execute a task")


def add_run(store, task_id, run_id, *, native=True, answer=""):
    task = store.get(task_id)
    run, _ = store.reserve_run(task_id, {"requestId": run_id, "revision": task["revision"], "targetId": "sample",
                                        "adapter": "codex-native" if native else "qoder-cli", "model": "synthetic"})
    return store.update_run(run["id"], gatewayTaskId="gateway-" + run_id, status="completed", answer=answer)


def fixture():
    store = TaskStore()
    task = store.create({"title": "合成任务", "description": "冻结需求 SEARCH_REQUEST"}, "history-task-123")
    return store, task, Gateway()


def test_search_reassembles_visible_deltas_and_finds_frozen_requests_tools_questions_and_patches():
    store, task, gateway = fixture()
    older = add_run(store, task["id"], "older-run-123")
    add_run(store, task["id"], "newer-run-123", native=False, answer="最近结果")
    gateway.events[older["gatewayTaskId"]] = [
        {"kind": "text-delta", "itemId": "a", "delta": "SEARCH_"},
        {"kind": "text-delta", "itemId": "a", "delta": "ANSWER"},
        {"kind": "tool", "itemId": "t", "name": "shell", "status": "running"},
        {"kind": "tool-output", "itemId": "t", "delta": "SEARCH_"},
        {"kind": "tool-output", "itemId": "t", "delta": "TOOL"},
        {"kind": "tool", "itemId": "t", "name": "shell", "status": "completed"},
        {"kind": "file-change", "itemId": "f", "changes": [{"path": "sample.ts", "diff": "+SEARCH_PATCH"}]},
        {"kind": "approval", "approvalId": "p", "details": "SEARCH_APPROVAL"},
        {"kind": "question", "questionId": "q", "questions": [{"question": "选择范围？", "options": [{"label": "小范围"}]}]},
        {"kind": "question-resolved", "questionId": "q", "answers": [["SEARCH_CHOICE"]]},
        {"kind": "reasoning", "text": "PRIVATE_REASONING"},
    ]
    revision = store.get(task["id"])["revision"]
    for word, anchor in [("SEARCH_ANSWER", "text:a"), ("SEARCH_TOOL", "tool:t"), ("SEARCH_PATCH", "file:f"),
                         ("SEARCH_APPROVAL", "approval:p"), ("SEARCH_CHOICE", "question:q"), ("SEARCH_REQUEST", "request")]:
        result = asyncio.run(search_history(store, gateway, task["id"], word))
        assert any(m["runId"] == older["id"] and m["anchor"] == anchor for m in result["matches"])
        assert not result["hasMore"] and result["scannedRuns"] == 2 and not result["unavailableRuns"]
    assert not asyncio.run(search_history(store, gateway, task["id"], "PRIVATE_REASONING"))["matches"]
    assert store.get(task["id"])["revision"] == revision
    assert len(store.runs(task["id"])) == 2
    store.close()


def test_search_retains_public_child_reply_when_tool_progress_and_final_output_change():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "child-history-123")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "running", "output": "开始"},
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "running", "childOutput": "CHILD_SEARCH_TEXT"},
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "completed", "output": "已结束"},
    ]
    found = asyncio.run(search_history(store, gateway, task["id"], "CHILD_SEARCH_TEXT"))
    assert [item["anchor"] for item in found["matches"]] == ["tool:child"]
    store.close()


def test_search_finds_earlier_child_reply_after_a_later_reply():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "child-messages-123")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "running", "childMessageId": "1", "childOutput": "FIRST_UNIQUE"},
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "running", "childMessageId": "2", "childOutput": "SECOND_UNIQUE"},
    ]
    found = asyncio.run(search_history(store, gateway, task["id"], "FIRST_UNIQUE"))
    assert [item["anchor"] for item in found["matches"]] == ['child:["child","1"]']
    store.close()


def test_child_reply_history_search_finds_replies_beyond_the_live_twenty_message_window():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "child-bounded-123")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "tool", "itemId": "child", "name": "子任务", "status": "running", "childMessageId": str(i), "childOutput": f"CHILD_ITEM_{i:02d}"}
        for i in range(1, 22)
    ]
    found = asyncio.run(search_history(store, gateway, task["id"], "CHILD_ITEM_01"))
    assert [item["anchor"] for item in found["matches"]] == ['child:["child","1"]']
    assert found["limitedChildRuns"] == 0
    assert asyncio.run(search_history(store, gateway, task["id"], "CHILD_ITEM_02"))["matches"]
    store.close()


def test_child_search_uses_latest_snapshots_and_reports_the_replay_window_limit():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "child-many-123")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "tool", "itemId": "child", "name": "子任务", "childMessageId": str(i), "childOutput": f"ITEM_{i:03d}"}
        for i in range(1, 202)
    ] + [{"kind": "tool", "itemId": "child", "childMessageId": "2", "childOutput": "REVISED_REPLY"}]
    missing = asyncio.run(search_history(store, gateway, task["id"], "ITEM_001"))
    assert not missing["matches"] and missing["limitedChildRuns"] == 1
    assert not asyncio.run(search_history(store, gateway, task["id"], "ITEM_002"))["matches"]
    assert asyncio.run(search_history(store, gateway, task["id"], "REVISED_REPLY"))["matches"][0]["anchor"] == 'child:["child","2"]'
    store.close()


def test_child_search_character_budget_matches_browser_utf16_units():
    from newma_workflow.workflow_runtime.local_sessions.history import VisibleBlocks
    blocks = VisibleBlocks()
    for identity, text in [("1", "FIRST_UNIQUE" + "😀" * 50000), ("2", "NEXT_UNIQUE" + "😀" * 50000)]:
        blocks.add(SimpleNamespace(type="progress", data={"kind": "tool", "itemId": "child", "childMessageId": identity, "childOutput": text}))
    values = {anchor: text for anchor, _, text in blocks.blocks({"request": {}})}
    assert 'child:["child","1"]' not in values
    assert values['child:["child","2"]'].startswith("NEXT_UNIQUE")
    assert blocks.child_history_limited is True


def test_streamed_text_and_summary_are_reassembled_without_repeated_concatenation():
    from newma_workflow.workflow_runtime.local_sessions.history import VisibleBlocks
    class Fragment(str):
        count = 0
        def __radd__(self, left):
            Fragment.count += 1
            return left + str(self)
    blocks = VisibleBlocks()
    for _ in range(1000):
        blocks.add(SimpleNamespace(type="progress", data={"kind": "text-delta", "itemId": "a", "delta": Fragment("a")}))
        blocks.add(SimpleNamespace(type="progress", data={"kind": "summary-delta", "itemId": "b", "summaryIndex": 0, "delta": Fragment("b")}))
    result = {anchor: text for anchor, _, text in blocks.blocks({"request": {}})}
    assert result["text:a"] == "a" * 1000 and result["summary:b"] == "b" * 1000 and Fragment.count == 0


def test_paged_search_combines_visible_text_across_page_boundary():
    store, task, _ = fixture()
    add_run(store, task["id"], "paged-run-123")
    class PagedGateway:
        calls = []
        async def list_events(self, *_): raise AssertionError("unbounded read")
        async def list_events_page(self, task_id, after, limit):
            self.calls.append(after)
            return [SimpleNamespace(task_id=task_id, sequence=i, type="progress", data={"kind": "text-delta", "itemId": "answer",
                    "delta": "CROSS_" if i == 64 else "PAGE" if i == 65 else "x"}) for i in range(after + 1, min(65, after + limit) + 1)]
    gateway = PagedGateway()
    result = asyncio.run(search_history(store, gateway, task["id"], "CROSS_PAGE"))
    assert result["matches"][0]["anchor"] == "text:answer" and gateway.calls == [0, 64]
    store.close()


def test_search_targets_each_native_message_without_merging_across_tool_steps():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "timeline-run-123", answer="combined fallback")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "text", "itemId": "20", "text": "先核验 MATCH"},
        {"kind": "tool", "itemId": "t", "name": "检查", "output": "done"},
        {"kind": "text", "itemId": "2", "text": "结论 MATCH"},
    ]
    result = asyncio.run(search_history(store, gateway, task["id"], "MATCH"))
    assert [m["anchor"] for m in result["matches"]] == ["text:20", "text:2"]
    assert not asyncio.run(search_history(store, gateway, task["id"], "combined fallback"))["matches"]
    store.close()


def test_search_indexes_only_displayed_process_summary_parts_and_snapshot_replaces_deltas():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "summary-run-123")
    gateway.events[run["gatewayTaskId"]] = [
        {"kind": "summary-delta", "itemId": "a", "summaryIndex": 0, "delta": "OLD_VALUE"},
        {"kind": "summary", "itemId": "a", "parts": ["可见 SEARCH_SUMMARY", "另一段 SEARCH_SUMMARY"]},
        {"kind": "summary-delta", "itemId": "a", "summaryIndex": 0, "delta": "LATE_VALUE"},
        {"kind": "summary-delta", "itemId": "b", "summaryIndex": 1, "delta": "片段"},
        {"kind": "summary-delta", "itemId": "b", "summaryIndex": 1, "delta": "拼接 DELTA_FOUND"},
        {"kind": "summary-delta", "itemId": "b", "summaryIndex": -1, "delta": "INVALID_INDEX"},
        {"kind": "reasoning", "itemId": "private", "text": "PRIVATE_REASONING"},
        {"_eventType": "completed"},
        {"kind": "summary-delta", "itemId": "b", "summaryIndex": 1, "delta": "AFTER_TERMINAL"},
    ]
    found = asyncio.run(search_history(store, gateway, task["id"], "SEARCH_SUMMARY"))["matches"]
    assert len(found) == 1 and found[0]["anchor"] == "summary:a" and found[0]["label"] == "过程摘要"
    assert asyncio.run(search_history(store, gateway, task["id"], "DELTA_FOUND"))["matches"][0]["anchor"] == "summary:b"
    for word in ("OLD_VALUE", "LATE_VALUE", "INVALID_INDEX", "PRIVATE_REASONING", "AFTER_TERMINAL"):
        assert not asyncio.run(search_history(store, gateway, task["id"], word))["matches"]
    store.close()


def test_literal_unicode_search_and_snippet_offsets_and_all_older_runs():
    store, task, gateway = fixture()
    older = add_run(store, task["id"], "literal-run-123", native=False, answer="前缀" * 70 + "[显卡].价格İ" + "后缀" * 100)
    for i in range(12):
        add_run(store, task["id"], "newer-run-" + str(i), native=False, answer="其他结果")
    result = asyncio.run(search_history(store, gateway, task["id"], "[显卡].价格İ"))
    hit, = result["matches"]
    assert hit["runId"] == older["id"] and hit["snippet"][hit["matchStart"]:hit["matchEnd"]] == "[显卡].价格İ"
    assert hit["snippet"].startswith("…") and hit["snippet"].endswith("…")
    assert result["totalRuns"] == result["scannedRuns"] == 13 and not gateway.reads
    add_run(store, task["id"], "emoji-run-123", native=False, answer="😀🤖 priceNEEDLE")
    emoji, = asyncio.run(search_history(store, gateway, task["id"], "NEEDLE"))["matches"]
    assert emoji["matchStart"] == 10 and emoji["matchEnd"] == 16
    store.close()


def test_search_caps_results_and_reports_unavailable_process_without_leaking_errors():
    store, task, gateway = fixture()
    run = add_run(store, task["id"], "many-items-123", answer="VISIBLE_RESULT")
    gateway.events[run["gatewayTaskId"]] = [{"kind": "tool", "itemId": str(i), "name": "MATCH", "output": str(i)} for i in range(105)]
    result = asyncio.run(search_history(store, gateway, task["id"], "MATCH"))
    assert len(result["matches"]) == 100 and result["hasMore"]
    gateway.events[run["gatewayTaskId"]] = RuntimeError("private connection detail")
    result = asyncio.run(search_history(store, gateway, task["id"], "VISIBLE_RESULT"))
    assert len(result["matches"]) == 1 and result["unavailableRuns"] == 1
    assert "private connection" not in str(result)
    store.close()


def test_history_endpoint_auth_scope_validation_and_archived_history():
    store, task, gateway = fixture()
    add_run(store, task["id"], "endpoint-run-123", native=False, answer="HISTORY_ENDPOINT_OK")
    native = add_run(store, task["id"], "summary-endpoint-run")
    gateway.events[native["gatewayTaskId"]] = [{"kind": "summary", "itemId": "s", "parts": ["VISIBLE_SUMMARY_ENDPOINT"]},
                                               {"kind": "reasoning", "text": "PRIVATE_ENDPOINT"}]
    row = store.get(task["id"])
    store.apply([{"id": row["id"], "revision": row["revision"]}], "archive")

    class Catalog:
        def refresh(self):
            return {"sessions": [], "providers": [], "processError": False}

    with TestClient(create_app(catalog=Catalog(), task_store=store, run_gateway=gateway)) as client:
        path = "/api/local-sessions/tasks/" + task["id"] + "/history"
        assert client.get(path, params={"q": "HISTORY"}).status_code == 401
        headers = {"X-Local-Session-Token": client.get("/api/local-session-connection").json()["token"]}
        response = client.get(path, params={"q": "HISTORY"}, headers=headers)
        assert response.status_code == 200 and response.json()["matches"][0]["anchor"] == "answer"
        summary = client.get(path, params={"q": "VISIBLE_SUMMARY_ENDPOINT"}, headers=headers)
        assert summary.status_code == 200 and summary.json()["matches"][0]["anchor"] == "summary:s"
        assert client.get(path, params={"q": "PRIVATE_ENDPOINT"}, headers=headers).json()["matches"] == []
        assert client.get(path, params={"q": "HISTORY"}, headers={**headers, "Origin": "https://untrusted.test"}).status_code == 403
        assert client.get(path.replace(task["id"], "missing-task-123"), params={"q": "HISTORY"}, headers=headers).status_code == 404
        for query in ["", "   ", "q" * 201]:
            assert client.get(path, params={"q": query}, headers=headers).status_code == 422
        assert store.get(task["id"])["disposition"] == "archive"
    store.close()
