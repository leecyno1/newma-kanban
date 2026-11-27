"""Read-only projection of public tool items; never execute client tool requests."""
import json


def tool_snapshot(item, completed):
    kind = {'mcpToolCall': 'mcp', 'dynamicToolCall': 'dynamic', 'webSearch': 'web'}.get(item.get('type'))
    if not kind or not isinstance(item.get('id'), str) or not item['id']:
        return None
    clipped = False

    def text(value, limit=16000):
        nonlocal clipped
        if value is None:
            return None
        value = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2)
        clipped |= len(value) > limit
        return value[:limit]

    output, error, omitted = None, None, False
    duration = item.get('durationMs')
    if kind == 'web':
        action = item.get('action') if isinstance(item.get('action'), dict) else {}
        name = {'openPage': '打开网页', 'findInPage': '页内查找'}.get(action.get('type'), '搜索网页')
        arguments = {key: action[key] for key in ('query', 'queries', 'url', 'pattern') if key in action}
        if not arguments and isinstance(item.get('query'), str):
            arguments = {'query': item['query']}
        # Search results remain plain text: no remote content is fetched or executed.
        output = text(item.get('results'))
        status = 'completed' if completed else 'inProgress'
    else:
        if not isinstance(item.get('tool'), str) or item.get('status') not in ('inProgress', 'completed', 'failed'):
            return None
        prefix = item.get('server') if kind == 'mcp' else item.get('namespace')
        name = f"{prefix}.{item['tool']}" if isinstance(prefix, str) and prefix else item['tool']
        arguments, status = item.get('arguments'), item['status']
        result = item.get('result') if isinstance(item.get('result'), dict) else {}
        content = result.get('content') if kind == 'mcp' else item.get('contentItems')
        if isinstance(content, list):
            parts = []
            for part in content[:100]:
                if isinstance(part, dict) and part.get('type') in ('text', 'inputText') and isinstance(part.get('text'), str):
                    parts.append(text(part['text']))
                else:
                    omitted = True
            clipped |= len(content) > 100
            if parts:
                output = text('\n\n'.join(parts))
        if output is None and result.get('structuredContent') is not None:
            output = text(result['structuredContent'])
        native_error = item.get('error')
        if isinstance(native_error, dict) and isinstance(native_error.get('message'), str):
            error = text(native_error['message'])
        if kind == 'dynamic' and item.get('success') is False:
            status = 'failed'
            error = '工具报告未成功。'
    return {'toolKind': kind, 'name': text(name, 512), 'arguments': text(arguments),
            'output': output, 'error': error, 'status': status,
            'durationMs': duration if type(duration) is int and 0 <= duration <= 9007199254740991 else None,
            'truncated': clipped, 'nonTextOmitted': omitted}
