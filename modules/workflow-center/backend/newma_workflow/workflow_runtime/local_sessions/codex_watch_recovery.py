"""Recover public call output when native turn history omits a tool item."""
import json
import os
import stat
from pathlib import Path

from .catalog import text_content


def rollout_outputs(path, home, native_id, targets):
    # The path comes from the verified original server, never from browser input.
    if not isinstance(path, str):
        return []
    path = Path(path).resolve()
    if not path.is_relative_to((home / 'sessions').resolve()):
        return []
    wanted = {(turn, item): kind for turn, item, kind in targets if kind in ('tool', 'command')}
    if not wanted:
        return []
    with path.open('rb') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():
            return []
        header = json.loads(stream.readline(1024 * 1024))
        if (not isinstance(header, dict) or header.get('type') != 'session_meta'
                or not isinstance(header.get('payload'), dict) or header['payload'].get('id') != native_id):
            return []
        start = max(0, info.st_size - 2 * 1024 * 1024)
        stream.seek(start)
        if start:
            stream.readline()
        content = stream.read(max(0, info.st_size - stream.tell()))
    calls, outputs = {}, {}
    for line in content.splitlines():
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        payload = row.get('payload') if isinstance(row, dict) and row.get('type') == 'response_item' else None
        if not isinstance(payload, dict):
            continue
        metadata = payload.get('internal_chat_message_metadata_passthrough')
        turn, item = metadata.get('turn_id') if isinstance(metadata, dict) else None, payload.get('call_id')
        if not isinstance(turn, str) or not isinstance(item, str) or (turn, item) not in wanted:
            continue
        key, kind = (turn, item), payload.get('type')
        if kind in ('function_call', 'custom_tool_call'):
            calls[key] = calls.get(key, 0) + 1
        elif kind in ('function_call_output', 'custom_tool_call_output') and calls.get(key) == 1:
            output = text_content(payload.get('output'))
            if output:
                outputs.setdefault(key, []).append(output)
    # A returned text is evidence of output, not of success. In particular,
    # dynamic tool success=false isn't retained in some Codex rollout formats.
    return [{'type': 'output-recovered', 'turnId': turn, 'itemId': item, 'kind': wanted[(turn, item)],
             'text': values[0][:16000], 'truncated': len(values[0]) > 16000}
            for (turn, item), values in outputs.items() if calls[(turn, item)] == 1 and len(values) == 1]
