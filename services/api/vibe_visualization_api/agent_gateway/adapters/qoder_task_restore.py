"""Read an owned Qoder checklist without issuing a model request or editing history."""

import json
from pathlib import Path

from .native_task_state import read_owned_tasks
from .qoder_profile import _runtime_open, _runtime_paths
from .qoder_tasks import QoderTaskPlan


def restore_qoder_plan(plans, config_root, session_id):
    tasks = read_owned_tasks(config_root, session_id, skip_internal=True)
    # An existing Task* directory, including an empty one, supersedes legacy todos.
    if tasks is not None:
        return plans.restore(tasks)
    if not Path(config_root).exists():
        return None
    paths = _runtime_paths(config_root, session_id)
    if paths is None:
        raise ValueError('Qoder transcript identity is unavailable')
    if not paths:
        return None
    opened = _runtime_open(paths[0])
    if opened is None:
        raise ValueError('Qoder transcript cannot be read')
    stream, _ = opened
    with stream:
        data = stream.read(8 * 1024 * 1024 + 1)
    if len(data) > 8 * 1024 * 1024 or (data and not data.endswith(b'\n')):
        raise ValueError('Qoder transcript snapshot is incomplete')
    try:
        rows = [json.loads(line) for line in data.splitlines() if line.strip()]
    except (ValueError, UnicodeError, RecursionError):
        raise ValueError('Qoder transcript snapshot is invalid') from None
    restored = QoderTaskPlan()
    for row in _active_chain(rows, session_id):
        if row.get('type') not in {'assistant', 'user'}:
            continue
        message = row.get('message')
        blocks = message.get('content') if isinstance(message, dict) else None
        if not isinstance(blocks, list):
            continue
        if row['type'] == 'assistant':
            restored.observe({'type': 'assistant', 'message': {'content': [
                block for block in blocks if isinstance(block, dict) and block.get('name') == 'TodoWrite']}})
        else:
            results = [b for b in blocks if isinstance(b, dict) and b.get('type') == 'tool_result']
            receipt = row.get('toolUseResult')
            # Qoder's transcript stores batched receipts in tool-result order.
            receipts = [receipt] if len(results) == 1 else receipt
            if not isinstance(receipts, list) or len(receipts) != len(results):
                continue
            for block, value in zip(results, receipts):
                restored.observe({'type': 'user', 'message': {'content': [block]}, 'tool_use_result': value})
    plans.previous = restored.previous
    return plans.previous


def _active_chain(rows, session_id):
    nodes = {}
    leaf = None
    has_active_leaf = False
    for row in rows:
        if (not isinstance(row, dict) or row.get('sessionId') != session_id
                or any(row.get(key) for key in ('isSidechain', 'agentId', 'teamName', 'parent_tool_use_id'))):
            continue
        if row.get('type') == 'active-leaf':
            leaf, has_active_leaf = row.get('leafUuid'), True
        elif row.get('type') in {'user', 'assistant', 'system', 'attachment'}:
            key = row.get('uuid')
            if not isinstance(key, str) or not key:
                raise ValueError('Qoder transcript message identity is unavailable')
            nodes[key] = row
    if not nodes or (has_active_leaf and leaf is None):
        return []
    if not has_active_leaf:
        parents = {row.get('parentUuid') for row in nodes.values() if isinstance(row.get('parentUuid'), str)}
        leaves = set(nodes) - parents
        if len(leaves) != 1:
            raise ValueError('Qoder transcript branch is ambiguous')
        leaf = leaves.pop()
    chain, seen = [], set()
    while leaf is not None:
        if not isinstance(leaf, str) or leaf in seen or leaf not in nodes:
            raise ValueError('Qoder transcript branch is incomplete')
        seen.add(leaf)
        row = nodes[leaf]
        chain.append(row)
        if row.get('subtype') == 'compact_boundary':
            # Historical parent keeps successful receipts across ordinary compaction.
            # Preserved-segment relinking needs the native resolver, not guessed order.
            metadata = row.get('compactMetadata')
            if isinstance(metadata, dict) and metadata.get('preservedSegment'):
                raise ValueError('Qoder compacted branch needs native resolution')
            leaf = row.get('logicalParentUuid') or row.get('parentUuid')
        else:
            leaf = row.get('parentUuid')
    return reversed(chain)
