"""Result-confirmed Qoder task snapshots for one owned main-session turn."""

import copy

from .native_plans import native_plan
from .native_task_state import TASK_TOOLS, apply_task_result

QODER_TASK_TOOLS = (*TASK_TOOLS, 'TodoWrite')


class QoderTaskPlan:
    def __init__(self):
        self.pending = {}
        self.seen = set()
        self.previous = None
        self.tasks = {}

    def restore(self, tasks):
        restored = apply_task_result(self.tasks, 'TaskList', {}, {'tasks': tasks})
        if restored is None:
            return None
        self.tasks = restored
        self.previous = native_plan('qoder', list(restored.values()))
        return self.previous

    def observe(self, row):
        if not isinstance(row, dict) or row.get('parent_tool_use_id'):
            return None
        message = row.get('message')
        blocks = message.get('content') if isinstance(message, dict) else None
        if not isinstance(blocks, list):
            return None
        if row.get('type') == 'assistant':
            for block in blocks:
                if not isinstance(block, dict):
                    continue
                key = block.get('id')
                if (block.get('type') == 'tool_use' and block.get('name') in QODER_TASK_TOOLS
                        and isinstance(key, str) and 0 < len(key) <= 256 and key not in self.seen
                        and isinstance(block.get('input'), dict)):
                    self.pending[key] = (block['name'], copy.deepcopy(block['input']))
                    self.seen.add(key)
            return None
        if row.get('type') != 'user':
            return None
        results = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_result']
        matched = []
        for block in results:
            key = block.get('tool_use_id')
            matched.append(self.pending.pop(key, None) if isinstance(key, str) else None)
        # tool_use_result is message-level: a batch cannot be attributed safely.
        result = row.get('tool_use_result')
        if (len(results) != 1 or not matched[0] or results[0].get('is_error')
                or not isinstance(result, dict)):
            return None
        tool, inputs = matched[0]
        if tool == 'TodoWrite':
            if result.get('success') is True:
                plan = native_plan('qoder', result.get('todos'))
            elif ('success' not in result and isinstance(result.get('oldTodos'), list)
                    and isinstance(result.get('newTodos'), list)):
                # Installed CLI 1.1.50 predates the SDK's success/todos shape.
                plan = native_plan('qoder', [
                    {'content': item.get('description'), 'status': item.get('status')} if isinstance(item, dict) else None
                    for item in result['newTodos']])
            else:
                plan = None
        else:
            tasks = apply_task_result(self.tasks, tool, inputs, result)
            if tasks is None:
                return None
            self.tasks = tasks
            plan = native_plan('qoder', list(tasks.values()))
        if plan is None or plan == self.previous:
            return None
        self.previous = plan
        return plan
