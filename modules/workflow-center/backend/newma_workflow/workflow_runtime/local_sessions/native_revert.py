"""Codex history rollback / OpenCode undo+redo; execution stays in Gateway."""
import asyncio

from .tasks import ACTIVE_RUNS, file_restore_blocked, now


class NativeReverts:
    def __init__(self, board, messages_for):
        self.board, self.messages_for = board, messages_for

    def context(self, task_id, run_id):
        board = self.board
        task, run = board.store.get(task_id), board.store.run(run_id)
        if not task or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        target = board.targets.get(run["request"]["targetId"])
        adapter = run["request"]["adapter"]
        codex = adapter == "codex-native"
        if (task["disposition"] != "active" or run["status"] not in {"completed", "failed", "cancelled"}
                or adapter not in {"codex-native", "opencode-native"}
                or not codex and (run["request"].get("mode") != "edit" or not target or not target.get("editable"))
                or codex and run.get("nativeRevertState") == "undone"
                or run["request"].get("operation") or not target
                or not run.get("gatewayTaskId") or not run.get("nativeThreadId")
                or not any(a["id"] == adapter and a.get("nativeRevert") for a in board.adapters)
                or not hasattr(board.gateway, "native_revert")
                or board.store.runs(task_id)[0]["id"] != run_id):
            raise ValueError("仅支持本卡最新、已结束且尚可撤回的原生轮次")
        if any(item["status"] in ACTIVE_RUNS | {"unconfirmed"} or file_restore_blocked(item)
               for item in board.store.runs(task_id)):
            raise ValueError("请先结束并核验本卡执行和原生撤销回执")
        return task, run, target

    async def anchor(self, run):
        events = await self.board.gateway.list_events(run["gatewayTaskId"])
        threads = {e.data.get("threadId") for e in events if e.data.get("kind") == "thread"}
        if threads != {run["nativeThreadId"]}:
            raise ValueError("本轮原生线程身份不可核验")
        if run["request"]["adapter"] == "codex-native":
            turns = [e.data.get("turnId") for e in events if e.data.get("kind") == "turn"]
            if len(turns) != 1 or not turns[0]:
                raise ValueError("Codex 原生轮次边界未确认")
            return turns
        value = self.messages_for(run, events)
        return value["messageIds"] if isinstance(value, dict) else [value]

    async def preview(self, task_id, run_id):
        task, run, target = self.context(task_id, run_id)
        messages = await self.anchor(run)
        result = await self.board.gateway.native_revert(run["gatewayTaskId"], task_id, target["moduleId"], messages)
        current, _, _ = self.context(task_id, run_id)
        if current["revision"] != task["revision"]:
            raise ValueError("任务已变化，请重新预览")
        return {**result, "targetLabel": target["label"]}

    async def apply(self, task_id, run_id, request):
        board = self.board
        async with board.lock:
            old = board.store.run(run_id)
            receipt = (old or {}).get("nativeReverts", {}).get(request["requestId"])
            if old and old["taskId"] == task_id and receipt:
                if any(receipt[k] != request[k] for k in ("previewToken", "action")):
                    raise ValueError("确认请求已使用，请读取原回执")
                return receipt
            _, run, target = self.context(task_id, run_id)
            if run["request"]["adapter"] == "codex-native" and request["action"] != "undo":
                raise ValueError("Codex 不提供已撤回上下文的恢复")
            if any(board._same_project(item["request"]["targetId"], run["request"]["targetId"])
                   and (item["status"] in ACTIVE_RUNS | {"unconfirmed"} or file_restore_blocked(item))
                   for item in board.store.runs()):
                raise ValueError("同工程还有执行或待核验操作，请先结束并核验")
            messages = await self.anchor(run)
            receipt, created = board.store.reserve_native_revert(task_id, run_id, request)
            if created:
                board._watch("native-revert:" + request["requestId"], self.execute(run, target, messages, receipt))
            return receipt

    async def execute(self, run, target, messages, receipt):
        board = self.board
        result = {**receipt}
        try:
            value = await board.gateway.native_revert(run["gatewayTaskId"], run["taskId"], target["moduleId"],
                messages, token=receipt["previewToken"], action=receipt["action"])
            if value["action"] != receipt["action"]:
                raise RuntimeError("原生结果与确认操作不一致")
            result.update(status="applied", files=value["files"])
            if run["request"]["adapter"] == "codex-native":
                if value.get("effect") != "history" or value["files"]:
                    raise RuntimeError("Codex 撤回范围未确认")
                result["effect"] = "history"
        except ValueError as error:
            result.update(status="rejected", error=str(error))
        except BaseException as error:
            result.update(status="unconfirmed", error="原生撤销结果待核验，请在原 CLI 核验；不会自动重试")
            if isinstance(error, asyncio.CancelledError):
                raise
        finally:
            current = board.store.run(run["id"])
            receipts = {**current.get("nativeReverts", {}), receipt["requestId"]: {**result, "completedAt": now()}}
            changes = {"nativeReverts": receipts, "nativeRevert": receipts[receipt["requestId"]]}
            if result["status"] == "applied":
                changes["nativeRevertState"] = "undone" if result["action"] == "undo" else "restored"
            board.store.update_run(run["id"], **changes)
            if board.on_change:
                board.on_change()

