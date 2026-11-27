import asyncio
import json
import socket
import tempfile
import threading
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.codex_watch import recovery_targets, recovered_events, recover_latest, visible_event
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


class FakeUpstream:
    def __init__(self, home, *, loaded=True):
        self.home, self.loaded, self.sent = home, loaded, []
        self.queue = asyncio.Queue()

    async def send(self, raw):
        self.loop = asyncio.get_running_loop()
        message = json.loads(raw)
        self.sent.append(message)
        method = message.get("method")
        if method == "initialize":
            await self.queue.put(json.dumps({"id": message["id"], "result": {"codexHome": str(self.home)}}))
        elif method == "thread/loaded/list":
            await self.queue.put(json.dumps({"id": message["id"], "result": {"data": ["native"] if self.loaded else [], "nextCursor": None}}))
        elif method == "thread/resume":
            # Notifications can arrive before the RPC response.
            await self.queue.put(json.dumps({"method": "item/started", "params": {"threadId": "native", "turnId": "turn", "item": {"type": "agentMessage", "id": "item"}}}))
            await self.queue.put(json.dumps({"id": message["id"], "result": {"thread": {"id": "native"}}}))
            await self.queue.put(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "other", "turnId": "turn", "itemId": "item", "delta": "wrong"}}))
            await self.queue.put(json.dumps({"method": "item/agentMessage/delta", "params": {"threadId": "native", "turnId": "turn", "itemId": "item", "delta": "hello"}}))
            await self.queue.put(json.dumps({"id": 50, "method": "item/commandExecution/requestApproval", "params": {"threadId": "native", "turnId": "turn"}}))
            await self.queue.put(json.dumps({"method": "item/completed", "params": {"threadId": "native", "turnId": "turn", "item": {"type": "agentMessage", "id": "item", "text": "hello world"}}}))

    async def recv(self):
        return await self.queue.get()

    def __aiter__(self):
        return self

    async def __anext__(self):
        return await self.recv()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass


def test_tool_notifications_project_only_public_text_and_known_metadata():
    item = {'type': 'mcpToolCall', 'id': 'tool', 'server': 'docs', 'tool': 'search',
            'arguments': {'q': 'synthetic'}, 'status': 'completed', 'durationMs': 0,
            'result': {'content': [{'type': 'text', 'text': '<b>plain text</b>'},
                                   {'type': 'image', 'data': 'DO_NOT_FORWARD_IMAGE'}],
                       '_meta': {'hidden': 'DO_NOT_FORWARD_META'}},
            'appContext': {'resourceUri': 'DO_NOT_EMBED_APP'}}
    message = {'method': 'item/completed', 'params': {'threadId': 'native', 'turnId': 'turn', 'item': item}}
    event = visible_event(message, 'native')
    assert event['type'] == 'tool-complete' and event['toolKind'] == 'mcp'
    assert event['name'] == 'docs.search' and json.loads(event['arguments']) == {'q': 'synthetic'}
    assert event['output'] == '<b>plain text</b>' and event['nonTextOmitted'] and event['durationMs'] == 0
    assert 'DO_NOT_' not in json.dumps(event)
    assert visible_event(message, 'other') is None
    assert visible_event({**message, 'id': 19}, 'native') is None
    item['result'] = {'structuredContent': {'count': 3}, 'content': []}
    assert json.loads(visible_event(message, 'native')['output']) == {'count': 3}
    item['error'] = {'message': 'x' * 17000}
    assert len(visible_event(message, 'native')['error']) == 16000
    assert visible_event(message, 'native')['truncated']


def test_dynamic_and_web_tool_notifications_keep_failure_and_no_result_distinct():
    params = {'threadId': 'native', 'turnId': 'turn', 'item': {'id': 'tool', 'type': 'dynamicToolCall',
        'tool': 'lookup', 'namespace': 'local', 'status': 'completed', 'success': False, 'arguments': None,
        'contentItems': [{'type': 'inputText', 'text': 'not found'}]}}
    message = {'method': 'item/completed', 'params': params}
    event = visible_event(message, 'native')
    assert event['status'] == 'failed' and event['output'] == 'not found' and event['arguments'] is None
    params['item'] = {'type': 'webSearch', 'id': 'web', 'query': '',
                      'action': {'type': 'findInPage', 'url': 'https://example.com', 'pattern': 'synthetic'}}
    event = visible_event(message, 'native')
    assert event['name'] == '页内查找' and event['output'] is None
    assert json.loads(event['arguments']) == {'url': 'https://example.com', 'pattern': 'synthetic'}
    assert visible_event({**message, 'method': 'item/started'}, 'native')['status'] == 'inProgress'


def test_mcp_progress_is_bounded_and_not_an_execution_request():
    message = {'method': 'item/mcpToolCall/progress', 'params': {
        'threadId': 'native', 'turnId': 'turn', 'itemId': 'tool', 'message': 'x' * 4001}}
    assert visible_event(message, 'native') == {'type': 'tool-progress', 'turnId': 'turn',
        'itemId': 'tool', 'text': 'x' * 4000, 'truncated': True}
    assert visible_event({**message, 'method': 'item/tool/call', 'id': 5}, 'native') is None


def test_plan_notifications_project_public_steps_and_preserve_empty_snapshots():
    params = {'threadId': 'native', 'turnId': 'turn', 'explanation': None,
              'plan': [{'step': 'research', 'status': 'completed'}, {'step': 'implement', 'status': 'inProgress'}]}
    message = {'method': 'turn/plan/updated', 'params': params}
    assert visible_event(message, 'native') == {'type': 'plan-update', 'turnId': 'turn', 'explanation': '',
        'steps': [{'text': 'research', 'status': 'completed'}, {'text': 'implement', 'status': 'in_progress'}], 'truncated': False}
    assert visible_event(message, 'other') is None
    assert visible_event({**message, 'id': 12}, 'native') is None
    assert visible_event({**message, 'params': {**params, 'plan': []}}, 'native')['steps'] == []
    assert visible_event({**message, 'params': {**params, 'plan': [{'step': 'x', 'status': 'unknown'}]}}, 'native') is None
    large = visible_event({**message, 'params': {**params, 'plan': [{'step': 'x' * 4001, 'status': 'pending'}] * 101}}, 'native')
    assert large['truncated'] and len(large['steps']) == 100 and len(large['steps'][0]['text']) == 4000


def test_usage_snapshot_keeps_thread_totals_separate_from_last_request_and_omits_unknowns():
    params = {'threadId': 'native', 'turnId': 'turn', 'tokenUsage': {
        'total': {'inputTokens': 10000, 'outputTokens': 500, 'totalTokens': 10500,
                  'cachedInputTokens': 8000, 'cacheWriteInputTokens': 0, 'reasoningOutputTokens': 100},
        'last': {'totalTokens': 850}, 'modelContextWindow': 1000}}
    message = {'method': 'thread/tokenUsage/updated', 'params': params}
    event = visible_event(message, 'native')
    assert event == {'type': 'usage-update', 'turnId': 'turn', 'usage': {
        **params['tokenUsage']['total'], 'contextTokens': 850, 'contextWindow': 1000}}
    assert visible_event(message, 'other') is None
    assert visible_event({**message, 'id': 99}, 'native') is None
    params['tokenUsage'] = {'total': {'inputTokens': -1, 'outputTokens': 0, 'totalTokens': True,
                                    'cachedInputTokens': 2**54}, 'last': {}, 'modelContextWindow': None}
    assert visible_event(message, 'native')['usage'] == {'outputTokens': 0}
    params['tokenUsage'] = {'total': {}, 'last': {}, 'modelContextWindow': 0}
    assert visible_event(message, 'native')['usage'] == {}


def test_recovery_projects_only_requested_unambiguous_completed_text():
    targets = recovery_targets([{'turnId': 'turn', 'itemId': 'reply', 'kind': 'message'},
                                {'turnId': 'turn', 'itemId': 'plan', 'kind': 'plan'}])
    turn = {'id': 'turn', 'status': 'completed', 'itemsView': 'full', 'items': [
        {'type': 'agentMessage', 'id': 'reply', 'text': 'complete'},
        {'type': 'plan', 'id': 'plan', 'text': 'plan text'},
        {'type': 'userMessage', 'id': 'secret', 'text': 'never project'},
        {'type': 'agentMessage', 'id': 'other', 'text': 'not requested'}]}
    assert recovered_events({'data': [turn]}, targets) == [
        {'type': 'item-recovered', 'turnId': 'turn', 'itemId': 'reply', 'kind': 'message', 'text': 'complete'},
        {'type': 'item-recovered', 'turnId': 'turn', 'itemId': 'plan', 'kind': 'plan', 'text': 'plan text'}]
    assert not recovered_events({'data': [{**turn, 'status': 'inProgress'}]}, targets)
    assert not recovered_events({'data': [{**turn, 'itemsView': 'summary'}]}, targets)
    assert not recovered_events({'data': [{**turn, 'id': 'other-turn'}]}, targets)
    assert not recovered_events({'data': [{**turn, 'items': [turn['items'][0], turn['items'][0]]}]}, targets)
    assert not recovery_targets([{'turnId': 'turn', 'itemId': 'reply', 'kind': 'message'}] * 11)


def test_recovery_rejects_oversized_or_malformed_identity_and_content():
    assert not recovery_targets([{'turnId': 'x' * 257, 'itemId': 'i', 'kind': 'message'}])
    assert not recovery_targets([{'turnId': 't', 'itemId': 'i', 'kind': 'approval'}])
    targets = recovery_targets([{'turnId': 't', 'itemId': 'i', 'kind': 'message'}])
    assert not recovered_events({'data': [{'id': 't', 'status': 'completed', 'itemsView': 'full',
        'items': [{'type': 'agentMessage', 'id': 'i', 'text': 'x' * 1_000_001}]}]}, targets)
    assert not recovered_events({'data': [{'id': 't', 'status': 'completed', 'itemsView': 'full',
        'items': [{'type': [], 'id': 'i', 'text': 'x'}, {'type': 'agentMessage', 'id': [], 'text': 'x'}]}]}, targets)


def test_recovery_preserves_individual_tool_outcomes_and_never_runs_requests():
    items = [
        {'type': 'mcpToolCall', 'id': 'mcp', 'server': 'docs', 'tool': 'search', 'status': 'completed',
         'arguments': {'q': 'test'}, 'result': {'content': [{'type': 'text', 'text': 'result'}]}},
        {'type': 'dynamicToolCall', 'id': 'dynamic', 'tool': 'lookup', 'status': 'completed', 'success': False,
         'contentItems': [{'type': 'inputText', 'text': 'failed result'}]},
        {'type': 'commandExecution', 'id': 'cmd', 'command': 'synthetic', 'cwd': '/tmp', 'status': 'failed',
         'aggregatedOutput': 'error', 'exitCode': 1},
        {'type': 'fileChange', 'id': 'file', 'status': 'declined', 'changes': []},
        {'type': 'webSearch', 'id': 'web', 'query': 'synthetic'},
        {'type': 'mcpToolCall', 'id': 'pending', 'tool': 'pending', 'status': 'inProgress'},
    ]
    targets = recovery_targets([{'turnId': 't', 'itemId': item['id'],
        'kind': 'command' if item['id'] == 'cmd' else 'files' if item['id'] == 'file' else 'tool'} for item in items])
    turn = {'id': 't', 'status': 'interrupted', 'itemsView': 'full', 'items': items}
    events = recovered_events({'data': [turn]}, targets)
    assert [event['itemId'] for event in events] == ['mcp', 'dynamic', 'cmd', 'file']
    assert [event['status'] for event in events] == ['completed', 'failed', 'failed', 'declined']
    assert all(event['recovered'] is True for event in events)
    assert events[1]['output'] == 'failed result'
    assert events[2]['exitCode'] == 1
    completed = recovered_events({'data': [{**turn, 'status': 'completed'}]}, targets)
    assert [event['itemId'] for event in completed] == ['mcp', 'dynamic', 'cmd', 'file', 'web']
    assert not recovered_events({'data': [{**turn, 'items': [items[0], items[0]]}]}, targets)
    assert not recovered_events({'data': [{**turn, 'itemsView': 'summary'}]}, targets)


@pytest.mark.asyncio
async def test_recovery_pages_without_resuming_and_stops_on_target_or_repeated_cursor(tmp_path, monkeypatch):
    listener = socket.socket(socket.AF_UNIX)
    with tempfile.TemporaryDirectory(prefix='nb-recovery-', dir='/tmp') as directory:
        path = Path(directory) / 'codex.sock'; listener.bind(str(path))
        class Reader(FakeUpstream):
            async def send(self, raw):
                message = json.loads(raw)
                if message.get('method') == 'thread/read':
                    self.sent.append(message)
                    await self.queue.put(json.dumps({'id': message['id'], 'result': {'thread': {'id': 'native'}}}))
                    return
                if message.get('method') != 'thread/turns/list':
                    return await super().send(raw)
                self.sent.append(message)
                old = bool(message['params'].get('cursor'))
                await self.queue.put(json.dumps({'id': message['id'], 'result': {
                    'data': [{'id': 'older' if old else 'latest', 'status': 'completed', 'itemsView': 'full',
                              'items': [{'type': 'webSearch', 'id': 'web', 'query': 'synthetic'}]}],
                    'nextCursor': 'older-cursor'}}))
        reader = Reader(tmp_path)
        monkeypatch.setattr('websockets.asyncio.client.unix_connect', lambda *a, **kw: reader)
        class Bridge:
            socket_path = path
            codex_home = tmp_path
        info = path.stat()
        targets = {('older', 'web', 'tool')}
        events = await recover_latest(Bridge(), 'native', [info.st_dev, info.st_ino], targets)
        assert len(events) == 1 and events[0]['turnId'] == 'older' and events[0]['recovered']
        calls = [call for call in reader.sent if call.get('method') == 'thread/turns/list']
        assert len(calls) == 2 and calls[0]['params']['limit'] == 10
        assert calls[1]['params']['cursor'] == 'older-cursor'
        assert not any(call.get('method') in ('thread/resume', 'turn/start') for call in reader.sent)
        reader.sent.clear()
        assert not await recover_latest(Bridge(), 'native', [info.st_dev, info.st_ino], {('missing', 'web', 'tool')})
        assert len([call for call in reader.sent if call.get('method') == 'thread/turns/list']) == 2
    listener.close()


def test_rollout_output_recovery_requires_thread_turn_call_and_does_not_invent_success(tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.codex_watch_recovery import rollout_outputs
    folder = tmp_path / 'sessions'; folder.mkdir()
    path = folder / 'synthetic.jsonl'
    header = {'type': 'session_meta', 'payload': {'id': 'native'}}
    call = {'type': 'response_item', 'payload': {'type': 'function_call', 'call_id': 'tool',
        'name': 'lookup', 'arguments': '{}', 'internal_chat_message_metadata_passthrough': {'turn_id': 't'}}}
    output = {'type': 'response_item', 'payload': {'type': 'function_call_output', 'call_id': 'tool',
        'output': 'not successful', 'internal_chat_message_metadata_passthrough': {'turn_id': 't'}}}
    def save(rows):
        path.write_text('\n'.join(json.dumps(row) for row in rows) + '\n')
    targets = {('t', 'tool', 'tool')}
    save([header, call, output])
    events = rollout_outputs(str(path), tmp_path, 'native', targets)
    assert events == [{'type': 'output-recovered', 'turnId': 't', 'itemId': 'tool', 'kind': 'tool',
                       'text': 'not successful', 'truncated': False}]
    assert not rollout_outputs(str(path), tmp_path, 'other', targets)
    assert not rollout_outputs(str(path), tmp_path / 'other-home', 'native', targets)
    assert not rollout_outputs(str(path), tmp_path, 'native', {('other-turn', 'tool', 'tool')})
    save([header, output]); assert not rollout_outputs(str(path), tmp_path, 'native', targets)
    save([header, call, output, output]); assert not rollout_outputs(str(path), tmp_path, 'native', targets)
    save([header, call, output, call]); assert not rollout_outputs(str(path), tmp_path, 'native', targets)
    output['payload']['output'] = '<script>not executed</script>' + 'x' * 17000
    save([header, call, output])
    event = rollout_outputs(str(path), tmp_path, 'native', targets)[0]
    assert event['truncated'] and len(event['text']) == 16000


@pytest.fixture
def board(tmp_path, monkeypatch):
    listener = socket.socket(socket.AF_UNIX)
    directory = tempfile.TemporaryDirectory(prefix="nb-watch-", dir="/tmp")
    path = Path(directory.name) / "codex.sock"
    listener.bind(str(path))
    upstream = FakeUpstream(tmp_path)
    class Bridge:
        socket_path = path
        codex_home = tmp_path
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.codex_live = Bridge()
    card = catalog.card("codex", "native", "合成任务", str(tmp_path), 0)
    store = TaskStore(":memory:")
    upstream.store = store
    store.sync([card])
    task = store.list()[0]
    monkeypatch.setattr("websockets.asyncio.client.unix_connect", lambda *args, **kwargs: upstream)
    with TestClient(create_app(catalog=catalog, task_store=store)) as client:
        token = client.get("/api/local-session-connection").json()["token"]
        yield client, token, task, card, upstream
    store.close()
    listener.close()
    directory.cleanup()


def test_watch_stream_authenticates_and_forwards_only_public_matching_events(board):
    client, token, task, card, upstream = board
    assert client.get("/api/local-session-connection").json()["codexWatchEnabled"] is True
    url = f"/api/local-sessions/tasks/{task['id']}/codex-live/stream"
    with client.websocket_connect(url, headers={"origin": "http://testserver"}) as ws:
        ws.send_json({"token": token, "sessionId": card["id"], "confirm": True})
        assert ws.receive_json() == {"type": "ready", "sessionId": card["id"]}
        assert ws.receive_json() == {"type": "item-start", "turnId": "turn", "itemId": "item", "kind": "message"}
        assert ws.receive_json() == {"type": "delta", "turnId": "turn", "itemId": "item", "kind": "message", "text": "hello"}
        assert ws.receive_json() == {"type": "item-complete", "turnId": "turn", "itemId": "item", "kind": "message", "text": "hello world"}
        ws.send_json({"type": "approval", "decision": "accept"})
        assert ws.receive_json()["type"] == "error"
    resume = next(row for row in upstream.sent if row.get("method") == "thread/resume")
    assert resume["params"] == {"threadId": "native", "excludeTurns": True}
    assert not any(row.get("id") == 50 for row in upstream.sent)


@pytest.mark.parametrize('mode', ['slow', 'failure'])
def test_recovery_cannot_block_or_close_the_live_stream(board, monkeypatch, mode):
    client, token, task, card, upstream = board
    started, finished = threading.Event(), threading.Event()
    async def recovery(*_args):
        started.set()
        try:
            if mode == 'failure':
                raise ValueError('unsupported')
            await asyncio.Event().wait()
        finally:
            finished.set()
    monkeypatch.setattr('newma_workflow.workflow_runtime.local_sessions.codex_watch.recover_latest', recovery)
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={'origin': 'http://testserver'}) as ws:
        ws.send_json({'token': token, 'sessionId': card['id'], 'confirm': True,
                      'recover': [{'turnId': 'turn', 'itemId': 'item', 'kind': 'message'}]})
        assert [ws.receive_json()['type'] for _ in range(4)] == ['ready', 'item-start', 'delta', 'item-complete']
        ws.send_json({'type': 'ping'})
        assert ws.receive_json()['type'] == 'pong'
        assert started.wait(3) and finished.wait(6)
        ws.send_json({'type': 'ping'})
        assert ws.receive_json()['type'] == 'pong'
        ws.close()
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_late_recovery_is_not_delivered_after_task_is_archived(board, monkeypatch):
    client, token, task, card, upstream = board
    started, holder = threading.Event(), {}
    async def recovery(*_args):
        holder['release'] = asyncio.Event(); started.set()
        await holder['release'].wait()
        return [{'type': 'item-recovered', 'turnId': 'turn', 'itemId': 'item', 'kind': 'message', 'text': 'must not leak'}]
    monkeypatch.setattr('newma_workflow.workflow_runtime.local_sessions.codex_watch.recover_latest', recovery)
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={'origin': 'http://testserver'}) as ws:
        ws.send_json({'token': token, 'sessionId': card['id'], 'confirm': True,
                      'recover': [{'turnId': 'turn', 'itemId': 'item', 'kind': 'message'}]})
        for _ in range(4): ws.receive_json()
        assert started.wait(3)
        assert upstream.store.apply([{'id': task['id'], 'revision': task['revision']}], 'archive')['changed']
        async def wait_for_recovery():
            worker = next(worker for worker in asyncio.all_tasks()
                          if worker.get_coro().__qualname__.endswith('recover_in_background'))
            holder['release'].set()
            await worker
        finished = asyncio.run_coroutine_threadsafe(wait_for_recovery(), upstream.loop)
        finished.result(timeout=3)
        ws.send_json({'type': 'ping'})
        assert ws.receive_json()['type'] == 'pong'
        ws.close()
        with pytest.raises(WebSocketDisconnect):
            ws.receive_json()


def test_watch_rejects_unloaded_thread_without_resuming(board):
    client, token, task, card, upstream = board
    upstream.loaded = False
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={"origin": "http://testserver"}) as ws:
        ws.send_json({"token": token, "sessionId": card["id"], "confirm": True})
        assert ws.receive_json()["type"] == "error"
    assert not any(row.get("method") == "thread/resume" for row in upstream.sent)


def test_watch_stops_forwarding_when_card_is_archived(board):
    client, token, task, card, upstream = board
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={"origin": "http://testserver"}) as ws:
        ws.send_json({"token": token, "sessionId": card["id"], "confirm": True})
        for _ in range(4): ws.receive_json()
        result = upstream.store.apply([{"id": task["id"], "revision": task["revision"]}], "archive")
        assert result["changed"]
        upstream.loop.call_soon_threadsafe(upstream.queue.put_nowait, json.dumps({"method": "item/agentMessage/delta",
            "params": {"threadId": "native", "turnId": "turn", "itemId": "item", "delta": "must not leak"}}))
        assert ws.receive_json()["type"] == "error"


@pytest.mark.parametrize("auth", ["token", "session", "confirm"])
def test_watch_rejects_unconfirmed_or_wrong_identity(board, auth):
    client, token, task, card, upstream = board
    payload = {"token": token, "sessionId": card["id"], "confirm": True}
    payload[{"token": "token", "session": "sessionId", "confirm": "confirm"}[auth]] = False if auth == "confirm" else "other"
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={"origin": "http://testserver"}) as ws:
        ws.send_json(payload)
        if auth == "session":
            assert ws.receive_json()["type"] == "error"
        else:
            with pytest.raises(WebSocketDisconnect):
                ws.receive_json()
    assert not upstream.sent


def test_watch_projection_ignores_reasoning_and_nonmatching_threads():
    assert visible_event({"method": "item/reasoning/textDelta", "params": {"threadId": "native", "turnId": "turn", "itemId": "item", "delta": "private"}}, "native") is None
    assert visible_event({"method": "item/agentMessage/delta", "params": {"threadId": "other", "turnId": "turn", "itemId": "item", "delta": "wrong"}}, "native") is None
    assert visible_event({"id": 1, "method": "item/commandExecution/requestApproval", "params": {"threadId": "native"}}, "native") is None


def test_watch_projects_bounded_command_events_without_forwarding_extra_fields():
    item = {"id": "cmd", "type": "commandExecution", "command": "printf ok", "cwd": "/tmp/demo",
            "status": "completed", "aggregatedOutput": "x" * 16001, "exitCode": 1, "durationMs": 25,
            "ignoredPrivateField": "must-not-forward"}
    params = {"threadId": "native", "turnId": "turn", "item": item}
    result = visible_event({"method": "item/completed", "params": params}, "native")
    assert result == {"type": "command-complete", "turnId": "turn", "itemId": "cmd", "command": "printf ok",
                      "cwd": "/tmp/demo", "metadataTruncated": False, "status": "completed", "output": "x" * 16000,
                      "outputTruncated": True, "exitCode": 1, "durationMs": 25}
    item.update(status="inProgress", aggregatedOutput=None, exitCode=None, durationMs=None)
    assert visible_event({"method": "item/started", "params": params}, "native")["type"] == "command-start"
    delta = {"method": "item/commandExecution/outputDelta", "params": {
        "threadId": "native", "turnId": "turn", "itemId": "cmd", "delta": "y" * 16001}}
    assert visible_event(delta, "native") == {"type": "command-output", "turnId": "turn", "itemId": "cmd", "text": "y" * 16000, "truncated": True}
    assert visible_event(delta, "other") is None


def test_watch_projects_file_snapshots_and_marks_limited_or_unrecognized_changes():
    files = [{'path': '/tmp/new.txt', 'kind': {'type': 'add'}, 'diff': 'new\n'},
             {'path': '/tmp/old.txt', 'kind': {'type': 'update', 'move_path': '/tmp/moved.txt'}, 'diff': 'x' * 16001},
             {'path': '/tmp/unknown', 'kind': {'type': 'unknown'}, 'diff': 'ignored'}]
    item = {'type': 'fileChange', 'id': 'files', 'status': 'inProgress', 'changes': files}
    params = {'threadId': 'native', 'turnId': 'turn', 'item': item}
    start = visible_event({'method': 'item/started', 'params': params}, 'native')
    assert start['type'] == 'files-start' and start['status'] == 'inProgress' and start['filesTruncated'] is True
    assert start['files'][0] == {'path': '/tmp/new.txt', 'kind': 'add', 'movePath': None, 'diff': 'new\n', 'truncated': False}
    assert start['files'][1]['movePath'] == '/tmp/moved.txt' and start['files'][1]['truncated'] is True
    assert len(start['files'][1]['diff']) == 16000
    update = visible_event({'method': 'item/fileChange/patchUpdated', 'params': {
        'threadId': 'native', 'turnId': 'turn', 'itemId': 'files', 'changes': files[:1]}}, 'native')
    assert update['type'] == 'files-update' and update['status'] is None and not update['filesTruncated']
    assert visible_event({'method': 'item/fileChange/patchUpdated', 'params': {
        'threadId': 'other', 'turnId': 'turn', 'itemId': 'files', 'changes': files}}, 'native') is None
    item['status'] = 'completed'
    assert visible_event({'method': 'item/completed', 'params': params}, 'native')['type'] == 'files-complete'

