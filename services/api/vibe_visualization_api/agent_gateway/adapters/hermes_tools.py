"""Public ACP tool context; raw arguments/results stay out of the board."""
from __future__ import annotations


def hermes_tool_details(update):
    details = {}
    kind = update.get('kind')
    if isinstance(kind, str) and kind in {'read', 'edit', 'search', 'execute', 'fetch', 'other'}:
        details['kind'] = kind
    locations = update.get('locations')
    if isinstance(locations, list):
        valid = []
        for item in locations:
            if not isinstance(item, dict):
                continue
            path, line = item.get('path'), item.get('line')
            if not isinstance(path, str) or not path.strip() or len(path) > 4096 or '\0' in path:
                continue
            location = {'path': path}
            if isinstance(line, int) and not isinstance(line, bool) and line > 0:
                location['line'] = line
            if location not in valid:
                valid.append(location)
        details['locations'] = valid[:32]
        details['locationsTruncated'] = len(valid) > 32
    # Hermes echoes unknown tool arguments into content as well as rawInput.
    # Only its curated start descriptions are suitable as operation summaries.
    content = update.get('content')
    if update.get('sessionUpdate') == 'tool_call' and update.get('rawInput') is None and isinstance(content, list):
        parts = [item['content']['text'] for item in content if isinstance(item, dict)
                 and item.get('type') == 'content' and isinstance(item.get('content'), dict)
                 and item['content'].get('type') == 'text' and isinstance(item['content'].get('text'), str)]
        operation = '\n'.join(parts)
        if operation:
            details.update(operation=operation[:16000], operationTruncated=len(operation) > 16000)
    return details
