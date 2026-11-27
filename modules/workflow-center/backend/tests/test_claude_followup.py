import asyncio
from types import SimpleNamespace

import pytest

from test_board_runs import fixture, TARGETS
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def queued_fixture(path=":memory:"):
    store, task, request, gateway, _ = fixture(path)
    request["adapter"] = "claude-native"
    run, _ = store.reserve_run(task["id"], request)
    store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123", nativeThreadId="native-source")
    runs = BoardRuns(store, gateway, TARGETS, [{"id": "claude-native", "queuedInput": True, "cancelQueuedInput": True}])
    message = {"requestId": "followup-message", "expectedTurnId": "native-turn", "text": "合成接续需求"}
    return store, task, run, gateway, runs, message


@pytest.mark.parametrize("adapter", ["claude-native", "opencode-native"])
def test_declared_multi_queue_limit_keeps_each_receipt_and_frees_withdrawn_slot(adapter):
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        store.update_run(run["id"], request={**run["request"], "adapter": adapter})
        runs.adapters = [{"id": adapter, "queuedInput": True, "queuedInputLimit": 5, "cancelQueuedInput": True}]
        calls = []
        async def enqueue(*args):
            calls.append(args)
            return {"status": "queued", "turnId": "native-turn"}
        async def withdraw(_task, identifier):
            return {"status": "cancelled", "requestId": identifier}
        gateway.queue_input, gateway.cancel_input = enqueue, withdraw
        try:
            for index in range(5):
                receipt = await runs.append_input(task["id"], run["id"], {**message, "requestId": f"multi-{index}"})
                assert receipt["status"] == "queued"
            with pytest.raises(ValueError):
                await runs.append_input(task["id"], run["id"], {**message, "requestId": "overflow"})
            first = await runs.append_input(task["id"], run["id"], {**message, "requestId": "multi-0"})
            assert first["status"] == "queued" and len(calls) == 5
            await runs.cancel_input(task["id"], run["id"], "multi-2")
            await runs.append_input(task["id"], run["id"], {**message, "requestId": "replacement"})
            assert len(calls) == 6 and store.run(run["id"])["inputs"]["multi-2"]["status"] == "cancelled"
            store.save_run_input(run["id"], {**message, "requestId": "unknown", "status": "unconfirmed", "error": "", "createdAt": ""})
            with pytest.raises(ValueError, match="待核验"):
                await runs.append_input(task["id"], run["id"], {**message, "requestId": "blocked"})
        finally:
            await runs.close(); store.close()
    asyncio.run(check())


def test_queued_input_is_explicit_single_and_idempotent():
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        calls = []
        async def enqueue(*args):
            calls.append(args)
            assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "unconfirmed"
            return {"status": "queued", "turnId": "native-turn"}
        gateway.queue_input = enqueue
        receipt = await runs.append_input(task["id"], run["id"], message)
        assert receipt["status"] == "queued"
        assert await runs.append_input(task["id"], run["id"], message) == receipt
        for changed in ({"requestId": "another"}, {"text": "changed"}):
            with pytest.raises(ValueError):
                await runs.append_input(task["id"], run["id"], {**message, **changed})
        assert calls == [("gateway-owned-123", "native-turn", "followup-message", "合成接续需求")]
        await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("native_status", ["delivered", "rejected", "cancelled"])
def test_native_receipt_wins_race_with_late_http_queue_response(native_status):
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        async def enqueue(*args):
            event = SimpleNamespace(data={"kind": "input-state", "requestId": message["requestId"], "status": native_status, "error": ""})
            runs._settle_queued_inputs(store.run(run["id"]), [event])
            return {"status": "queued", "turnId": "native-turn"}
        gateway.queue_input = enqueue
        receipt = await runs.append_input(task["id"], run["id"], message)
        assert receipt["status"] == native_status
        assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == native_status
        await runs.close(); store.close()
    asyncio.run(check())


def test_observer_reconciles_native_delivery_before_terminal_result():
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        async def enqueue(*args):
            return {"status": "queued", "turnId": "native-turn"}
        gateway.queue_input = enqueue
        await runs.append_input(task["id"], run["id"], message)
        gateway.status = "completed"
        async def events(*args):
            return [SimpleNamespace(data={"kind": "input-state", "requestId": "foreign", "status": "rejected"}),
                SimpleNamespace(data={"kind": "input-state", "requestId": message["requestId"], "status": "queued"}),
                SimpleNamespace(data={"kind": "input-state", "requestId": message["requestId"], "status": "delivered", "error": ""})]
        gateway.list_events = events
        await runs._observe(run["id"])
        assert store.run(run["id"])["status"] == "completed"
        assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "delivered"
        assert await runs.append_input(task["id"], run["id"], message) == store.run(run["id"])["inputs"][message["requestId"]]
        await runs.close(); store.close()
    asyncio.run(check())


def test_withdraw_persists_and_duplicate_cancel_or_enqueue_never_resends():
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        calls = []
        async def enqueue(*args):
            return {"status": "queued", "turnId": "native-turn"}
        async def withdraw(*args):
            calls.append(args)
            return {"status": "cancelled", "requestId": message["requestId"]}
        gateway.queue_input, gateway.cancel_input = enqueue, withdraw
        queued = await runs.append_input(task["id"], run["id"], message)
        for tid, rid, mid in [("foreign", run["id"], message["requestId"]), (task["id"], "foreign", message["requestId"]), (task["id"], run["id"], "foreign")]:
            with pytest.raises(ValueError):
                await runs.cancel_input(tid, rid, mid)
        cancelled = await runs.cancel_input(task["id"], run["id"], message["requestId"])
        assert cancelled["status"] == "cancelled" and cancelled["text"] == message["text"]
        assert await runs.cancel_input(task["id"], run["id"], message["requestId"]) == cancelled
        assert await runs.append_input(task["id"], run["id"], message) == cancelled
        assert store.save_run_input(run["id"], queued) == cancelled
        assert store.run(run["id"])["status"] == "running"
        assert calls == [("gateway-owned-123", message["requestId"])]
        await runs.close(); store.close()
    asyncio.run(check())


def test_lost_withdraw_response_is_recovered_from_native_events():
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        async def enqueue(*args):
            return {"status": "queued", "turnId": "native-turn"}
        async def withdraw(*args):
            raise ConnectionError("response lost")
        gateway.queue_input, gateway.cancel_input = enqueue, withdraw
        await runs.append_input(task["id"], run["id"], message)
        with pytest.raises(ConnectionError):
            await runs.cancel_input(task["id"], run["id"], message["requestId"])
        assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "queued"
        runs._settle_queued_inputs(store.run(run["id"]), [SimpleNamespace(data={
            "kind": "input-state", "requestId": message["requestId"], "status": "cancelled", "error": ""})], terminal=True)
        assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "cancelled"
        await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("status", ["delivered", "unconfirmed", "rejected"])
def test_only_queued_inputs_can_be_withdrawn(status):
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        async def withdraw(*args):
            pytest.fail("must not cancel submitted input")
        gateway.cancel_input = withdraw
        store.save_run_input(run["id"], {**message, "status": status, "error": "", "createdAt": ""})
        with pytest.raises(ValueError):
            await runs.cancel_input(task["id"], run["id"], message["requestId"])
        await runs.close(); store.close()
    asyncio.run(check())


def test_lost_connection_retains_unknown_across_restart_without_resending(tmp_path):
    async def check():
        path = tmp_path / "tasks.sqlite3"
        store, task, run, gateway, runs, message = queued_fixture(path)
        calls = []
        async def enqueue(*args):
            calls.append(args)
            raise ConnectionError("synthetic loss")
        gateway.queue_input = enqueue
        receipt = await runs.append_input(task["id"], run["id"], message)
        assert receipt["status"] == "unconfirmed"
        await runs.close(); store.close()
        store = TaskStore(path)
        resumed = BoardRuns(store, gateway, TARGETS, [{"id": "claude-native", "queuedInput": True}])
        assert await resumed.append_input(task["id"], run["id"], message) == receipt
        with pytest.raises(ValueError, match="待核验"):
            await resumed.append_input(task["id"], run["id"], {**message, "requestId": "another"})
        assert len(calls) == 1
        await resumed.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize("operation", ["compact", "review", "command", "disabled"])
def test_unsupported_operations_do_not_enqueue(operation):
    async def check():
        store, task, run, gateway, runs, message = queued_fixture()
        async def enqueue(*args):
            pytest.fail("must not enqueue")
        gateway.queue_input = enqueue
        if operation == "disabled":
            runs.adapters = [{"id": "claude-native"}]
        else:
            request = {**run["request"], **({"commandId": "test"} if operation == "command" else {"operation": operation})}
            store.update_run(run["id"], request=request)
        with pytest.raises(ValueError):
            await runs.append_input(task["id"], run["id"], message)
        assert not store.run(run["id"]).get("inputs")
        await runs.close(); store.close()
    asyncio.run(check())
