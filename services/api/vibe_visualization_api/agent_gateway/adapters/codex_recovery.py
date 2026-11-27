"""Verify an owned finished turn while holding Codex's native writer lease."""
from contextlib import asynccontextmanager
import asyncio
from pathlib import Path


def _identity(thread, row, *, loaded=False):
    if (not isinstance(thread, dict) or thread.get("id") != row["thread_id"]
            or not isinstance(thread.get("cwd"), str) or not Path(thread["cwd"]).is_absolute()
            or Path(thread["cwd"]).resolve() != Path(row["workspace"]).resolve()
            or not row["provider"] or thread.get("modelProvider") != row["provider"]
            or loaded and thread.get("status", {}).get("type") != "idle"):
        raise ValueError("原线程身份、工程、模型服务或空闲状态未确认")


async def _finished_turn(connection, row):
    page = await connection.request("thread/turns/list", {
        "threadId": row["thread_id"], "limit": 1, "sortDirection": "desc", "itemsView": "full"})
    turns = page.get("data") if isinstance(page, dict) else None
    if (not isinstance(turns, list) or len(turns) != 1 or not isinstance(turns[0], dict)
            or turns[0].get("id") != row["turn_id"]
            or turns[0].get("status") not in {"completed", "interrupted", "failed"}
            or not isinstance(turns[0].get("items"), list)):
        raise ValueError("原轮次不是最新的已结束轮次，仍需核验；不会重新发送")
    turn = turns[0]
    children = {}
    for item in turn["items"]:
        if not isinstance(item, dict) or item.get("status") in {"inProgress", "running"}:
            raise ValueError("原轮次仍有未结束的工具，不能恢复续聊")
        if item.get("type") == "collabAgentToolCall":
            states = item.get("agentsStates")
            if not isinstance(states, dict):
                raise ValueError("原轮次子任务状态未确认")
            for child in item.get("receiverThreadIds", []):
                children[child] = states.get(child)
            children.update(states)
    if any(not isinstance(value, dict) or value.get("status") not in {"completed", "interrupted", "errored", "shutdown"}
           for value in children.values()):
        raise ValueError("原轮次仍有待核验子任务，请先在原 CLI 核对")
    answer = "\n\n".join(item["text"] for item in turn["items"]
                         if item.get("type") == "agentMessage" and isinstance(item.get("text"), str) and item["text"])
    return {"status": {"completed": "completed", "interrupted": "cancelled", "failed": "failed"}[turn["status"]],
            "answer": answer[:200000] + ("\n\n（回复过长，仅恢复前20万字）" if len(answer) > 200000 else "")}


@asynccontextmanager
async def verify_codex_recovery(adapter, task_id, request):
    scope = request.input.get("conversationId")
    if not isinstance(scope, str) or not scope or not request.module_id or request.input.get("operation"):
        raise ValueError("当前执行不支持核验后续聊；整理与审查须单独核对")
    key = (request.user_id, adapter.native_store_agent, request.module_id, scope)
    workspace = await adapter._workspace_for(request.module_id)
    row = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
    active = adapter.turns.get(task_id)
    if (not row or row["state"] not in {"busy", "unconfirmed"} or row["workspace"] != str(workspace)
            or not row["thread_id"] or not row["turn_id"] or active and not active.finished.is_set()
            or scope in adapter.background_tasks()):
        raise ValueError("原生执行仍活跃、归属已变化或轮次身份缺失，不能恢复续聊")
    binary = adapter._executable()
    if not binary:
        raise ValueError("未找到本机 Codex CLI")
    connection = adapter.connection_factory(binary, workspace)
    connection.disable_hooks = True
    try:
        async with asyncio.timeout(20):
            await connection.start()
            _identity((await connection.request("thread/read", {"threadId": row["thread_id"], "includeTurns": False})).get("thread"), row)
            before = await _finished_turn(connection, row)
            # A successful resume acquires the native writer lease; stored
            # notLoaded/idle metadata alone cannot prove another writer is gone.
            from .codex_transport import CodexRequestError
            try:
                response = await connection.request("thread/resume", {"threadId": row["thread_id"], "excludeTurns": True,
                    "cwd": str(workspace), "modelProvider": row["provider"], "approvalPolicy": "never",
                    "approvalsReviewer": "user", "sandbox": "read-only"})
            except CodexRequestError as error:
                if "already has an active writer" in str(error):
                    raise ValueError("原会话仍被其他窗口占用，请先释放；未重发任务") from None
                raise ValueError("Codex 暂不能核验原会话，保持待核验") from None
            _identity(response.get("thread"), row, loaded=True)
            after = await _finished_turn(connection, row)
            background = await connection.request("thread/backgroundTerminals/list", {"threadId": row["thread_id"], "limit": 1})
            if not isinstance(background, dict) or background.get("data") != [] or background.get("nextCursor") is not None:
                raise ValueError("原线程后台命令尚未确认结束")
            if before != after or await asyncio.to_thread(adapter.native_store.read_owned, key, task_id) != row:
                raise ValueError("核验期间原轮次或归属已变化，请重新核验")
            yield row, after
    except TimeoutError:
        raise ValueError("原轮次核验超时，保持待核验；不会重新发送") from None
    finally:
        await connection.close()
