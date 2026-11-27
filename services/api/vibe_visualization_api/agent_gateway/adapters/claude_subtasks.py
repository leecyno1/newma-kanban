"""Track native child lifetimes, not a second scheduler or transcript store."""
from __future__ import annotations

from .claude_background_tasks import background_entries


class ClaudeSubtasks:
    def __init__(self):
        self.tasks = {}
        self.tools = {}
        self.notifications = set()
        self.delivered_notifications = set()
        self.pending_messages = {}

    def restore(self, saved):
        for key, state in saved.items():
            task = {**state, "background": False, "resumed": False, "notification_waited": True}
            # A previous process's running task is not live in this process.
            # Only a confirmed ended child can be offered for native resume.
            if task["status"] == "running":
                task["status"] = "ended"
            self.tasks[key] = task
            self.tools[task["tool"]] = task

    @property
    def running(self):
        return bool(self.pending_messages) or any(task["status"] == "running" for task in self.tasks.values())

    def for_tool(self, tool_id):
        return self.tools.get(tool_id)

    @property
    def unconfirmed_background(self):
        return any(task.get("background_missing") and task["status"] == "ended" for task in self.tasks.values())

    def reconcile_background(self, message):
        """A complete native live set can correct membership, never invent results."""
        entries = background_entries(message)
        if entries is None:
            return []
        live = {entry["task_id"]: entry.get("run_id") for entry in entries}
        updates = []
        for key, task in self.tasks.items():
            if key in live and live[key] is None and task["run"] is not None:
                continue  # Membership without a run ID cannot disprove a known run.
            if key in live and live[key] and task["run"] and live[key] < task["run"]:
                continue  # An older run's snapshot cannot retire the current run.
            present = key in live and live[key] == task["run"]
            if present and task["status"] == "running":
                task["background"] = True
            elif present and task.get("background_missing") and task["status"] == "ended":
                task.update(status="running", background=True, background_missing=False)
                updates.append(self._membership_update(key, task, "原生后台列表已重新确认此子任务正在运行。"))
            elif not present and task["status"] == "running" and task["background"]:
                task.update(status="ended", background_missing=True)
                updates.append(self._membership_update(key, task, "原生后台列表已移除此子任务，但未收到最终结果；不能视为成功或直接恢复。"))
        return updates

    @staticmethod
    def _membership_update(key, task, output):
        return {"kind": "tool", "itemId": task["tool"], "name": task["name"], "subtaskId": key,
            "subtaskRunId": task["run"], "subtaskType": task["type"] if task["type"] in ("local_agent", "local_bash") else None,
            "status": task["status"], "output": output, "outputTruncated": False}

    def result(self, message):
        # Notifications delivered as user messages can be folded into the
        # current root response instead of producing their own result origin.
        self.notifications.difference_update(self.delivered_notifications)
        self.delivered_notifications.clear()
        origin = message.get("origin") or {}
        if origin.get("kind") == "task-notification":
            self.notifications.discard(origin.get("runId"))
        return self.running or bool(self.notifications)

    def message_target(self, tool_input):
        if not isinstance(tool_input, dict):
            raise ValueError("子任务消息格式无效")
        key, text = tool_input.get("to"), tool_input.get("message")
        task = self.tasks.get(key) if isinstance(key, str) else None
        if not task or task.get("type") != "local_agent" or task["status"] not in {"completed", "failed"}:
            raise ValueError("只允许恢复本卡原会话中已确认结束的本地子任务；运行中、已停止或外部会话不接受此请求")
        if not isinstance(text, str) or not text.strip() or len(text) > 120000:
            raise ValueError("请提供不超过12万字的子任务消息")
        if any(target[0] == key for target in self.pending_messages.values()):
            raise ValueError("此子任务已有消息待回读，不会重复投递")
        return (key, task["run"], task["tool"])

    def reserve_message(self, item_id, tool_input, expected):
        if self.message_target(tool_input) != expected:
            raise ValueError("子任务已变化，请核对新一轮后再确认")
        self.pending_messages[item_id] = expected

    def message_result(self, item_id, failed):
        if failed:
            return self.pending_messages.pop(item_id, None)

    def snapshot(self, key):
        task = self.tasks[key]
        # A confirmed message without a new native start has an unknown outcome
        # across process loss; do not restore the previous completed state.
        if any(target[0] == key for target in self.pending_messages.values()):
            return {**task, "status": "ended"}
        return task

    def for_request(self, message):
        agent_id = message.get("request", {}).get("agent_id")
        if agent_id:
            task = self.tasks.get(agent_id)
            parent = message.get("parent_tool_use_id")
            return task if task and (not parent or parent == task["tool"]) else None
        return self.for_tool(message.get("parent_tool_use_id"))

    def observe(self, message):
        if message.get("type") == "user" and not message.get("parent_tool_use_id") and not message.get("agent_id"):
            origin = message.get("origin") or {}
            run = origin.get("runId")
            if origin.get("kind") == "task-notification" and isinstance(run, str) and any(task["run"] == run for task in self.tools.values()):
                self.delivered_notifications.add(run)
        if message.get("type") != "system":
            return None
        subtype, key = message.get("subtype"), message.get("task_id")
        if not isinstance(key, str) or not key:
            return None
        run = message.get("run_id")
        run = run if isinstance(run, str) and run else None
        task = self.tasks.get(key)
        resumed = False
        if subtype == "task_started":
            tool = message.get("tool_use_id")
            if message.get("ambient") is True or not isinstance(tool, str) or not tool:
                return None
            if task:
                # Native run IDs sort in start order. Never let a duplicate or
                # older start resurrect a task. Old CLIs fall back to tool IDs.
                if run and task["run"]:
                    if run <= task["run"]:
                        return None
                elif tool in self.tools:
                    return None
                resumed = True
                if task["status"] == "running":
                    task["status"] = "ended"  # Superseded; final result unknown.
            self.tasks[key] = {"tool": tool, "status": "running",
                "background": message.get("is_backgrounded") is True, "run": run,
                "resumed": resumed,
                "type": message.get("task_type"),
                "name": "子任务 · " + str(message.get("description") or "Claude")[:160]}
            self.tools[tool] = self.tasks[key]
            for item_id, target in list(self.pending_messages.items()):
                if target[0] == key and (target[1], target[2]) != (run, tool):
                    self.pending_messages.pop(item_id)
        task = self.tasks.get(key)
        if not task or (run and task["run"] and run != task["run"]):
            return None
        patch = message.get("patch") if isinstance(message.get("patch"), dict) else {}
        if subtype == "task_notification":
            status = {"completed": "completed", "stopped": "cancelled", "failed": "failed"}.get(message.get("status"))
            if status is None or task["status"] not in {"running", status} and not task.get("background_missing"):
                return None
            task["status"] = status
            task.pop("background_missing", None)
            output = str(message.get("summary") or "子任务已结束")
        elif subtype == "task_updated":
            if task["status"] != "running" and not task.get("background_missing"):
                return None
            status = {"pending": "running", "running": "running", "completed": "completed",
                "failed": "failed", "killed": "cancelled"}.get(patch.get("status"))
            if "status" in patch and status is None:
                return None
            if task.get("background_missing") and status not in {"completed", "failed", "cancelled"}:
                return None  # A late progress patch is not a new live snapshot.
            if type(patch.get("is_backgrounded")) is bool:
                task["background"] = patch["is_backgrounded"]
            if status:
                task["status"] = status
                task.pop("background_missing", None)
            description = patch.get("description")
            if isinstance(description, str) and description.strip():
                task["name"] = "子任务 · " + description[:160]
            output = str(patch.get("error") or description or (
                "子任务已结束" if task["status"] != "running" else
                "子任务已转入后台" if task["background"] else "子任务执行中"))
        elif subtype in {"task_started", "task_progress"}:
            if task["status"] != "running":
                return None
            output = str(message.get("description") or "子任务执行中")
        else:
            return None
        if task["status"] in {"completed", "failed"} and task["background"] and task["run"] and not task.get("notification_waited"):
            # task_updated can precede task_notification. Reserve the wait once,
            # or a repeated notification after its result would reopen the turn.
            self.notifications.add(task["run"])
            task["notification_waited"] = True
        progress = dict(task.get("progress", {}))
        if isinstance(message.get("usage"), dict):
            # Each usage object is a native snapshot, not a delta or parent total.
            for native, field in (("total_tokens", "totalTokens"), ("tool_uses", "toolUses"), ("duration_ms", "durationMs")):
                progress.pop(field, None)
                value = message["usage"].get(native)
                if type(value) is int and 0 <= value <= 9007199254740991:
                    progress[field] = value
        if isinstance(message.get("last_tool_name"), str):
            progress.pop("lastToolName", None)
            if name := message["last_tool_name"].strip():
                progress["lastToolName"] = name[:160]
        task["progress"] = progress
        return {"kind": "tool", "itemId": task["tool"], "name": task["name"], "subtaskId": key,
            "subtaskRunId": task["run"],
            "subtaskType": task["type"] if task["type"] in ("local_agent", "local_bash") else None,
            "status": task["status"], "output": output[-16000:], "outputTruncated": len(output) > 16000,
            **({"subtaskProgress": progress} if progress or "usage" in message or resumed else {})}
