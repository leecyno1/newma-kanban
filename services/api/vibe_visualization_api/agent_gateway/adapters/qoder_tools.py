"""Project public Qoder tool lifecycle without persisting file contents."""
from __future__ import annotations


class QoderToolProjection:
    def __init__(self):
        self.tools = {}

    def observe(self, row):
        if not isinstance(row, dict) or row.get('parent_tool_use_id'):
            return []
        kind = row.get('type')
        message = row.get('message')
        content = message.get('content') if isinstance(message, dict) else None
        if kind not in {'assistant', 'user'} or not isinstance(content, list):
            return []
        events = []
        for block in content:
            if not isinstance(block, dict):
                continue
            if kind == 'assistant' and block.get('type') == 'tool_use':
                item_id, name = block.get('id'), block.get('name')
                if (not isinstance(item_id, str) or not item_id or len(item_id) > 256
                        or item_id in self.tools or name not in {'Read', 'Write', 'Edit', 'Glob', 'Grep'}):
                    continue
                self.tools[item_id] = (name, 'running')
                event = {'kind': 'tool', 'itemId': item_id, 'name': name, 'status': 'running'}
                arguments = block.get('input')
                if isinstance(arguments, dict):
                    path = arguments.get('file_path') if name in {'Read', 'Write', 'Edit'} else arguments.get('path')
                    pattern = arguments.get('pattern') if name in {'Glob', 'Grep'} else None
                    details = {key: value for key, value in {'path': path, 'pattern': pattern}.items()
                               if isinstance(value, str) and 0 < len(value) <= 4096 and '\0' not in value}
                    if details:
                        event['details'] = details
                events.append(event)
            elif kind == 'user' and block.get('type') == 'tool_result':
                item_id = block.get('tool_use_id')
                if not isinstance(item_id, str) or item_id not in self.tools:
                    continue
                label, previous = self.tools[item_id]
                if previous != 'running':
                    continue
                status = 'failed' if block.get('is_error') is True else 'completed'
                self.tools[item_id] = (label, status)
                events.append({'kind': 'tool', 'itemId': item_id, 'name': label, 'status': status})
        return events
