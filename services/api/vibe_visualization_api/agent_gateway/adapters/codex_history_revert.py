"""History-only rollback for the verified local Codex 0.147.0 protocol."""
import asyncio
from uuid import uuid4

from .codex_recovery import _finished_turn, _identity
from .codex_transport import CodexRequestError


async def supported_binary(binary):
    process = None
    try:
        process = await asyncio.create_subprocess_exec(binary, "--version", stdout=asyncio.subprocess.PIPE,
                                                        stderr=asyncio.subprocess.DEVNULL)
        stdout, _ = await asyncio.wait_for(process.communicate(), 5)
        return process.returncode == 0 and stdout.strip() == b"codex-cli 0.147.0"
    except (OSError, TimeoutError):
        return False
    finally:
        if process and process.returncode is None:
            process.kill()
            await process.wait()


class CodexHistoryRevert:
    def __init__(self, adapter):
        self.adapter, self.previews = adapter, {}

    async def snapshot(self, connection, row):
        finished = await _finished_turn(connection, row)
        page = await connection.request("thread/turns/list", {
            "threadId": row["thread_id"], "limit": 2, "sortDirection": "desc", "itemsView": "full"})
        turns = page.get("data")
        if (not isinstance(turns, list) or not 1 <= len(turns) <= 2 or turns[0].get("id") != row["turn_id"]
                or len(turns) == 2 and (not turns[1].get("id") or turns[1]["id"] == row["turn_id"])):
            raise ValueError("最近轮次的保留边界未确认")
        return {"finished": finished, "turns": turns}

    async def read(self, task_id, request, thread_id, turn_ids, *, token=None, action=None):
        adapter = self.adapter
        scope = request.input.get("conversationId")
        key = (request.user_id, adapter.native_store_agent, request.module_id, scope)
        root = await adapter._workspace_for(request.module_id)
        row = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
        active = adapter.turns.get(task_id)
        if (not scope or request.input.get("operation") or action not in {None, "undo"}
                or not row or row["workspace"] != str(root) or row["state"] != "idle"
                or row["thread_id"] != thread_id or not row["turn_id"] or turn_ids != [row["turn_id"]]
                or active and not active.finished.is_set() or scope in adapter.background_tasks()):
            raise ValueError("仅支持本卡最新已结束的 Codex 轮次；不提供恢复已撤回上下文")
        preview = self.previews.get(key)
        if token and (not preview or preview["token"] != token or preview["task"] != task_id):
            raise ValueError("撤回预览已失效，请重新核对，尚未执行")
        binary = adapter._executable()
        if not binary or not await supported_binary(binary):
            raise ValueError("当前仅已验证 Codex 0.147.0 的上下文撤回；其他版本须适配后启用，不会尝试旧接口")
        await asyncio.to_thread(adapter.native_store.claim, key, root, task_id, expected_owner=task_id, family=adapter.id)
        connection = adapter.connection_factory(binary, root)
        connection.disable_hooks = True
        sent = completed = released = False
        previous = row["turn_id"]
        try:
            async with asyncio.timeout(25):
                await connection.start()
                metadata = (await connection.request("thread/read", {"threadId": thread_id, "includeTurns": False}))["thread"]
                _identity(metadata, row)
                if metadata.get("ephemeral") is True:
                    raise ValueError("临时会话不能撤回上下文")
                before = await self.snapshot(connection, row)
                try:
                    loaded = await connection.request("thread/resume", {"threadId": thread_id, "excludeTurns": True,
                        "cwd": str(root), "modelProvider": row["provider"], "approvalPolicy": "never",
                        "approvalsReviewer": "user", "sandbox": "read-only"})
                except CodexRequestError:
                    raise ValueError("原会话尚未获得空闲写入权，请先关闭其他窗口的执行；未撤回") from None
                _identity(loaded.get("thread"), row, loaded=True)
                current = await self.snapshot(connection, row)
                terminals = await connection.request("thread/backgroundTerminals/list", {"threadId": thread_id, "limit": 1})
                binding = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
                if (before != current or binding != {**row, "state": "busy"}
                        or terminals.get("data") != [] or terminals.get("nextCursor") is not None):
                    raise ValueError("原轮次、归属或后台命令状态已变化，请先核验")
                if not token:
                    value = {"token": str(uuid4()), "task": task_id, "snapshot": current}
                    self.previews[key] = value
                    return {"previewToken": value["token"], "action": "undo", "effect": "history", "files": []}
                if current != preview["snapshot"]:
                    raise ValueError("预览后对话已变化，请重新读取；尚未撤回")
                self.previews.pop(key, None)
                sent = True
                # 0.147.0 has rollback(numTurns), not the newer revert(beforeTurnId).
                # Never fall back between mutating protocol methods.
                result = await connection.request("thread/rollback", {"threadId": thread_id, "numTurns": 1})
                _identity(result.get("thread"), row, loaded=True)
                remaining = await connection.request("thread/turns/list", {
                    "threadId": thread_id, "limit": 1, "sortDirection": "desc", "itemsView": "full"})
                previous = current["turns"][1]["id"] if len(current["turns"]) == 2 else None
                expected = current["turns"][1:]
                if remaining.get("data") != expected or not expected and remaining.get("nextCursor") is not None:
                    raise RuntimeError("撤回后的保留历史尚未确认")
                completed = True
                return {"action": "undo", "effect": "history", "files": []}
        except BaseException:
            if sent:
                raise RuntimeError("Codex 上下文撤回结果待核验；不会自动重试，请在原端核验") from None
            raise
        finally:
            try:
                await connection.close()
                released = True
            except BaseException:
                self.previews.pop(key, None)
                raise RuntimeError("Codex 撤回连接释放未确认，请在原端核验") from None
            finally:
                await asyncio.to_thread(adapter.native_store.update, key, task_id,
                    state="idle" if released and (not sent or completed) else "unconfirmed",
                    turn_id=previous if completed else row["turn_id"])
