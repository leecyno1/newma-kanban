import asyncio
from types import SimpleNamespace

import pytest

from test_board_runs import fixture, TARGETS
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns


def test_opencode_queue_persists_scoped_receipt_and_native_delivery():
    async def check():
        store, task, request, gateway, _ = fixture()
        request["adapter"] = "opencode-native"
        run, _ = store.reserve_run(task["id"], request)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "opencode-native", "queuedInput": True, "cancelQueuedInput": True}], poll_seconds=.001)
        calls = []
        async def enqueue(*args):
            calls.append(args)
            return {"status": "queued", "turnId": "native-turn"}
        gateway.queue_input = enqueue
        message = {"requestId": "synthetic-followup", "expectedTurnId": "native-turn", "text": "下一步需求"}
        try:
            receipt = await runs.append_input(task["id"], run["id"], message)
            assert receipt["status"] == "queued"
            assert await runs.append_input(task["id"], run["id"], message) == receipt
            with pytest.raises(ValueError):
                await runs.append_input(task["id"], run["id"], {**message, "requestId": "another"})
            assert len(calls) == 1
            gateway.status = "completed"
            async def events(*_args):
                return [SimpleNamespace(data={"kind": "input-state", "requestId": message["requestId"], "status": "delivered", "error": ""})]
            gateway.list_events = events
            await runs._observe(run["id"])
            assert store.run(run["id"])["inputs"][message["requestId"]]["status"] == "delivered"
        finally:
            await runs.close(); store.close()
    asyncio.run(check())


def test_opencode_withdraw_only_one_unsent_item():
    async def check():
        store, task, request, gateway, _ = fixture()
        request["adapter"] = "opencode-native"
        run, _ = store.reserve_run(task["id"], request)
        store.update_run(run["id"], status="running", gatewayTaskId="gateway-owned-123")
        runs = BoardRuns(store, gateway, TARGETS, [{"id": "opencode-native", "queuedInput": True, "cancelQueuedInput": True}])
        calls = []
        async def enqueue(*_args): return {"status": "queued", "turnId": "native-turn"}
        async def withdraw(*args):
            calls.append(args)
            return {"status": "cancelled", "requestId": "synthetic-followup"}
        gateway.queue_input, gateway.cancel_input = enqueue, withdraw
        message = {"requestId": "synthetic-followup", "expectedTurnId": "native-turn", "text": "待撤回"}
        try:
            await runs.append_input(task["id"], run["id"], message)
            with pytest.raises(ValueError): await runs.cancel_input("foreign", run["id"], message["requestId"])
            assert (await runs.cancel_input(task["id"], run["id"], message["requestId"]))["status"] == "cancelled"
            assert (await runs.cancel_input(task["id"], run["id"], message["requestId"]))["status"] == "cancelled"
            assert len(calls) == 1
        finally:
            await runs.close(); store.close()
    asyncio.run(check())
