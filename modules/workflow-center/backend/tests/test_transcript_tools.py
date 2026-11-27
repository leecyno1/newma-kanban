import json
import sqlite3
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.adoptions import NativeAdoptions
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


def file_catalog(tmp_path, tool, rows):
    path = tmp_path / (tool + '.jsonl')
    path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card(tool, 'test', 'Synthetic tools', str(tmp_path), 0, path=path)
    return catalog, path, tool + ':test'


def codex_rows(output='tool output'):
    return [
        {'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'request'}},
        {'type': 'response_item', 'payload': {'type': 'function_call', 'name': 'exec_command',
            'call_id': 'call_1', 'arguments': json.dumps({'cmd': 'printf synthetic'})}},
        {'type': 'response_item', 'payload': {'type': 'reasoning', 'text': 'PRIVATE REASONING'}},
        {'type': 'response_item', 'payload': {'type': 'function_call_output', 'call_id': 'call_1', 'output': output}},
        {'type': 'event_msg', 'payload': {'type': 'agent_message', 'message': 'answer'}},
    ]


def claude_rows(output='tool output'):
    return [
        {'type': 'user', 'message': {'role': 'user', 'content': 'request'}},
        {'type': 'assistant', 'message': {'role': 'assistant', 'content': [
            {'type': 'text', 'text': 'checking'},
            {'type': 'thinking', 'thinking': 'PRIVATE REASONING'},
            {'type': 'tool_use', 'id': 'call_1', 'name': 'Bash', 'input': {'command': 'printf synthetic'}},
        ]}},
        {'type': 'user', 'message': {'role': 'user', 'content': [
            {'type': 'tool_result', 'tool_use_id': 'call_1', 'content': output},
        ]}},
        {'type': 'assistant', 'message': {'role': 'assistant', 'content': 'answer'}},
    ]


def openclaw_rows(output='tool output'):
    return [
        {'type': 'message', 'message': {'role': 'user', 'content': 'request'}},
        {'type': 'message', 'message': {'role': 'assistant', 'content': [
            {'type': 'text', 'text': 'checking'},
            {'type': 'thinking', 'thinking': 'PRIVATE REASONING'},
            {'type': 'toolCall', 'id': 'call_1', 'name': 'exec', 'arguments': {'command': 'printf synthetic'}},
        ]}},
        {'type': 'message', 'message': {'role': 'toolResult', 'toolCallId': 'call_1', 'content': output, 'isError': False}},
        {'type': 'message', 'message': {'role': 'assistant', 'content': 'answer'}},
    ]


@pytest.mark.parametrize('tool,rows', [('codex', codex_rows), ('claude', claude_rows), ('qoder', claude_rows), ('openclaw', openclaw_rows)])
def test_history_steps_are_light_and_detail_is_selected_only(tmp_path, tool, rows):
    catalog, _, key = file_catalog(tmp_path, tool, rows())
    page = catalog.messages(key)
    assert page['toolHistory'] is True
    steps = [message for message in page['messages'] if message.get('tools')]
    assert len(steps) == 1
    message, = steps
    step, = message['tools']
    assert step['name'] == 'bash'
    assert step['status'] == 'completed'
    assert step['historyDetail'] is True
    assert 'tool output' not in json.dumps(page)
    assert 'printf synthetic' not in json.dumps(page)
    assert 'PRIVATE REASONING' not in json.dumps(page)
    assert [m['text'] for m in page['messages'] if m['role'] == 'user'] == ['request']
    detail = catalog.tool_detail(key, message['id'], step['id'])
    assert detail['command'] == 'printf synthetic'
    assert detail['output'] == 'tool output'
    assert detail['status'] == 'completed'
    catalog.card(tool, 'other', 'Other', str(tmp_path), 0, path=catalog.records[key]['path'])
    with pytest.raises(ValueError):
        catalog.tool_detail(tool + ':other', message['id'], step['id'])


def test_details_across_message_pages_and_output_pages(tmp_path):
    output = 'HEAD\n' + ('public output\n' * 4000) + 'TAIL'
    catalog, _, key = file_catalog(tmp_path, 'codex', codex_rows(output))
    newest = catalog.messages(key, limit=1)
    older = catalog.messages(key, before=newest['nextCursor'], limit=1)
    message, = older['messages']
    step, = message['tools']
    # The result is after this message page, but remains in the selected history.
    tail = catalog.tool_detail(key, message['id'], step['id'])
    assert tail['output'].endswith('TAIL')
    assert tail['outputWindow'] == 'tail' and tail['outputTruncated']
    head = catalog.tool_detail(key, message['id'], step['id'], output_window='head')
    assert head['output'].startswith('HEAD')
    chunks, cursor = [tail['output']], tail['previousCursor']
    while cursor:
        page = catalog.tool_detail(key, message['id'], step['id'], output_cursor=cursor)
        assert page['outputWindow'] == 'page'
        chunks.insert(0, page['output'])
        cursor = page['previousCursor']
    assert ''.join(chunks) == output


@pytest.mark.parametrize('tool,make_rows', [('claude', claude_rows), ('qoder', claude_rows), ('openclaw', openclaw_rows)])
def test_frozen_history_never_reads_later_tool_results(tmp_path, tool, make_rows):
    rows = make_rows()
    catalog, path, key = file_catalog(tmp_path, tool, rows[:2])
    boundary = catalog.history_boundary(key)
    with path.open('a') as stream:
        stream.write(''.join(json.dumps(row) + '\n' for row in rows[2:]))
    fixed = catalog.messages(key, before=boundary, tool_boundary=boundary)
    message = next(m for m in fixed['messages'] if m.get('tools'))
    step, = message['tools']
    detail = catalog.tool_detail(key, message['id'], step['id'], boundary=boundary)
    assert step['status'] == detail['status'] == 'unknown'
    assert 'output' not in detail
    assert detail['note']
    with pytest.raises(ValueError):
        catalog.tool_detail(key, message['id'], step['id'])
    current = catalog.messages(key)
    current_message = next(m for m in current['messages'] if m.get('tools'))
    assert catalog.tool_detail(key, current_message['id'], current_message['tools'][0]['id'])['output'] == 'tool output'


@pytest.mark.parametrize('tool,make_rows', [('qoder', claude_rows), ('openclaw', openclaw_rows)])
def test_remaining_file_sources_hide_private_and_unrelated_tools(tmp_path, tool, make_rows):
    rows = make_rows()
    hidden = [{**rows[1], **flags} for flags in [
        {'isMeta': True}, {'isSidechain': True}, {'parent_tool_use_id': 'child'},
        {'type': 'internal-api-blob'}, {'sessionId': 'other'},
    ]]
    catalog, path, key = file_catalog(tmp_path, tool, [rows[0], *hidden, rows[-1]])
    page = catalog.messages(key)
    assert not any(message.get('tools') for message in page['messages'])
    assert 'checking' not in json.dumps(page)
    # Only matched public results are readable; an unrelated result cannot leak.
    if tool == 'qoder':
        result = {**rows[2], 'message': {'role': 'user', 'content': [
            {'type': 'tool_result', 'tool_use_id': 'call_1', 'content': [{'type': 'text', 'text': 'public failure'}, {'type': 'thinking', 'text': 'PRIVATE'}], 'is_error': True}]}}
    else:
        result = {**rows[2], 'message': {**rows[2]['message'], 'content': [
            {'type': 'text', 'text': 'public failure'}, {'type': 'thinking', 'text': 'PRIVATE'}], 'isError': True}}
    path.write_text(''.join(json.dumps(row) + '\n' for row in [rows[0], rows[1], {**result, 'sessionId': 'other'}, result, rows[-1]]))
    message = next(m for m in catalog.messages(key)['messages'] if m.get('tools'))
    detail = catalog.tool_detail(key, message['id'], message['tools'][0]['id'])
    assert detail['status'] == 'error' and detail['output'] == 'public failure'
    assert 'PRIVATE' not in json.dumps(detail)


def hermes_catalog(tmp_path, *, completed=True):
    path = tmp_path / 'hermes.db'
    arguments = json.dumps([{'id': 'call_1', 'type': 'function', 'function': {
        'name': 'terminal', 'arguments': json.dumps({'command': 'printf synthetic'})}}])
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,timestamp,active,tool_calls,tool_call_id,reasoning)')
        db.execute('INSERT INTO messages VALUES (1,?,?,?,?,?,?,?,?)', ('test', 'user', 'request', 1, 1, None, None, None))
        db.execute('INSERT INTO messages VALUES (2,?,?,?,?,?,?,?,?)', ('test', 'assistant', None, 2, 1, arguments, None, 'PRIVATE REASONING'))
        if completed:
            db.execute('INSERT INTO messages VALUES (3,?,?,?,?,?,?,?,?)', ('test', 'tool', 'hermes output', 3, 1, None, 'call_1', None))
            db.execute('INSERT INTO messages VALUES (4,?,?,?,?,?,?,?,?)', ('test', 'assistant', 'answer', 4, 1, None, None, None))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card('hermes', 'test', 'Synthetic Hermes', str(tmp_path), 0, db=path)
    return catalog, path, 'hermes:test', arguments


def test_hermes_tool_only_messages_and_details_are_read_only(tmp_path):
    catalog, path, key, _ = hermes_catalog(tmp_path)
    before = path.read_bytes()
    page = catalog.messages(key)
    message = next(m for m in page['messages'] if m.get('tools'))
    step, = message['tools']
    assert step['name'] == 'bash' and step['status'] == 'completed'
    assert message['text'] == '' and message['role'] == 'assistant'
    assert not any(value in json.dumps(page) for value in ['printf synthetic', 'hermes output', 'PRIVATE REASONING'])
    detail = catalog.tool_detail(key, message['id'], step['id'])
    assert detail['command'] == 'printf synthetic' and detail['output'] == 'hermes output'
    assert path.read_bytes() == before
    older = catalog.messages(key, before=catalog.messages(key, limit=1)['nextCursor'], limit=1)
    assert older['messages'][0]['id'] == message['id']
    assert catalog.tool_detail(key, message['id'], step['id']) == detail


def test_hermes_history_result_respects_boundary_active_and_session(tmp_path):
    catalog, path, key, _ = hermes_catalog(tmp_path, completed=False)
    boundary = catalog.history_boundary(key)
    with sqlite3.connect(path) as db:
        db.executemany('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?)', [
            (3, 'other', 'tool', 'OTHER SESSION', 3, 1, None, 'call_1', None),
            (4, 'test', 'tool', 'INACTIVE RESULT', 4, 0, None, 'call_1', None),
            (5, 'test', 'tool', 'LATER OUTPUT', 5, 1, None, 'call_1', None),
        ])
    fixed = catalog.messages(key, before=boundary, tool_boundary=boundary)
    message = next(m for m in fixed['messages'] if m.get('tools'))
    step, = message['tools']
    detail = catalog.tool_detail(key, message['id'], step['id'], boundary=boundary)
    assert step['status'] == 'unknown' and 'output' not in detail and detail['note']
    current = next(m for m in catalog.messages(key)['messages'] if m.get('tools'))
    assert catalog.tool_detail(key, current['id'], current['tools'][0]['id'])['output'] == 'LATER OUTPUT'
    # A boundary captured after a tool-only result includes that result too.
    after = catalog.history_boundary(key)
    frozen = next(m for m in catalog.messages(key, before=after, tool_boundary=after)['messages'] if m.get('tools'))
    assert catalog.tool_detail(key, frozen['id'], frozen['tools'][0]['id'], boundary=after)['output'] == 'LATER OUTPUT'


def test_hermes_reused_call_ids_do_not_attach_future_results_to_old_calls(tmp_path):
    catalog, path, key, arguments = hermes_catalog(tmp_path, completed=False)
    with sqlite3.connect(path) as db:
        db.execute('INSERT INTO messages VALUES (3,?,?,?,?,?,?,?,?)', ('test', 'assistant', None, 3, 1, arguments, None, None))
        db.execute('INSERT INTO messages VALUES (4,?,?,?,?,?,?,?,?)', ('test', 'tool', 'new call output', 4, 1, None, 'call_1', None))
    messages = [m for m in catalog.messages(key)['messages'] if m.get('tools')]
    first, second = messages
    old = catalog.tool_detail(key, first['id'], first['tools'][0]['id'])
    new = catalog.tool_detail(key, second['id'], second['tools'][0]['id'])
    assert first['tools'][0]['status'] == 'unknown' and 'output' not in old and old['note']
    assert second['tools'][0]['status'] == 'completed' and new['output'] == 'new call output'
    with sqlite3.connect(path) as db:
        db.execute('UPDATE messages SET active=0 WHERE id=3')
    with pytest.raises(ValueError):
        catalog.tool_detail(key, second['id'], second['tools'][0]['id'])


def test_hermes_multiple_tools_keep_identity_and_ignore_malformed_calls(tmp_path):
    catalog, path, key, _ = hermes_catalog(tmp_path, completed=False)
    calls = [{'id': f'call_{i}', 'type': 'function', 'function': {
        'name': 'read_file', 'arguments': json.dumps({'path': f'sample-{i}.txt'})}} for i in range(35)]
    with sqlite3.connect(path) as db:
        db.execute('UPDATE messages SET tool_calls=? WHERE id=2', (json.dumps(calls),))
        db.execute('INSERT INTO messages VALUES (3,?,?,?,?,?,?,?,?)', ('test', 'tool', 'file contents', 3, 1, None, 'call_34', None))
        db.execute('INSERT INTO messages VALUES (4,?,?,?,?,?,?,?,?)', ('test', 'assistant', 'answer', 4, 1, '[invalid JSON', None, None))
    page = catalog.messages(key)
    message = next(m for m in page['messages'] if m.get('tools'))
    assert message['toolsTruncated'] is True and len(message['tools']) == 30
    assert all(step['name'] == 'read' for step in message['tools'])
    final = message['tools'][-1]
    detail = catalog.tool_detail(key, message['id'], final['id'])
    assert json.loads(detail['input']) == {'path': 'sample-34.txt'} and detail['output'] == 'file contents'
    refreshed = next(m for m in catalog.messages(key)['messages'] if m.get('tools'))
    assert refreshed['tools'] == message['tools']


def test_hidden_and_nonpublic_tools_are_not_projected(tmp_path):
    rows = claude_rows()
    hidden = [
        {**rows[1], 'isMeta': True}, {**rows[1], 'isSidechain': True},
        {**rows[1], 'type': 'api-request-blob'}, {**rows[1], 'sessionId': 'other'},
    ]
    catalog, path, key = file_catalog(tmp_path, 'claude', [rows[0], *hidden, rows[-1]])
    assert not any(m.get('tools') for m in catalog.messages(key)['messages'])
    path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    page = catalog.messages(key)
    message = next(m for m in page['messages'] if m.get('tools'))
    step, = message['tools']
    path.write_text(path.read_text().replace('printf synthetic', 'printf changed'))
    with pytest.raises(ValueError):
        catalog.tool_detail(key, message['id'], step['id'])


def test_parallel_tools_errors_and_bounded_group_keep_stable_references(tmp_path):
    calls = [{'type': 'tool_use', 'id': f'call_{i}', 'name': 'Read' if i else 'mcp_custom', 'input': {'file_path': f'{i}.txt'}} for i in range(35)]
    rows = [
        {'type': 'assistant', 'message': {'role': 'assistant', 'content': calls}},
        {'type': 'user', 'message': {'role': 'user', 'content': [
            {'type': 'tool_result', 'tool_use_id': 'call_34', 'content': [{'type': 'text', 'text': 'public failure'}, {'type': 'thinking', 'text': 'private'}], 'is_error': True},
        ]}},
    ]
    catalog, _, key = file_catalog(tmp_path, 'claude', rows)
    first = catalog.messages(key)['messages'][0]
    second = catalog.messages(key)['messages'][0]
    assert first['tools'] == second['tools']
    assert first['toolsTruncated'] and len(first['tools']) == 30
    detail = catalog.tool_detail(key, first['id'], first['tools'][-1]['id'])
    assert detail['name'] == 'read' and detail['status'] == 'error'
    assert detail['error'] == 'public failure' and 'private' not in json.dumps(detail)
    assert '34.txt' in detail['input']


def test_adopted_history_tool_route_keeps_the_confirmed_boundary(tmp_path):
    rows = claude_rows()
    catalog, path, key = file_catalog(tmp_path, 'claude', rows[:2])
    row = catalog.records[key]['card']
    row.update(ownerDetected=False, active=False, status='idle')
    catalog.refresh = lambda: {'sessions': [row], 'processError': False, 'providers': []}
    store = TaskStore(tmp_path / 'tasks.db')
    store.sync([row])
    task = store.list()[0]
    targets = {'project': {'workspace': str(tmp_path), 'label': 'Synthetic', 'moduleId': 'test'}}
    adoptions = NativeAdoptions(store, catalog, Replies(runner=lambda *_: pytest.fail('must not send')), targets, tools={'claude'})
    adoptions.confirm(task['id'], task['revision'])
    with path.open('a') as stream:
        stream.write(''.join(json.dumps(item) + '\n' for item in rows[2:]))
    app = create_app(catalog=catalog, replies=adoptions.replies, task_store=store, native_adoptions=adoptions, run_gateway=SimpleNamespace(),
        run_targets=targets, attachment_root=tmp_path / 'attachments')
    with TestClient(app) as client:
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        url = '/api/local-sessions/tasks/' + task['id'] + '/source-history'
        page = client.get(url).json()
        message = next(m for m in page['messages'] if m.get('tools'))
        params = {'messageId': message['id'], 'partId': message['tools'][0]['id']}
        detail = client.get(url + '/tool-detail', params=params)
        assert detail.status_code == 200 and 'output' not in detail.json()
        assert client.get('/api/local-sessions/' + key + '/tool-detail', params=params).status_code == 409
        assert not store.runs()
    store.close()


@pytest.mark.parametrize('source', ['codex', 'opencode'])
def test_database_history_contains_tool_only_steps(tmp_path, source):
    path = tmp_path / 'history.db'
    with sqlite3.connect(path) as db:
        if source == 'codex':
            db.execute('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
            items = [
                {'type': 'userMessage', 'content': [{'type': 'text', 'text': 'request'}]},
                {'type': 'commandExecution', 'command': 'printf synthetic', 'status': 'completed', 'aggregatedOutput': 'db output'},
                {'type': 'agentMessage', 'text': 'answer'},
            ]
            for ordinal, item in enumerate(items):
                db.execute('INSERT INTO thread_items VALUES (?,?,?,?,?)', ('test', item['type'], json.dumps(item), 1, ordinal))
        else:
            db.executescript('CREATE TABLE message(id,data); CREATE TABLE part(id,message_id,session_id,time_created,data);')
            db.execute('INSERT INTO message VALUES (?,?)', ('m', json.dumps({'role': 'assistant'})))
            part = {'type': 'tool', 'tool': 'bash', 'state': {'status': 'completed', 'input': {'command': 'printf synthetic'}, 'output': 'db output'}}
            db.execute('INSERT INTO part VALUES (?,?,?,?,?)', ('part_1', 'm', 'test', 1, json.dumps(part)))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card(source, 'test', 'Synthetic', str(tmp_path), 0, db=path)
    if source == 'codex':
        catalog.records['codex:test']['history'] = path
    page = catalog.messages(source + ':test', limit=100)
    message = next(m for m in page['messages'] if m.get('tools'))
    step, = message['tools']
    assert message['role'] == 'assistant' and message['text'] == ''
    detail = catalog.tool_detail(source + ':test', message['id'], step['id'])
    assert detail['command'] == 'printf synthetic' and detail['output'] == 'db output'
    assert 'db output' not in json.dumps(page)


def test_tool_detail_http_is_read_only_and_requires_current_reference(tmp_path):
    catalog, _, key = file_catalog(tmp_path, 'claude', claude_rows())
    with TestClient(create_app(catalog=catalog)) as client:
        url = '/api/local-sessions/' + key + '/tool-detail'
        assert client.get(url, params={'messageId': 'line:0', 'partId': 'invalid'}).status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        page = client.get('/api/local-sessions/' + key + '/messages').json()
        message = next(m for m in page['messages'] if m.get('tools'))
        params = {'messageId': message['id'], 'partId': message['tools'][0]['id'], 'window': 'head'}
        result = client.get(url, params=params)
        assert result.status_code == 200 and result.json()['output'] == 'tool output'
        assert client.get(url, params={**params, 'partId': 'unknown'}).status_code == 409
        assert client.get(url, params={**params, 'window': 'invalid'}).status_code == 422
