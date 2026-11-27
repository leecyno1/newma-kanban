"""Explicitly attached view of an already loaded Codex thread."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import stat
import unicodedata
from contextlib import suppress
from pathlib import Path

from fastapi import WebSocket, WebSocketDisconnect
from .codex_watch_tools import tool_snapshot


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def _reviewable_text(value, limit):
    return (isinstance(value, str) and len(value) <= limit and
            not any(char not in '\n\t' and unicodedata.category(char) in {'Cc', 'Cf', 'Cs'} for char in value))


def command_approval(message, native_id, socket_identity, allow_decisions):
    """Project a command approval without granting broader or unseen permissions."""
    if not isinstance(message, dict) or message.get('method') != 'item/commandExecution/requestApproval':
        return None
    request_id, params = message.get('id'), message.get('params')
    if (type(request_id) not in (str, int) or isinstance(request_id, str) and (not request_id or len(request_id) > 200)
            or not isinstance(params, dict) or params.get('threadId') != native_id
            or not all(isinstance(params.get(key), str) and params[key] for key in ('turnId', 'itemId'))):
        return None
    available = params.get('availableDecisions')
    choices = {'accept', 'decline', 'cancel'} if available is None else set(
        choice for choice in available if isinstance(choice, str)) if isinstance(available, list) else set()
    command, cwd, reason = params.get('command'), params.get('cwd'), params.get('reason')
    known = {'threadId', 'turnId', 'itemId', 'startedAtMs', 'environmentId', 'reason', 'command', 'cwd',
             'commandActions', 'proposedExecpolicyAmendment', 'availableDecisions', 'networkApprovalContext', 'additionalPermissions'}
    complete = (_reviewable_text(command, 16000) and bool(command.strip()) and _reviewable_text(cwd, 4096)
                and bool(cwd) and Path(cwd).is_absolute() and (reason is None or _reviewable_text(reason, 4000))
                and params.get('environmentId') in (None, 'local') and params.get('networkApprovalContext') is None
                and params.get('additionalPermissions') in (None, {}) and not (set(params) - known))
    request_key = _digest([socket_identity, native_id, type(request_id).__name__, request_id])
    review_token = _digest([message['method'], params])
    reject = 'decline' if 'decline' in choices else 'cancel' if 'cancel' in choices else None
    return {
        'type': 'approval-request', 'requestKey': request_key, 'reviewToken': review_token,
        'turnId': params['turnId'], 'itemId': params['itemId'],
        'command': command if _reviewable_text(command, 16000) else '',
        'cwd': cwd if _reviewable_text(cwd, 4096) else '',
        'reason': reason if _reviewable_text(reason, 4000) else '',
        'canAccept': bool(allow_decisions and complete and 'accept' in choices),
        'rejectDecision': reject if allow_decisions else None,
        'incomplete': not complete, '_rpcId': request_id,
    }


def file_approval(message, native_id, socket_identity, allow_decisions=False, proposal=None):
    """Bind a file decision to a complete proposal observed on this connection."""
    if not isinstance(message, dict) or message.get('method') != 'item/fileChange/requestApproval':
        return None
    request_id, params = message.get('id'), message.get('params')
    if (type(request_id) not in (str, int) or isinstance(request_id, str) and (not request_id or len(request_id) > 200)
            or not isinstance(params, dict) or params.get('threadId') != native_id
            or not all(isinstance(params.get(key), str) and params[key] for key in ('turnId', 'itemId'))):
        return None
    available = params.get('availableDecisions')
    choices = {'accept', 'decline', 'cancel'} if available is None else set(
        choice for choice in available if isinstance(choice, str)) if isinstance(available, list) else set()
    reject = 'decline' if 'decline' in choices else 'cancel' if 'cancel' in choices else None
    reason = params.get('reason')
    known = {'threadId', 'turnId', 'itemId', 'startedAtMs', 'reason', 'grantRoot', 'environmentId', 'availableDecisions'}
    metadata_complete = (not (set(params) - known) and params.get('grantRoot') is None
                         and params.get('environmentId') in (None, 'local')
                         and (reason is None or _reviewable_text(reason, 4000)))
    return bind_file_proposal({
        'type': 'approval-request', 'approvalKind': 'file',
        'requestKey': _digest([socket_identity, native_id, type(request_id).__name__, request_id]),
        '_baseReviewToken': _digest([message['method'], params]),
        '_fileMetadataComplete': metadata_complete,
        '_fileAcceptEnabled': bool(allow_decisions and 'accept' in choices),
        'turnId': params['turnId'], 'itemId': params['itemId'],
        'command': '', 'cwd': '', 'reason': reason if _reviewable_text(reason, 4000) else '', 'canAccept': False,
        'rejectDecision': reject if allow_decisions else None, 'incomplete': True, '_rpcId': request_id,
    }, proposal)


def bind_file_proposal(entry, proposal):
    complete = bool(proposal and entry['_fileMetadataComplete'])
    return {**entry, 'files': proposal or [], 'incomplete': not complete,
            'canAccept': bool(complete and entry['_fileAcceptEnabled']),
            'reviewToken': _digest([entry['_baseReviewToken'], proposal])}


def reviewable_file_proposal(raw, event):
    """Approval uses complete, unambiguous text, never the truncated event view."""
    if not event or event['type'] not in {'files-start', 'files-update'}:
        return None
    if event['filesTruncated'] or not event['files'] or any(file['truncated'] for file in event['files']):
        return None
    params = raw['params']
    item = params.get('item') if event['type'] == 'files-start' else params
    if event['type'] == 'files-start' and item.get('status') != 'inProgress':
        return None
    paths = []
    for change in item['changes']:
        kind = change['kind']
        if set(change) - {'path', 'kind', 'diff'} or set(kind) - {'type', 'move_path'}:
            return None
        for path in (change['path'], kind.get('move_path')):
            if path is None:
                continue
            if not _reviewable_text(path, 4096) or not Path(path).is_absolute() or path in paths:
                return None
            paths.append(path)
        if not _reviewable_text(change['diff'], 16000):
            return None
    return event['files']


def user_question(message, native_id, socket_identity, allow_decisions):
    """Project supported questions without storing their text or answers."""
    if not isinstance(message, dict) or message.get('method') != 'item/tool/requestUserInput':
        return None
    request_id, params = message.get('id'), message.get('params')
    if (type(request_id) not in (str, int) or isinstance(request_id, str) and (not request_id or len(request_id) > 200)
            or not isinstance(params, dict) or params.get('threadId') != native_id
            or not all(isinstance(params.get(key), str) and params[key] for key in ('turnId', 'itemId'))):
        return None
    prompts, ids = [], []
    try:
        items = params.get('questions')
        if (set(params) - {'threadId', 'turnId', 'itemId', 'questions', 'isBlocking', 'autoResolutionMs'}
                or type(params.get('isBlocking')) is not bool or not isinstance(items, list) or not 1 <= len(items) <= 8):
            raise ValueError()
        for item in items:
            if (not isinstance(item, dict) or set(item) - {'id', 'header', 'question', 'options', 'isOther', 'isSecret'}
                    or item.get('isSecret', False) is not False or type(item.get('isOther', False)) is not bool):
                raise ValueError()
            qid, header, text = item.get('id'), item.get('header'), item.get('question')
            if (not _reviewable_text(qid, 200) or not qid.strip() or qid in ids
                    or not _reviewable_text(header, 100) or not _reviewable_text(text, 4000) or not text.strip()):
                raise ValueError()
            options = item.get('options')
            if options is None:
                options = []
            if not isinstance(options, list) or len(options) > 32:
                raise ValueError()
            projected = []
            for option in options:
                if (not isinstance(option, dict) or set(option) != {'label', 'description'}
                        or not _reviewable_text(option['label'], 4000) or not option['label'].strip()
                        or not _reviewable_text(option['description'], 4000)
                        or any(previous['label'] == option['label'] for previous in projected)):
                    raise ValueError()
                projected.append({'label': option['label'], 'description': option['description']})
            if item.get('isOther') and projected and not any(option['label'] == 'None of the above' for option in projected):
                projected.append({'label': 'None of the above', 'description': '以上都不是，也可以输入自己的回答'})
            ids.append(qid)
            prompts.append({'header': header, 'question': text, 'options': projected})
        complete = True
    except ValueError:
        # Do not expose secret or unsupported question content.
        prompts, ids, complete = [], [], False
    return {
        'type': 'question-request',
        'requestKey': _digest([socket_identity, native_id, type(request_id).__name__, request_id]),
        'reviewToken': _digest([message['method'], params]),
        'turnId': params['turnId'], 'itemId': params['itemId'],
        'questions': prompts, 'blocking': params.get('isBlocking') is True,
        'canAnswer': bool(allow_decisions and complete), 'incomplete': not complete,
        '_rpcId': request_id, '_ids': ids,
    }


def file_changes(changes):
    """Bound a patch snapshot without inventing missing files or diff lines."""
    if not isinstance(changes, list):
        return None
    result, remaining, incomplete = [], 64000, len(changes) > 30
    for change in changes[:30]:
        if not isinstance(change, dict) or not isinstance(change.get('kind'), dict):
            incomplete = True
            continue
        kind = change['kind']
        path, diff, move = change.get('path'), change.get('diff'), kind.get('move_path')
        if (kind.get('type') not in ('add', 'update', 'delete') or not isinstance(path, str)
                or not isinstance(diff, str) or (move is not None and not isinstance(move, str))):
            incomplete = True
            continue
        size = min(16000, remaining)
        result.append({'path': path[:4096], 'kind': kind['type'], 'movePath': move[:4096] if move is not None else None,
                       'diff': diff[:size], 'truncated': len(diff) > size or len(path) > 4096 or bool(move and len(move) > 4096)})
        remaining -= min(len(diff), size)
    return result, incomplete


def visible_event(message, native_id):
    """Project public output only; never forward reasoning or RPC requests."""
    if not isinstance(message, dict) or "id" in message:
        return None
    method, params = message.get("method"), message.get("params")
    if not isinstance(params, dict) or params.get("threadId") != native_id:
        return None
    turn = params.get("turnId")
    if method == "turn/completed":
        finished = params.get("turn")
        if not isinstance(finished, dict) or not isinstance(finished.get("id"), str):
            return None
        if finished.get("status") not in ("completed", "failed", "interrupted"):
            return None
        return {"type": "turn-complete", "turnId": finished["id"], "status": finished["status"]}
    if not isinstance(turn, str) or not turn:
        return None
    if method == 'thread/tokenUsage/updated':
        usage = params.get('tokenUsage')
        if not isinstance(usage, dict):
            return None
        total, last = usage.get('total'), usage.get('last')
        if not isinstance(total, dict) or not isinstance(last, dict):
            return None
        projected = {key: total[key] for key in ('inputTokens', 'outputTokens', 'totalTokens',
                     'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningOutputTokens')
                     if type(total.get(key)) is int and 0 <= total[key] <= 9007199254740991}
        for key, value in (('contextTokens', last.get('totalTokens')), ('contextWindow', usage.get('modelContextWindow'))):
            if type(value) is int and 0 <= value <= 9007199254740991 and (key != 'contextWindow' or value > 0):
                projected[key] = value
        return {'type': 'usage-update', 'turnId': turn, 'usage': projected}
    if method == 'turn/plan/updated':
        steps, explanation = params.get('plan'), params.get('explanation')
        if not isinstance(steps, list) or (explanation is not None and not isinstance(explanation, str)):
            return None
        statuses = {'pending': 'pending', 'inProgress': 'in_progress', 'completed': 'completed'}
        if any(not isinstance(step, dict) or not isinstance(step.get('step'), str)
               or not isinstance(step.get('status'), str) or step['status'] not in statuses for step in steps):
            return None
        truncated = len(steps) > 100 or len(explanation or '') > 16000 or any(len(step['step']) > 4000 for step in steps)
        return {'type': 'plan-update', 'turnId': turn, 'explanation': (explanation or '')[:16000],
                'steps': [{'text': step['step'][:4000], 'status': statuses[step['status']]} for step in steps[:100]],
                'truncated': truncated}
    if method in ("item/started", "item/completed"):
        item = params.get("item")
        if isinstance(item, dict) and item.get('type') in ('mcpToolCall', 'dynamicToolCall', 'webSearch'):
            tool = tool_snapshot(item, method == 'item/completed')
            return {**tool, 'type': 'tool-start' if method == 'item/started' else 'tool-complete',
                    'turnId': turn, 'itemId': item['id']} if tool else None
        if isinstance(item, dict) and item.get('type') == 'fileChange':
            item_id, status = item.get('id'), item.get('status')
            projected = file_changes(item.get('changes'))
            if (not isinstance(item_id, str) or not item_id or status not in ('inProgress', 'completed', 'failed', 'declined')
                    or projected is None):
                return None
            return {'type': 'files-start' if method == 'item/started' else 'files-complete',
                    'turnId': turn, 'itemId': item_id, 'status': status,
                    'files': projected[0], 'filesTruncated': projected[1]}
        if isinstance(item, dict) and item.get("type") == "commandExecution":
            item_id, command, cwd, status = (item.get(key) for key in ("id", "command", "cwd", "status"))
            if (not isinstance(item_id, str) or not item_id or not isinstance(command, str)
                    or not isinstance(cwd, str) or status not in ("inProgress", "completed", "failed", "declined")):
                return None
            output = item.get("aggregatedOutput")
            if not isinstance(output, str):
                output = None
            exit_code, duration = item.get("exitCode"), item.get("durationMs")
            return {"type": "command-start" if method == "item/started" else "command-complete",
                    "turnId": turn, "itemId": item_id, "command": command[:16000], "cwd": cwd[:4096],
                    "metadataTruncated": len(command) > 16000 or len(cwd) > 4096,
                    "status": status, "output": output[-16000:] if output is not None else None,
                    "outputTruncated": output is not None and len(output) > 16000,
                    "exitCode": exit_code if type(exit_code) is int else None,
                    "durationMs": duration if type(duration) is int and duration >= 0 else None}
        if not isinstance(item, dict) or item.get("type") not in ("agentMessage", "plan") or not isinstance(item.get("id"), str) or not item["id"]:
            return None
        kind = "plan" if item["type"] == "plan" else "message"
        if method == "item/started":
            return {"type": "item-start", "turnId": turn, "itemId": item["id"], "kind": kind}
        text = item.get("text")
        if not isinstance(text, str):
            return None
        return {"type": "item-complete", "turnId": turn, "itemId": item["id"], "kind": kind, "text": text}
    item_id, text = params.get("itemId"), params.get("delta")
    if method == 'item/mcpToolCall/progress' and isinstance(item_id, str) and item_id and isinstance(params.get('message'), str):
        return {'type': 'tool-progress', 'turnId': turn, 'itemId': item_id,
                'text': params['message'][:4000], 'truncated': len(params['message']) > 4000}
    if method == 'item/fileChange/patchUpdated' and isinstance(item_id, str) and item_id:
        projected = file_changes(params.get('changes'))
        if projected is not None:
            return {'type': 'files-update', 'turnId': turn, 'itemId': item_id, 'status': None,
                    'files': projected[0], 'filesTruncated': projected[1]}
    if method == "item/commandExecution/outputDelta" and isinstance(item_id, str) and item_id and isinstance(text, str):
        return {"type": "command-output", "turnId": turn, "itemId": item_id,
                "text": text[-16000:], "truncated": len(text) > 16000}
    kind = {"item/agentMessage/delta": "message", "item/plan/delta": "plan"}.get(method)
    if kind and isinstance(item_id, str) and item_id and isinstance(text, str):
        return {"type": "delta", "turnId": turn, "itemId": item_id, "kind": kind, "text": text}
    return None


async def rpc(socket, request_id, method, params, buffered):
    await socket.send(json.dumps({"id": request_id, "method": method, "params": params}))
    while True:
        message = json.loads(await asyncio.wait_for(socket.recv(), 8))
        if isinstance(message, dict) and message.get("id") == request_id and "method" not in message:
            if "error" in message or not isinstance(message.get("result"), dict):
                raise ValueError("原会话订阅不可用")
            return message["result"]
        buffered.append(message)
        if len(buffered) > 4096:
            raise ValueError("原会话订阅消息过多")


def recovery_targets(value):
    if not isinstance(value, list) or len(value) > 10:
        return set()
    targets = set()
    for item in value:
        if (not isinstance(item, dict) or set(item) != {'turnId', 'itemId', 'kind'}
                or any(not isinstance(item.get(key), str) or not 0 < len(item[key]) <= 256 for key in ('turnId', 'itemId'))
                or item.get('kind') not in ('message', 'plan', 'tool', 'command', 'files')):
            return set()
        targets.add((item['turnId'], item['itemId'], item['kind']))
    return targets


def recovered_events(result, targets):
    """Recover requested public results, never infer tool completion from turn completion."""
    data = result.get('data') if isinstance(result, dict) else None
    if not isinstance(data, list) or len(data) > 10:
        return []
    matches = {}
    kinds = {'agentMessage': 'message', 'plan': 'plan', 'mcpToolCall': 'tool',
             'dynamicToolCall': 'tool', 'webSearch': 'tool', 'commandExecution': 'command', 'fileChange': 'files'}
    for turn in data:
        if (not isinstance(turn, dict) or not isinstance(turn.get('id'), str)
                or turn.get('status') not in ('inProgress', 'completed', 'failed', 'interrupted')
                or turn.get('itemsView') != 'full' or not isinstance(turn.get('items'), list)):
            continue
        for item in turn['items']:
            if not isinstance(item, dict):
                continue
            item_type = item.get('type')
            kind = kinds.get(item_type) if isinstance(item_type, str) else None
            if not kind or not isinstance(item.get('id'), str):
                continue
            key = (turn['id'], item['id'], kind)
            if key in targets:
                matches.setdefault(key, []).append((item, turn['status']))
    events = []
    for (turn_id, item_id, kind), values in matches.items():
        if len(values) != 1:
            continue
        item, turn_status = values[0]
        if kind in ('message', 'plan'):
            text = item.get('text')
            if turn_status == 'completed' and isinstance(text, str) and 0 < len(text) <= 1_000_000:
                events.append({'type': 'item-recovered', 'turnId': turn_id, 'itemId': item_id, 'kind': kind, 'text': text})
            continue
        # Web items have no status in this protocol. A completed full turn is
        # required; other tool types must carry their own terminal status.
        terminal = turn_status == 'completed' if item['type'] == 'webSearch' else item.get('status') in ('completed', 'failed', 'declined')
        if terminal:
            event = visible_event({'method': 'item/completed', 'params': {
                'threadId': 'history', 'turnId': turn_id, 'item': item}}, 'history')
            if event:
                events.append({**event, 'recovered': True})
    return events


async def initialize_loaded(socket, bridge, native_id, buffered):
    result = await rpc(socket, 1, "initialize", {"clientInfo": {
        "name": "newma_desk_live_watch", "title": "Desk Live Watch", "version": "0.1.0"},
        "capabilities": {"experimentalApi": True}}, buffered)
    from pathlib import Path
    if not result.get("codexHome") or Path(result["codexHome"]).resolve() != bridge.codex_home:
        raise ValueError("原运行端的数据目录不匹配")
    await socket.send(json.dumps({"method": "initialized"}))
    cursor, seen = None, set()
    for index in range(20):
        result = await rpc(socket, 2 + index, "thread/loaded/list", {"limit": 100, "cursor": cursor}, buffered)
        values = result.get("data")
        if not isinstance(values, list) or any(not isinstance(item, str) for item in values):
            raise ValueError("原会话状态不可核验")
        if native_id in values:
            break
        cursor = result.get("nextCursor")
        if not cursor:
            raise ValueError("原会话未在运行端加载")
        if not isinstance(cursor, str) or cursor in seen:
            raise ValueError("原会话列表位置无效")
        seen.add(cursor)
    else:
        raise ValueError("原会话列表未读全")


async def subscribe(socket, bridge, native_id):
    """Subscribe without model/permission overrides; reject unloaded threads."""
    buffered = []
    await initialize_loaded(socket, bridge, native_id, buffered)
    result = await rpc(socket, 100, "thread/resume", {"threadId": native_id, "excludeTurns": True}, buffered)
    if not isinstance(result.get("thread"), dict) or result["thread"].get("id") != native_id:
        raise ValueError("原会话身份不可核验")
    return buffered


async def recover_latest(bridge, native_id, socket_identity, targets):
    """Use a separate bounded reader so an unsupported or large snapshot cannot stall live events."""
    info = bridge.socket_path.stat()
    if [info.st_dev, info.st_ino] != socket_identity or not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        return []
    from websockets.asyncio.client import unix_connect
    async with unix_connect(str(bridge.socket_path), compression=None, open_timeout=3, close_timeout=1,
                            max_size=2 * 1024 * 1024) as reader:
        buffered = []
        await initialize_loaded(reader, bridge, native_id, buffered)
        cursor, seen, events, remaining = None, set(), [], set(targets)
        for page in range(5):
            result = await rpc(reader, 100 + page, 'thread/turns/list', {'threadId': native_id, 'limit': 10,
                'sortDirection': 'desc', 'itemsView': 'full', **({'cursor': cursor} if cursor else {})}, buffered)
            batch = recovered_events(result, remaining)
            events.extend(batch)
            for event in batch:
                kind = event.get('kind') or {'tool-complete': 'tool', 'command-complete': 'command', 'files-complete': 'files'}[event['type']]
                remaining.discard((event['turnId'], event['itemId'], kind))
            cursor = result.get('nextCursor')
            if not remaining or not isinstance(cursor, str) or not cursor or cursor in seen:
                break
            seen.add(cursor)
        if any(kind in ('tool', 'command') for _, _, kind in remaining):
            from .codex_watch_recovery import rollout_outputs
            try:
                result = await rpc(reader, 200, 'thread/read', {'threadId': native_id}, buffered)
                thread = result.get('thread')
                if isinstance(thread, dict) and thread.get('id') == native_id:
                    events.extend(await asyncio.to_thread(rollout_outputs, thread.get('path'), bridge.codex_home, native_id, remaining))
            except (OSError, ValueError, TimeoutError):
                pass  # A missing rollout must not discard verified native results.
        return events


def install_codex_watch(app, catalog, tasks, token, gate, *, owned=None, allow_decisions=False):
    @app.websocket("/api/local-sessions/tasks/{task_id}/codex-live/stream")
    async def stream(websocket: WebSocket, task_id: str):
        origin = ("https" if websocket.url.scheme == "wss" else "http") + "://" + websocket.url.netloc
        if (websocket.url.hostname not in {"127.0.0.1", "localhost", "::1", "testserver"}
                or (websocket.client and websocket.client.host not in {"127.0.0.1", "::1", "testclient"})
                or websocket.headers.get("origin") != origin):
            await websocket.close(code=1008)
            return
        await websocket.accept()
        workers = []
        try:
            auth = await asyncio.wait_for(websocket.receive_json(), 5)
            if (not isinstance(auth, dict) or not isinstance(auth.get("token"), str)
                    or not hmac.compare_digest(auth["token"], token) or auth.get("confirm") is not True
                    or not isinstance(auth.get("sessionId"), str)):
                await websocket.close(code=1008)
                return
            session_id = auth["sessionId"]
            recover = recovery_targets(auth.get('recover'))

            def scope():
                with gate:
                    task = tasks.get(task_id)
                    bridge = getattr(catalog, "codex_live", None)
                    record = getattr(catalog, "records", {}).get(session_id) or {}
                    card = record.get("card") or {}
                    profile = getattr(catalog, "codex_profile", None)
                    prefix = f"codex:profile-{profile}:" if profile else "codex:"
                    native = card.get("nativeId")
                    if (not bridge or not task or task.get("source") != "session" or task.get("tool") != "codex"
                            or task.get("nativeSource") or task.get("disposition") != "active"
                            or task.get("sessionId") != session_id or card.get("id") != session_id
                            or card.get("tool") != "codex" or not isinstance(native, str) or not native
                            or session_id != prefix + native or getattr(catalog, "process_error", False)
                            or tasks.adopted_session(session_id) or (owned and owned(session_id))):
                        raise ValueError("原会话身份或连接状态已变化")
                    return bridge, native

            bridge, native = await asyncio.to_thread(scope)

            def binding():
                # Keep the hot token path independent of the machine-wide
                # catalog scan, while still stopping when this card is moved,
                # adopted, or handed to a native terminal.
                task = tasks.get(task_id)
                if (getattr(catalog, "codex_live", None) is not bridge or not task
                        or task.get("source") != "session" or task.get("tool") != "codex"
                        or task.get("nativeSource") or task.get("disposition") != "active"
                        or task.get("sessionId") != session_id or (owned and owned(session_id))):
                    raise ValueError("原会话身份或连接状态已变化")

            info = bridge.socket_path.stat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
                raise ValueError("原运行端不可核验")
            socket_identity = [info.st_dev, info.st_ino]
            from websockets.asyncio.client import unix_connect
            async with unix_connect(str(bridge.socket_path), compression=None, open_timeout=3, close_timeout=1,
                                    max_size=16 * 1024 * 1024) as upstream:
                buffered = await subscribe(upstream, bridge, native)
                if await asyncio.to_thread(scope) != (bridge, native):
                    raise ValueError("原会话身份已变化")
                await websocket.send_json({"type": "ready", "sessionId": session_id})
                pending, resolved = {}, set()
                file_proposals = {}
                approval_lock, send_lock = asyncio.Lock(), asyncio.Lock()

                async def send_event(event):
                    async with send_lock:
                        await websocket.send_json(event)

                def reserve(entry, decision):
                    with gate:
                        binding()
                        current = bridge.socket_path.stat()
                        if [current.st_dev, current.st_ino] != socket_identity:
                            raise ValueError('原运行端已变化')
                        return tasks.reserve_codex_watch_decision(entry['requestKey'], task_id, session_id,
                                                                  entry['reviewToken'], decision)

                async def offer_revision(entry, rejected_token):
                    if (entry and entry.get('approvalKind') == 'file' and entry.get('_fileMetadataComplete')
                            and not entry.get('delivery')
                            and isinstance(rejected_token, str) and len(rejected_token) == 64
                            and rejected_token != entry['reviewToken']
                            and not await asyncio.to_thread(tasks.codex_watch_receipt, entry['requestKey'])):
                        await send_event({'type': 'approval-revised', 'requestKey': entry['requestKey'],
                            'rejectedReviewToken': rejected_token,
                            'approval': {k: v for k, v in entry.items() if not k.startswith('_')}})
                        return True
                    return False

                async def decision(message):
                    key = message.get('requestKey')
                    async with approval_lock:
                        entry = pending.get(key) if isinstance(key, str) else None
                        choice = message.get('decision')
                        # The patch may already have changed before this click reached us.
                        if (allow_decisions and message.get('confirm') is True and choice in ('accept', 'decline', 'cancel')
                                and await offer_revision(entry, message.get('reviewToken'))):
                            return
                        if (not allow_decisions or not entry or entry.get('_kind') != 'approval' or message.get('confirm') is not True
                                or not isinstance(message.get('reviewToken'), str)
                                or not hmac.compare_digest(message['reviewToken'], entry['reviewToken'])
                                or choice not in ({'accept'} if entry['canAccept'] else set()) | ({entry['rejectDecision']} if entry['rejectDecision'] else set())):
                            await send_event({'type': 'approval-error', 'requestKey': key or '',
                                              'message': '审批请求已变化或不支持该选择，请在原端核验。'})
                            return
                    try:
                        # Keep receiving proposal changes while the native state is checked.
                        await asyncio.to_thread(bridge.verify_approval_turn, native, entry['turnId'])
                    except Exception:
                        async with approval_lock:
                            if pending.get(key) is entry:
                                pending.pop(key, None)
                            await send_event({'type': 'approval-error', 'requestKey': key,
                                              'message': '原会话审批状态无法核验，请在原端处理。'})
                        return
                    async with approval_lock:
                        if pending.get(key) is not entry:
                            revised = pending.get(key)
                            # Nothing was reserved or sent by this attempt. Only a still
                            # pending file proposal can be reviewed again on this connection.
                            if (revised and entry.get('approvalKind') == revised.get('approvalKind') == 'file'
                                    and (entry['turnId'], entry['itemId']) == (revised['turnId'], revised['itemId'])
                                    and await offer_revision(revised, entry['reviewToken'])):
                                return
                            await send_event({'type': 'approval-error', 'requestKey': key,
                                              'message': '核验期间请求已变化，本次选择未发送；请重新连接后核对。'})
                            return
                        try:
                            inserted, status = await asyncio.to_thread(reserve, entry, choice)
                        except Exception:
                            pending.pop(key, None)
                            await send_event({'type': 'approval-error', 'requestKey': key,
                                              'message': '原会话审批状态无法核验，请在原端处理。'})
                            return
                        if inserted:
                            try:
                                await upstream.send(json.dumps({'id': entry['_rpcId'], 'result': {'decision': choice}}))
                                await asyncio.to_thread(tasks.mark_codex_watch_decision_sent, key)
                                status = 'sent'
                            except Exception:
                                status = 'unconfirmed'
                        entry['delivery'] = status
                        await send_event({'type': 'approval-receipt', 'requestKey': key, 'status': status})

                async def answer_question(message):
                    key = message.get('requestKey')
                    async with approval_lock:
                        entry = pending.get(key) if isinstance(key, str) else None
                        answers, skip = message.get('answers'), message.get('skip')
                        valid_answers = (isinstance(answers, list) and type(skip) is bool and
                            (answers == [] if skip else entry is not None and len(answers) == len(entry.get('_ids', []))
                             and all(isinstance(value, str) and value.strip() and len(value) <= 4000 for value in answers)))
                        if (not allow_decisions or not entry or entry.get('_kind') != 'question' or not entry['canAnswer']
                                or message.get('confirm') is not True or not isinstance(message.get('reviewToken'), str)
                                or not hmac.compare_digest(message['reviewToken'], entry['reviewToken']) or not valid_answers):
                            await send_event({'type': 'question-error', 'requestKey': key or '',
                                              'message': '问题或回答已变化，请在原端核验。'})
                            return
                        try:
                            await asyncio.to_thread(bridge.verify_question_turn, native, entry['turnId'], entry['blocking'])
                            inserted, status = await asyncio.to_thread(reserve, entry, 'question-skip' if skip else 'question-answer')
                        except Exception:
                            pending.pop(key, None)
                            await send_event({'type': 'question-error', 'requestKey': key,
                                              'message': '原会话提问状态无法核验，请在原端处理。'})
                            return
                        if inserted:
                            try:
                                result = {} if skip else {qid: {'answers': [answer]} for qid, answer in zip(entry['_ids'], answers)}
                                await upstream.send(json.dumps({'id': entry['_rpcId'], 'result': {'answers': result}}, ensure_ascii=False))
                                await asyncio.to_thread(tasks.mark_codex_watch_decision_sent, key)
                                status = 'sent'
                            except Exception:
                                status = 'unconfirmed'
                        entry['delivery'] = status
                        await send_event({'type': 'question-receipt', 'requestKey': key, 'status': status})

                async def output():
                    async def forward(raw):
                        await asyncio.to_thread(binding)
                        event = visible_event(raw, native)
                        async with approval_lock:
                            # A request binds only to file state witnessed on this socket,
                            # not historical fragments retained by the browser.
                            params = raw.get('params') if isinstance(raw, dict) else None
                            method = raw.get('method') if isinstance(raw, dict) else None
                            if isinstance(params, dict) and params.get('threadId') == native and 'id' not in raw:
                                item = params.get('item')
                                item_id = item.get('id') if isinstance(item, dict) else params.get('itemId')
                                turn_id = params.get('turnId')
                                identity = (turn_id, item_id) if isinstance(turn_id, str) and isinstance(item_id, str) else None
                                file_event = (method == 'item/fileChange/patchUpdated' or
                                    method in {'item/started', 'item/completed'} and isinstance(item, dict)
                                    and (item.get('type') == 'fileChange' or identity in file_proposals))
                                if identity and file_event:
                                    if method == 'item/completed':
                                        file_proposals.pop(identity, None)
                                        for key, entry in list(pending.items()):
                                            if entry.get('approvalKind') == 'file' and (entry['turnId'], entry['itemId']) == identity:
                                                pending.pop(key, None)
                                                resolved.add((type(entry['_rpcId']).__name__, entry['_rpcId']))
                                                await send_event({'type': 'approval-resolved', 'requestKey': key})
                                    else:
                                        started = bool(event and event['type'] == 'files-start' and event['status'] == 'inProgress') if method == 'item/started' else file_proposals.get(identity, (False, None))[0]
                                        proposal = reviewable_file_proposal(raw, event) if started else None
                                        file_proposals[identity] = (started, proposal)
                                        if len(file_proposals) > 64:
                                            file_proposals.pop(next(iter(file_proposals)))
                                        for key, entry in list(pending.items()):
                                            if (entry.get('approvalKind') == 'file' and not entry.get('delivery')
                                                    and (entry['turnId'], entry['itemId']) == identity):
                                                updated = bind_file_proposal(entry, proposal)
                                                if updated['reviewToken'] != entry['reviewToken']:
                                                    pending[key] = updated
                                                    await send_event({k: v for k, v in updated.items() if not k.startswith('_')})
                            request_params = raw.get('params', {}) if isinstance(raw, dict) else {}
                            request_identity = (request_params.get('turnId'), request_params.get('itemId')) if isinstance(request_params, dict) else None
                            proposal = file_proposals.get(request_identity, (False, None))[1] if request_identity and all(isinstance(v, str) for v in request_identity) else None
                            request = (command_approval(raw, native, socket_identity, allow_decisions)
                                       or file_approval(raw, native, socket_identity, allow_decisions, proposal))
                            if request:
                                request['_kind'] = 'approval'
                            else:
                                request = user_question(raw, native, socket_identity, allow_decisions)
                                if request:
                                    request['_kind'] = 'question'
                            if request:
                                identity = (type(request['_rpcId']).__name__, request['_rpcId'])
                                if identity in resolved:
                                    return
                                key = request['requestKey']
                                request['delivery'] = await asyncio.to_thread(tasks.codex_watch_receipt, key)
                                pending[key] = request
                                await send_event({key: value for key, value in request.items() if not key.startswith('_')})
                                return
                            if (isinstance(raw, dict) and raw.get('method') == 'serverRequest/resolved'
                                    and isinstance(raw.get('params'), dict) and raw['params'].get('threadId') == native):
                                request_id = raw['params'].get('requestId')
                                if type(request_id) in (str, int):
                                    resolved.add((type(request_id).__name__, request_id))
                                for key, entry in list(pending.items()):
                                    if type(entry['_rpcId']) is type(request_id) and entry['_rpcId'] == request_id:
                                        pending.pop(key, None)
                                        await send_event({'type': entry['_kind'] + '-resolved', 'requestKey': key})
                        if event:
                            if event['type'] == 'turn-complete':
                                async with approval_lock:
                                    for identity in list(file_proposals):
                                        if identity[0] == event['turnId']:
                                            file_proposals.pop(identity, None)
                                    for key, entry in list(pending.items()):
                                        if entry['turnId'] == event['turnId']:
                                            pending.pop(key, None)
                                            await send_event({'type': entry['_kind'] + '-resolved', 'requestKey': key})
                            await send_event(event)
                    for event in buffered:
                        await forward(event)
                    async for raw in upstream:
                        await forward(json.loads(raw))

                async def input():
                    while True:
                        message = await websocket.receive_json()
                        if not isinstance(message, dict):
                            raise ValueError("不支持的原会话操作")
                        if message.get('type') == 'ping':
                            await send_event({'type': 'pong'})
                        elif message.get('type') == 'approval-decision':
                            await decision(message)
                        elif message.get('type') == 'question-answer':
                            await answer_question(message)
                        else:
                            raise ValueError("不支持的原会话操作")

                workers = [asyncio.create_task(output()), asyncio.create_task(input())]
                if recover:
                    async def recover_in_background():
                        try:
                            async with asyncio.timeout(4):
                                events = await recover_latest(bridge, native, socket_identity, recover)
                                if await asyncio.to_thread(scope) != (bridge, native):
                                    return
                                current = bridge.socket_path.stat()
                                if [current.st_dev, current.st_ino] != socket_identity:
                                    return
                                for event in events:
                                    await asyncio.to_thread(binding)
                                    await send_event(event)
                        except Exception:
                            return
                    workers.append(asyncio.create_task(recover_in_background()))
                done, _ = await asyncio.wait(workers[:2], return_when=asyncio.FIRST_COMPLETED)
                for worker in done:
                    await worker
        except WebSocketDisconnect:
            pass
        except Exception:
            with suppress(Exception):
                await websocket.send_json({"type": "error", "message": "原会话实时连接已断开或不可核验；历史与草稿保留"})
        finally:
            for worker in workers:
                worker.cancel()
            if workers:
                await asyncio.gather(*workers, return_exceptions=True)
            with suppress(Exception):
                await websocket.close()

