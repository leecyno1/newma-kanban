"""Result-confirmed Claude task progress for one owned, main-session turn."""
from .native_plans import native_plan
from .native_task_state import apply_task_result, read_owned_tasks

TASK_TOOLS = ("TaskCreate", "TaskGet", "TaskList", "TaskUpdate", "TodoWrite")


class ClaudeTaskPlan:
    def __init__(self):
        self.calls = {}
        self.tasks = {}
        self.previous = None

    def restore(self, tasks):
        plan = self.apply("TaskList", {}, {"tasks": tasks})
        if plan is not None:
            self.previous = plan
        return plan

    def observe(self, message):
        if message.get("parent_tool_use_id"):
            return None
        blocks = message.get("message", {}).get("content", [])
        if not isinstance(blocks, list):
            return None
        if message.get("type") == "assistant":
            for block in blocks:
                if (block.get("type") == "tool_use" and block.get("name") in TASK_TOOLS
                        and isinstance(block.get("id"), str) and isinstance(block.get("input"), dict)):
                    self.calls[block["id"]] = (block["name"], block["input"])
            return None
        if message.get("type") != "user":
            return None
        results = [b for b in blocks if b.get("type") == "tool_result"]
        # The SDK structured output is message-level. Never guess which call it
        # belongs to if a future transport batches several results together.
        calls = [self.calls.pop(b.get("tool_use_id"), None) for b in results]
        result = message.get("tool_use_result")
        if len(results) != 1 or not calls[0] or results[0].get("is_error") or not isinstance(result, dict):
            return None
        tool, inputs = calls[0]
        plan = self.apply(tool, inputs, result)
        if plan is None or plan == self.previous:
            return None
        self.previous = plan
        return plan

    def apply(self, tool, inputs, result):
        if tool == "TodoWrite":
            return native_plan("claude", result.get("newTodos"))
        tasks = apply_task_result(self.tasks, tool, inputs, result)
        if tasks is None:
            return None
        self.tasks = tasks
        return native_plan("claude", list(self.tasks.values()))
