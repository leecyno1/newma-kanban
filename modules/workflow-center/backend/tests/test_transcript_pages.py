import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.transcripts import HistoryChanged
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def rows_file(tmp_path, tool, rows):
    path = tmp_path / (tool + '.jsonl')
    path.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card(tool, 'test', 'Synthetic', str(tmp_path), 0, path=path)
    return catalog, path


def collect(catalog, key, limit=7):
    messages, cursor, pages = [], None, []
    while True:
        page = catalog.messages(key, before=cursor, limit=limit)
        messages = page['messages'] + messages
        pages.append(page)
        cursor = page['nextCursor']
        if not cursor:
            break
        assert len(pages) < 100
    assert len({m['id'] for m in messages}) == len(messages)
    return messages, pages


def test_codex_history_exposes_only_verified_adjacent_native_identity(tmp_path):
    def event(text, stamp):
        return {'type': 'event_msg', 'timestamp': stamp, 'payload': {'type': 'agent_message', 'message': text}}

    def response(text, stamp, turn, item):
        return {'type': 'response_item', 'timestamp': stamp, 'payload': {'type': 'message', 'role': 'assistant',
            'id': item, 'content': [{'type': 'output_text', 'text': text}],
            'internal_chat_message_metadata_passthrough': {'turn_id': turn}}}

    rows = [event('相同', '2026-11-08T01:00:01Z'), response('相同', '2026-11-08T01:00:01.002Z', 'turn-1', 'item-1'),
            event('相同', '2026-11-08T01:00:02Z'), response('相同', '2026-11-08T01:00:02Z', 'turn-2', 'item-2'),
            event('不同', '2026-11-08T01:00:03Z'), response('不是同一内容', '2026-11-08T01:00:03Z', 'turn-3', 'item-3'),
            event('时间不符', '2026-11-08T01:00:04Z'), response('时间不符', '2026-11-08T01:00:10Z', 'turn-4', 'item-4'),
            event('时间倒流', '2026-11-08T01:00:20Z'), response('时间倒流', '2026-11-08T01:00:19Z', 'turn-6', 'item-6'),
            event('无时区', '2026-11-08T01:00:30'), response('无时区', '2026-11-08T01:00:30', 'turn-7', 'item-7'),
            event('无时间', None), response('无时间', None, 'turn-5', 'item-5')]
    catalog, _ = rows_file(tmp_path, 'codex', rows)
    messages, _ = collect(catalog, 'codex:test', limit=1)
    assert [m.get('codexItem') for m in messages] == [
        {'turnId': 'turn-1', 'itemId': 'item-1'}, {'turnId': 'turn-2', 'itemId': 'item-2'}, None, None, None, None, None]


def test_codex_history_identity_arrives_after_the_visible_record(tmp_path):
    stamp = '2026-11-08T01:00:00Z'
    catalog, path = rows_file(tmp_path, 'codex', [
        {'type': 'event_msg', 'timestamp': stamp, 'payload': {'type': 'agent_message', 'message': '回复'}}])
    first = catalog.messages('codex:test')['messages'][0]
    assert 'codexItem' not in first
    with path.open('a') as stream:
        stream.write(json.dumps({'type': 'response_item', 'timestamp': stamp, 'payload': {
            'type': 'message', 'role': 'assistant', 'id': 'item',
            'content': [{'type': 'output_text', 'text': '回复'}],
            'internal_chat_message_metadata_passthrough': {'turn_id': 'turn'}}}) + '\n')
    latest = catalog.messages('codex:test')['messages'][0]
    assert latest['id'] == first['id']
    assert latest['codexItem'] == {'turnId': 'turn', 'itemId': 'item'}


def test_codex_history_does_not_pair_across_an_invalid_line(tmp_path):
    stamp = '2026-11-08T01:00:00Z'
    catalog, path = rows_file(tmp_path, 'codex', [
        {'type': 'event_msg', 'timestamp': stamp, 'payload': {'type': 'agent_message', 'message': '回复'}}])
    with path.open('a') as stream:
        stream.write('not json\n')
        stream.write(json.dumps({'type': 'response_item', 'timestamp': stamp, 'payload': {
            'type': 'message', 'role': 'assistant', 'id': 'item',
            'content': [{'type': 'output_text', 'text': '回复'}],
            'internal_chat_message_metadata_passthrough': {'turn_id': 'turn'}}}) + '\n')
    assert 'codexItem' not in catalog.messages('codex:test')['messages'][0]


def test_codex_database_history_exposes_turn_and_item_identity(tmp_path):
    path = tmp_path / 'history.db'
    with sqlite3.connect(path) as db:
        db.execute('CREATE TABLE thread_items(thread_id,turn_id,item_id,item_type,item_json,created_at_ms,rollout_ordinal)')
        for index in range(2):
            db.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)', ('test', f'turn-{index}', f'item-{index}',
                'agentMessage', json.dumps({'type': 'agentMessage', 'text': '相同'}), 1, index))
        db.execute('INSERT INTO thread_items VALUES (?,?,?,?,?,?,?)', ('test', 'turn-2', 'item-2',
            'agentMessage', json.dumps({'id': 'different', 'type': 'agentMessage', 'text': '相同'}), 1, 2))
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card('codex', 'test', 'Synthetic', str(tmp_path), 0)
    catalog.records['codex:test']['history'] = path
    messages, _ = collect(catalog, 'codex:test', limit=1)
    assert [m.get('codexItem') for m in messages] == [
        {'turnId': 'turn-0', 'itemId': 'item-0'}, {'turnId': 'turn-1', 'itemId': 'item-1'}, None]


@pytest.mark.parametrize('tool', ['claude', 'qoder', 'openclaw', 'codex'])
def test_jsonl_full_visible_text_stable_ids_and_paging(tool, tmp_path):
    expected = ['相同时间 👋 ' + str(i) for i in range(75)]
    expected[20] = '完整正文' * 6000
    if tool == 'codex':
        rows = [{'type': 'event_msg', 'timestamp': 'same', 'payload': {'type': 'user_message', 'message': text}} for text in expected]
        rows.insert(10, {'type': 'response_item', 'payload': {'type': 'message', 'role': 'user', 'content': 'injected environment'}})
    else:
        rows = [{**({'type': 'message'} if tool == 'openclaw' else {}), 'timestamp': 'same', 'message': {'role': 'user', 'content': [{'type': 'text', 'text': text}, {'type': 'thinking', 'text': 'private'}]}} for text in expected]
        rows.insert(10, {'isMeta': True, 'message': {'role': 'user', 'content': 'metadata'}})
    catalog, path = rows_file(tmp_path, tool, rows)
    key = tool + ':test'
    latest = catalog.messages(key, limit=7)
    with path.open('a') as stream:
        stream.write(json.dumps(rows[-1]) + '\n')
    older = catalog.messages(key, before=latest['nextCursor'], limit=7)
    assert not set(m['id'] for m in older['messages']) & set(m['id'] for m in latest['messages'])
    messages, pages = collect(catalog, key)
    assert [m['text'] for m in messages] == expected + [expected[-1]]
    assert all(len(page['messages']) <= 7 for page in pages)
    assert len({page['sourceId'] for page in pages}) == 1


def test_claude_public_history_excludes_internal_requests_and_keeps_frozen_cursor(tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.transcripts import decode
    user = {"role": "user", "content": "public request"}
    answer = {"role": "assistant", "content": "public answer"}
    rows = [
        {"type": "user", "message": user},
        {"type": "api-request-blob", "message": {"role": "user", "content": "internal context"}},
        {"type": "assistant", "message": answer},
        {"type": "attachment", "message": user},
        {"type": "assistant", "message": user},
        {"type": "user", "isMeta": True, "message": user},
        {"type": "assistant", "isSidechain": True, "message": answer},
        {"message": {"role": "user", "content": "legacy request"}},
    ]
    catalog, path = rows_file(tmp_path, 'claude', rows)
    boundary = catalog.history_boundary('claude:test')
    # Projection revisions must not invalidate previously persisted boundaries.
    assert 'public-v2' not in decode(boundary, 'claude:test')['source']
    fixed = catalog.messages('claude:test', before=boundary)
    assert [message['text'] for message in fixed['messages']] == ['public request', 'public answer', 'legacy request']
    assert fixed['sourceId'].endswith(':public-v2')
    messages, pages = collect(catalog, 'claude:test', limit=1)
    assert [message['text'] for message in messages] == ['public request', 'public answer', 'legacy request']
    assert all(page['sourceId'].endswith(':public-v2') for page in pages)


def test_jsonl_budget_empty_page_and_partial_line(tmp_path, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions import transcripts
    rows = [{'message': {'role': 'user', 'content': 'older 👋'}}] + [{'message': {'role': 'tool', 'content': 'hidden' * 30}} for _ in range(30)]
    rows.append({'message': {'role': 'assistant', 'content': 'latest'}})
    catalog, path = rows_file(tmp_path, 'claude', rows)
    monkeypatch.setattr(transcripts, 'READ_BYTES', 800)
    messages, pages = collect(catalog, 'claude:test')
    assert [m['text'] for m in messages] == ['older 👋', 'latest']
    assert any(not page['messages'] and page['nextCursor'] for page in pages)
    with path.open('a') as stream:
        stream.write('{"message":{"role":"assistant","content":"pending')
    assert catalog.messages('claude:test')['messages'][-1]['text'] == 'latest'
    with path.open('a') as stream:
        stream.write('"}}\n')
    assert catalog.messages('claude:test')['messages'][-1]['text'] == 'pending'


@pytest.mark.parametrize('tool', ['claude', 'qoder', 'codex', 'openclaw'])
def test_large_jsonl_record_keeps_history_paging(tool, tmp_path, monkeypatch):
    from newma_workflow.workflow_runtime.local_sessions import transcripts
    monkeypatch.setattr(transcripts, 'READ_BYTES', 128)
    monkeypatch.setattr(transcripts, 'MAX_RECORD_BYTES', 4096)
    expected = ['旧提问', '长回复' * 150, '新提问']
    if tool == 'codex':
        rows = [{'type': 'event_msg', 'payload': {'type': 'agent_message', 'message': text}} for text in expected]
    else:
        rows = [{'type': 'message' if tool == 'openclaw' else 'assistant', 'message': {'role': 'assistant', 'content': text}} for text in expected]
    catalog, _ = rows_file(tmp_path, tool, rows)
    messages, _ = collect(catalog, tool + ':test', limit=1)
    assert [message['text'] for message in messages] == expected


def test_jsonl_stale_cursor_and_other_session_rejected(tmp_path):
    catalog, path = rows_file(tmp_path, 'qoder', [{'message': {'role': 'user', 'content': str(i)}} for i in range(10)])
    cursor = catalog.messages('qoder:test', limit=3)['nextCursor']
    catalog.card('qoder', 'other', 'Other', str(tmp_path), 0, path=path)
    with pytest.raises(ValueError):
        catalog.messages('qoder:other', before=cursor)
    path.write_text('{"message":{"role":"user","content":"changed"}}\n')
    with pytest.raises(HistoryChanged):
        catalog.messages('qoder:test', before=cursor)
    assert catalog.messages('qoder:test')['messages'][0]['text'] == 'changed'


@pytest.mark.parametrize('tool', ['codex', 'hermes', 'opencode'])
def test_sqlite_seek_ties_and_append(tool, tmp_path):
    path = tmp_path / (tool + '.db')
    with sqlite3.connect(path) as db:
        if tool == 'codex':
            db.execute('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
            insert = "INSERT INTO thread_items VALUES ('test','agentMessage',?,1,1)"
            values = [(json.dumps({'type': 'agentMessage', 'text': str(i)}),) for i in range(75)]
        elif tool == 'hermes':
            db.execute('CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id,role,content,timestamp,active)')
            insert = "INSERT INTO messages(session_id,role,content,timestamp,active) VALUES ('test','assistant',?,1,1)"
            values = [(str(i),) for i in range(75)]
        else:
            db.executescript('CREATE TABLE message(id,data); CREATE TABLE part(id,message_id,session_id,time_created,data);')
            db.execute('INSERT INTO message VALUES (?,?)', ('m', json.dumps({'role': 'assistant'})))
            insert = "INSERT INTO part VALUES (NULL,'m','test',1,?)"
            values = [(json.dumps({'type': 'text', 'text': str(i)}),) for i in range(75)]
        db.executemany(insert, values)
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.card(tool, 'test', 'Synthetic', str(tmp_path), 0, db=path)
    if tool == 'codex':
        catalog.records['codex:test']['history'] = path
    key = tool + ':test'
    latest = catalog.messages(key, limit=10)
    boundary = catalog.history_boundary(key)
    with sqlite3.connect(path) as db:
        db.execute(insert, values[-1])
    fixed = catalog.messages(key, before=boundary, limit=100)
    assert [m['text'] for m in fixed['messages']] == [str(i) for i in range(75)]
    older = catalog.messages(key, before=latest['nextCursor'], limit=10)
    assert [m['text'] for m in older['messages']] == [str(i) for i in range(55, 65)]
    messages, _ = collect(catalog, key)
    assert [m['text'] for m in messages] == [str(i) for i in range(75)] + ['74']


def test_codex_source_does_not_fallback_on_filtered_empty_page(tmp_path):
    catalog, path = rows_file(tmp_path, 'codex', [{'type': 'event_msg', 'payload': {'type': 'user_message', 'message': 'not SQLite'}}])
    database = tmp_path / 'history.db'
    with sqlite3.connect(database) as db:
        db.execute('CREATE TABLE thread_items(thread_id,item_type,item_json,created_at_ms,rollout_ordinal)')
        for i in range(3):
            db.execute("INSERT INTO thread_items VALUES ('test','agentMessage',?,0,?)", (json.dumps({'type': 'agentMessage', 'text': 'visible' if i == 2 else ''}), i))
    catalog.records['codex:test']['history'] = database
    messages, pages = collect(catalog, 'codex:test', limit=1)
    assert [m['text'] for m in messages] == ['visible']
    assert len(pages) == 3
    assert all(page['sourceId'].startswith('codex:') for page in pages)


def test_messages_http_cursor_validation_and_auth(tmp_path):
    catalog, _ = rows_file(tmp_path, 'claude', [{'message': {'role': 'user', 'content': str(i)}} for i in range(8)])
    with TestClient(create_app(catalog=catalog)) as client:
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        url = '/api/local-sessions/claude:test/messages'
        page = client.get(url, params={'limit': 3}).json()
        assert len(page['messages']) == 3
        assert len(client.get(url, params={'before': page['nextCursor'], 'limit': 3}).json()['messages']) == 3
        assert client.get(url, params={'limit': 1000}).status_code == 422
        assert client.get(url, params={'before': 'invalid'}).status_code == 422
        client.headers.pop('X-Local-Session-Token')
        assert client.get(url).status_code == 401
