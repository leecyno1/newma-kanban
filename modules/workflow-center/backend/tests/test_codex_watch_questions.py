import json

import pytest

from newma_workflow.workflow_runtime.local_sessions.codex_watch import user_question
from test_codex_watch_approvals import enabled_board, start_watch, deliver


def question(request_id=51, **overrides):
    params = {'threadId': 'native', 'turnId': 'turn', 'itemId': 'question-item', 'isBlocking': True,
              'questions': [
                  {'id': 'plan', 'header': '方案', 'question': '选择哪种？', 'isOther': True,
                   'options': [{'label': '简洁', 'description': '较快'}, {'label': '完整', 'description': '更全面'}]},
                  {'id': 'detail', 'header': '补充', 'question': '还有什么？', 'options': None},
              ]}
    params.update(overrides)
    return {'method': 'item/tool/requestUserInput', 'id': request_id, 'params': params}


def test_question_projection_and_secret_fallback():
    value = user_question(question(), 'native', [1, 2], True)
    assert value['canAnswer'] and value['blocking'] and len(value['questions']) == 2
    assert [option['label'] for option in value['questions'][0]['options']] == ['简洁', '完整', 'None of the above']
    assert not user_question(question(), 'native', [1, 2], False)['canAnswer']
    assert user_question(question(), 'another', [1, 2], True) is None
    for item in [
        {'id': 'secret', 'header': '秘密', 'question': 'PRIVATE_TEST_CONTENT', 'isSecret': True},
        {'id': 'bad', 'header': '内容', 'question': 'PRIVATE_TEST_CONTENT', 'unexpected': True},
    ]:
        blocked = user_question(question(questions=[item]), 'native', [1, 2], True)
        assert blocked['incomplete'] and not blocked['canAnswer'] and blocked['questions'] == []
        assert 'PRIVATE_TEST_CONTENT' not in json.dumps(blocked, ensure_ascii=False)


def test_question_answers_are_sent_once_without_persisting_content(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question())
        request = ws.receive_json()
        assert request['type'] == 'question-request' and request['canAnswer']
        assert '_ids' not in request and '_rpcId' not in request
        response = {'type': 'question-answer', 'requestKey': request['requestKey'],
                    'reviewToken': request['reviewToken'], 'answers': ['简洁', '自定义合成回答'],
                    'skip': False, 'confirm': True}
        ws.send_json(response)
        assert ws.receive_json() == {'type': 'question-receipt', 'requestKey': request['requestKey'], 'status': 'sent'}
        ws.send_json(response)
        assert ws.receive_json()['status'] == 'sent'
        sent = [value for value in upstream.sent if value.get('id') == 51]
        assert sent == [{'id': 51, 'result': {'answers': {
            'plan': {'answers': ['简洁']}, 'detail': {'answers': ['自定义合成回答']}}}}]
        row = store.db.execute('SELECT * FROM codex_watch_receipts WHERE request_key=?', (request['requestKey'],)).fetchone()
        assert '自定义合成回答' not in str(tuple(row))
        deliver(upstream, {'method': 'serverRequest/resolved', 'params': {'threadId': 'native', 'requestId': 51}})
        assert ws.receive_json() == {'type': 'question-resolved', 'requestKey': request['requestKey']}
        ws.send_json(response)
        assert ws.receive_json()['type'] == 'question-error'
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_question_skip_uses_empty_native_answers(enabled_board):
    client, token, task, card, upstream, _ = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question(isBlocking=False))
        request = ws.receive_json()
        ws.send_json({'type': 'question-answer', 'requestKey': request['requestKey'],
                      'reviewToken': request['reviewToken'], 'answers': [], 'skip': True, 'confirm': True})
        assert ws.receive_json()['status'] == 'sent'
        assert [value for value in upstream.sent if value.get('id') == 51] == [
            {'id': 51, 'result': {'answers': {}}}]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_question_requires_complete_current_answers(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question())
        old = ws.receive_json()
        deliver(upstream, question(questions=[{'id': 'new', 'header': '新问题', 'question': '新的内容？'}]))
        new = ws.receive_json()
        assert new['reviewToken'] != old['reviewToken']
        response = {'type': 'question-answer', 'requestKey': old['requestKey'],
                    'reviewToken': old['reviewToken'], 'answers': ['旧答案', '旧答案'], 'skip': False, 'confirm': True}
        ws.send_json(response)
        assert ws.receive_json()['type'] == 'question-error'
        ws.send_json({**response, 'reviewToken': new['reviewToken'], 'answers': []})
        assert ws.receive_json()['type'] == 'question-error'
        assert not [value for value in upstream.sent if value.get('id') == 51]
        assert store.codex_watch_receipt(old['requestKey']) is None
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_original_window_answers_first(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question())
        request = ws.receive_json()
        deliver(upstream, {'method': 'serverRequest/resolved', 'params': {'threadId': 'native', 'requestId': 51}})
        assert ws.receive_json()['type'] == 'question-resolved'
        ws.send_json({'type': 'question-answer', 'requestKey': request['requestKey'],
                      'reviewToken': request['reviewToken'], 'answers': ['简洁', '补充'], 'skip': False, 'confirm': True})
        assert ws.receive_json()['type'] == 'question-error'
        assert not [value for value in upstream.sent if value.get('id') == 51]
        assert store.codex_watch_receipt(request['requestKey']) is None
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_question_receipt_is_reused_after_reconnect(enabled_board):
    client, token, task, card, upstream, _ = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question())
        request = ws.receive_json()
        response = {'type': 'question-answer', 'requestKey': request['requestKey'],
                    'reviewToken': request['reviewToken'], 'answers': ['简洁', '补充'], 'skip': False, 'confirm': True}
        ws.send_json(response)
        assert ws.receive_json()['status'] == 'sent'
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, question())
        assert ws.receive_json()['delivery'] == 'sent'
        ws.send_json(response)
        assert ws.receive_json()['status'] == 'sent'
        assert len([value for value in upstream.sent if value.get('id') == 51]) == 1
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'

