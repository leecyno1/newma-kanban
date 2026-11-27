"""Explicit same-card adoption; CLI execution stays in the injected Gateway."""
from pathlib import Path
import sqlite3
from threading import RLock

from .tasks import BLOCKED_RUNS
from .transcripts import decode


class NativeAdoptions:
    def __init__(self, store, catalog, replies, targets, *, tools=(), gate=None, source_validators=None):
        self.store, self.catalog, self.replies, self.targets = store, catalog, replies, targets
        self.source_validators = dict(source_validators or {})
        self.tools = set(tools) & {"codex", "claude", "qoder"}
        if not self.source_validators.get("qoder"):
            self.tools.discard("qoder")
        self.gate = gate or RLock()

    def _source(self, task):
        if not task or task["source"] != "session" or task["disposition"] != "active":
            raise ValueError("仅可接入活动的原会话卡片")
        if task["tool"] not in self.tools:
            raise ValueError("当前服务未开放此 Agent 的原会话接入")
        snapshot = self.catalog.refresh()
        if snapshot.get("processError") or any(p.get("error") for p in snapshot.get("providers", []) if p["id"] == task["tool"]):
            raise ValueError("原工具状态暂不可核验，未接入或发送")
        session = next((s for s in snapshot["sessions"] if s["id"] == task["sessionId"]), None)
        if not session or session["tool"] != task["tool"] or not session.get("nativeId") or not session.get("cwd"):
            raise ValueError("原会话身份或工程暂不可读")
        ended_codex_failure = (session["tool"] == "codex" and session.get("status") == "attention"
                               and session.get("lastTurnStatus") == "failed")
        if session.get("ownerDetected") is not False or session.get("active") or (session.get("status") not in {"idle", "unknown"} and not ended_codex_failure):
            raise ValueError("原会话或同工程仍由原工具占用，请先结束原窗口执行")
        receipt = self.replies.latest_by_session().get(session["id"], {})
        if receipt.get("status") in {"running", "unconfirmed", "delivered"}:
            raise ValueError("原会话投递仍在执行或结果待核验，请先核验")
        target_id = next((key for key, target in self.targets.items() if target.get("workspace")
            and Path(target["workspace"]).resolve() == Path(session["cwd"]).resolve()), None)
        if not target_id:
            raise ValueError("原工程不在已配置的看板执行目录中")
        validator = self.source_validators.get(session["tool"])
        if validator:
            validator(self.targets[target_id]["workspace"], session["nativeId"])
        previous = task.get("nativeSource")
        if previous and (previous["sessionId"] != session["id"] or previous["threadId"] != session["nativeId"]
                or previous["tool"] != session["tool"] or previous["targetId"] != target_id):
            raise ValueError("原会话或工程身份已变化，未发送")
        if previous and session["tool"] == "codex":
            try:
                self.catalog.messages(session["id"], before=previous["historyBoundary"], limit=1)
            except (OSError, sqlite3.Error, ValueError):
                raise ValueError("原历史来源已变化或不可读，未发送；请核验 Codex 配置") from None
        return session, target_id

    def options(self, task_id):
        with self.gate:
            task = self.store.get(task_id)
            result = {"supported": False, "adopted": bool(task and task.get("nativeSource")),
                      "revision": task["revision"] if task else 0}
            try:
                if task and (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS:
                    raise ValueError("本卡执行尚未结束或结果待核验")
                _, target_id = self._source(task)
                return {**result, "supported": True, "targetId": target_id,
                        "targetLabel": self.targets[target_id]["label"], "reason": ""}
            except ValueError as error:
                return {**result, "reason": str(error)}

    def confirm(self, task_id, revision):
        # Called only after the HTTP layer validates an explicit confirmation.
        with self.gate:
            task = self.store.get(task_id)
            if task and task.get("nativeSource"):
                return task  # Lost HTTP response: no new boundary or second adoption.
            if not task or task["revision"] != revision:
                raise ValueError("来源任务已变化，请刷新后重新确认")
            session, target_id = self._source(task)
            boundary = self.catalog.history_boundary(session["id"])
            return self.store.adopt(task_id, session, target_id, revision, boundary)

    def resolve(self, task_id, workspace, tool):
        with self.gate:
            task = self.store.get(task_id)
            if not task:
                raise ValueError("看板任务已不存在，未发送")
            if not task.get("nativeSource"):
                return None
            session, target_id = self._source(task)
            if tool != session["tool"] or Path(workspace).resolve() != Path(self.targets[target_id]["workspace"]).resolve():
                raise ValueError("原会话必须使用原工程及对应的原生 Agent")
            return session["nativeId"]

    def validate_run(self, task_id, request):
        with self.gate:
            task = self.store.get(task_id)
            if not task or not task.get("nativeSource"):
                return
            source = task["nativeSource"]
            if request["targetId"] != source["targetId"] or request["adapter"] != source["tool"] + "-native":
                raise ValueError("原会话必须使用原工程及对应的原生 Agent")
            self.resolve(task_id, self.targets[source["targetId"]]["workspace"], source["tool"])

    def history(self, task_id, *, before=None, limit=60):
        with self.gate:
            task = self.store.get(task_id)
            if not task or not task.get("nativeSource"):
                raise ValueError("本卡没有已确认的原历史边界")
            source = task["nativeSource"]
            if source["sessionId"] not in self.catalog.records:
                self.catalog.refresh()
            if source["sessionId"] not in self.catalog.records:
                raise ValueError("原历史暂不可读")
            if before:
                boundary = decode(source["historyBoundary"], source["sessionId"])
                cursor = decode(before, source["sessionId"])
                position, end = cursor.get("position"), boundary.get("position")
                if (any(cursor.get(k) != boundary.get(k) for k in ("kind", "source", "projection", "frozen"))
                        or boundary.get("empty") or type(position) is not type(end)
                        or not isinstance(position, (int, list))):
                    raise ValueError("历史页位置不属于接入前的原历史")
                try:
                    if position > end:
                        raise ValueError("历史页位置已越过接入边界")
                except TypeError:
                    raise ValueError("历史页位置无效") from None
            return self.catalog.messages(source["sessionId"], before=before or source["historyBoundary"], limit=limit,
                                         tool_boundary=source['historyBoundary'])

    def tool_detail(self, task_id, message_id, part_id, *, output_window='tail', output_cursor=None):
        with self.gate:
            task = self.store.get(task_id)
            source = task.get('nativeSource') if task else None
            if not source or source['sessionId'] not in self.catalog.records:
                raise ValueError('本卡没有可读取的原历史')
            return self.catalog.tool_detail(source['sessionId'], message_id, part_id, boundary=source['historyBoundary'],
                output_window=output_window, output_cursor=output_cursor)

    def history_branch_options(self, task_id, message_id, position):
        with self.gate:
            task = self.store.get(task_id)
            if not task or not task.get("nativeSource"):
                raise ValueError("请先接入原会话，再操作接入前的历史")
            if any(run["status"] in BLOCKED_RUNS for run in self.store.runs(task_id)):
                raise ValueError("请等待本卡执行结束并核验投递结果")
            session, target_id = self._source(task)
            source = task["nativeSource"]
            checkpoint = self.catalog.history_checkpoint(session["id"], source["historyBoundary"], message_id, position)
            existing = self.store.get(self.store.source_checkpoint_branch_id(task_id, message_id, position))
            return {"supported": True, "revision": task["revision"], "position": position,
                "targetLabel": self.targets[target_id]["label"],
                **({"existingTaskId": existing["id"]} if existing else {})}, checkpoint

    def branch_history(self, task_id, message_id, position, revision):
        with self.gate:
            _, checkpoint = self.history_branch_options(task_id, message_id, position)
            return self.store.branch_history(task_id, message_id, position, checkpoint, revision)
