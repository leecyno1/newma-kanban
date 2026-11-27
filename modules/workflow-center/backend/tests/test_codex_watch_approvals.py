import asyncio
import json
import socket
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.codex_watch import command_approval, file_approval, reviewable_file_proposal, visible_event
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from test_codex_watch import FakeUpstream, board


def approval(request_id=50, **overrides):
    params = {'threadId': 'native', 'turnId': 'turn', 'itemId': 'item', 'environmentId': 'local',
              'command': 'printf SYNTHETIC', 'cwd': '/tmp/synthetic', 'reason': '合成测试',
              'availableDecisions': ['accept', 'cancel']}
    params.update(overrides)
    return {'method': 'item/commandExecution/requestApproval', 'id': request_id, 'params': params}


def file_request(request_id=51, **overrides):
    params = {'threadId': 'native', 'turnId': 'turn', 'itemId': 'file',
              'startedAtMs': 1, 'grantRoot': '/tmp/extra', 'reason': '合成测试'}
    params.update(overrides)
    return {'method': 'item/fileChange/requestApproval', 'id': request_id, 'params': params}


def file_started(diff='SYNTHETIC\n'):
    return {'method': 'item/started', 'params': {'threadId': 'native', 'turnId': 'turn',
        'item': {'id': 'file', 'type': 'fileChange', 'status': 'inProgress',
                 'changes': [{'path': '/tmp/synthetic/file.txt', 'kind': {'type': 'add'}, 'diff': diff}]}}}


def test_file_acceptance_requires_complete_proposal_and_no_permission_extension():
    raw = file_started()
    proposal = reviewable_file_proposal(raw, visible_event(raw, 'native'))
    request = file_approval(file_request(grantRoot=None), 'native', [1, 2], True, proposal)
    assert request['canAccept'] and not request['incomplete'] and request['files'] == proposal
    assert not file_approval(file_request(), 'native', [1, 2], True, proposal)['canAccept']
    assert not file_approval(file_request(grantRoot=None, extraPermission=True), 'native', [1, 2], True, proposal)['canAccept']
    assert not file_approval(file_request(grantRoot=None), 'native', [1, 2], False, proposal)['canAccept']
    assert not file_approval(file_request(grantRoot=None), 'native', [1, 2], True)['canAccept']
    for raw in (file_started('x' * 16001), file_started('safe\u202edanger')):
        assert reviewable_file_proposal(raw, visible_event(raw, 'native')) is None
    raw = file_started()
    raw['params']['item']['changes'][0]['kind']['hiddenPermission'] = True
    assert reviewable_file_proposal(raw, visible_event(raw, 'native')) is None


@pytest.fixture
def enabled_board(tmp_path, monkeypatch):
    listener = socket.socket(socket.AF_UNIX)
    directory = tempfile.TemporaryDirectory(prefix='nb-approve-', dir='/tmp')
    path = Path(directory.name) / 'codex.sock'
    listener.bind(str(path))
    upstream = FakeUpstream(tmp_path)
    class Bridge:
        socket_path = path
        codex_home = tmp_path
        def verify_approval_turn(self, native, turn):
            assert (native, turn) == ('native', 'turn')
        def verify_question_turn(self, native, turn, blocking):
            assert (native, turn) == ('native', 'turn') and isinstance(blocking, bool)
    catalog = Catalog(tmp_path, process_reader=lambda: [])
    catalog.codex_live = Bridge()
    upstream.bridge = catalog.codex_live
    card = catalog.card('codex', 'native', '合成任务', str(tmp_path), 0)
    store = TaskStore(tmp_path / 'board.sqlite')
    upstream.store = store
    store.sync([card])
    task = store.list()[0]
    monkeypatch.setattr('websockets.asyncio.client.unix_connect', lambda *args, **kwargs: upstream)
    with TestClient(create_app(catalog=catalog, task_store=store, enable_replies=True)) as client:
        token = client.get('/api/local-session-connection').json()['token']
        yield client, token, task, card, upstream, store
    store.close()
    listener.close()
    directory.cleanup()


@contextmanager
def start_watch(client, token, task, card):
    with client.websocket_connect(f"/api/local-sessions/tasks/{task['id']}/codex-live/stream",
                                  headers={'origin': 'http://testserver'}) as ws:
        ws.send_json({'token': token, 'sessionId': card['id'], 'confirm': True})
        for _ in range(4):
            ws.receive_json()
        yield ws


def deliver(upstream, value):
    upstream.loop.call_soon_threadsafe(upstream.queue.put_nowait, json.dumps(value))


def test_command_approval_projection_rejects_incomplete_or_broader_requests():
    value = command_approval(approval(), 'native', [1, 2], True)
    assert value['canAccept'] and value['rejectDecision'] == 'cancel' and not value['incomplete']
    assert not command_approval(approval(networkApprovalContext={'host': 'example.com'}), 'native', [1, 2], True)['canAccept']
    assert not command_approval(approval(additionalPermissions={'network': {'enabled': True}}), 'native', [1, 2], True)['canAccept']
    assert not command_approval(approval(command='danger\u202eexample'), 'native', [1, 2], True)['canAccept']
    assert not command_approval(approval(unrecognizedScope=True), 'native', [1, 2], True)['canAccept']
    assert command_approval(approval(), 'other', [1, 2], True) is None
    disabled = command_approval(approval(), 'native', [1, 2], False)
    assert not disabled['canAccept'] and disabled['rejectDecision'] is None


def test_file_approval_can_only_deny_even_with_extra_write_permission():
    value = file_approval(file_request(), 'native', [1, 2], True)
    assert value['approvalKind'] == 'file' and value['incomplete']
    assert value['canAccept'] is False and value['rejectDecision'] == 'decline'
    assert value['reason'] == '合成测试'
    assert file_approval(file_request(), 'native', [1, 2], False)['rejectDecision'] is None
    assert file_approval(file_request(reason='hidden\u202etext'), 'native', [1, 2], True)['reason'] == ''
    assert file_approval(file_request(), 'other', [1, 2]) is None
    assert file_approval(file_request(itemId=''), 'native', [1, 2]) is None


@pytest.mark.parametrize('available,expected', [(['accept'], None), (['cancel'], 'cancel'),
    (['decline', 'cancel'], 'decline'), ('invalid', None), ([], None)])
def test_file_approval_respects_explicit_decision_choices(available, expected):
    value = file_approval(file_request(availableDecisions=available), 'native', [1, 2], True)
    assert not value['canAccept'] and value['rejectDecision'] == expected


def test_file_approval_only_forwards_explicit_denial_once_and_tracks_resolution(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_request())
        request = ws.receive_json()
        assert request['approvalKind'] == 'file' and not request['canAccept']
        for choice in ('accept', 'acceptForSession', 'cancel'):
            ws.send_json({'type': 'approval-decision', 'requestKey': request['requestKey'],
                          'reviewToken': request['reviewToken'], 'decision': choice, 'confirm': True})
            assert ws.receive_json()['type'] == 'approval-error'
        assert not [value for value in upstream.sent if value.get('id') == 51]
        assert store.codex_watch_receipt(request['requestKey']) is None
        denial = {'type': 'approval-decision', 'requestKey': request['requestKey'],
                  'reviewToken': request['reviewToken'], 'decision': 'decline', 'confirm': True}
        ws.send_json({**denial, 'confirm': False})
        assert ws.receive_json()['type'] == 'approval-error'
        for _ in range(2):
            ws.send_json(denial)
            assert ws.receive_json() == {'type': 'approval-receipt', 'requestKey': request['requestKey'], 'status': 'sent'}
        assert [value for value in upstream.sent if value.get('id') == 51] == [{'id': 51, 'result': {'decision': 'decline'}}]
        deliver(upstream, {'method': 'serverRequest/resolved', 'params': {'threadId': 'native', 'requestId': 51}})
        assert ws.receive_json() == {'type': 'approval-resolved', 'requestKey': request['requestKey']}
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_file_denial_does_not_send_after_the_original_turn_changes(enabled_board, monkeypatch):
    client, token, task, card, upstream, store = enabled_board
    def changed(*_args):
        raise ValueError('turn changed')
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_request())
        request = ws.receive_json()
        monkeypatch.setattr(upstream.bridge, 'verify_approval_turn', changed)
        ws.send_json({'type': 'approval-decision', 'requestKey': request['requestKey'],
                      'reviewToken': request['reviewToken'], 'decision': 'decline', 'confirm': True})
        assert ws.receive_json()['type'] == 'approval-error'
        assert store.codex_watch_receipt(request['requestKey']) is None
        assert not [value for value in upstream.sent if value.get('id') == 51]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_file_denial_unknown_delivery_is_not_retried(enabled_board, monkeypatch):
    client, token, task, card, upstream, store = enabled_board
    send = upstream.send
    async def uncertain(raw):
        await send(raw)
        if json.loads(raw).get('id') == 51:
            raise OSError('connection lost after send')
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_request())
        request = ws.receive_json()
        monkeypatch.setattr(upstream, 'send', uncertain)
        denial = {'type': 'approval-decision', 'requestKey': request['requestKey'],
                  'reviewToken': request['reviewToken'], 'decision': 'decline', 'confirm': True}
        for _ in range(2):
            ws.send_json(denial)
            assert ws.receive_json() == {'type': 'approval-receipt', 'requestKey': request['requestKey'], 'status': 'unconfirmed'}
        assert len([value for value in upstream.sent if value.get('id') == 51]) == 1
        assert store.codex_watch_receipt(request['requestKey']) == 'unconfirmed'
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_complete_file_proposal_can_be_accepted_once(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_started())
        assert ws.receive_json()['type'] == 'files-start'
        deliver(upstream, file_request(grantRoot=None))
        request = ws.receive_json()
        assert request['canAccept'] and request['files'][0]['diff'] == 'SYNTHETIC\n'
        for _ in range(2):
            ws.send_json({'type': 'approval-decision', 'requestKey': request['requestKey'],
                          'reviewToken': request['reviewToken'], 'decision': 'accept', 'confirm': True})
            assert ws.receive_json()['status'] == 'sent'
        assert [value for value in upstream.sent if value.get('id') == 51] == [{'id': 51, 'result': {'decision': 'accept'}}]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_stale_file_click_offers_current_review_without_delivery(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_started())
        assert ws.receive_json()['type'] == 'files-start'
        deliver(upstream, file_request(grantRoot=None))
        old = ws.receive_json()
        deliver(upstream, {'method': 'item/fileChange/patchUpdated', 'params': {'threadId': 'native',
            'turnId': 'turn', 'itemId': 'file', 'changes': file_started('NEW\n')['params']['item']['changes']}})
        fresh = ws.receive_json()
        assert ws.receive_json()['type'] == 'files-update'
        ws.send_json({'type': 'approval-decision', 'requestKey': old['requestKey'],
                      'reviewToken': old['reviewToken'], 'decision': 'accept', 'confirm': True})
        assert ws.receive_json() == {'type': 'approval-revised', 'requestKey': old['requestKey'],
                                     'rejectedReviewToken': old['reviewToken'], 'approval': fresh}
        assert store.codex_watch_receipt(old['requestKey']) is None
        assert not [value for value in upstream.sent if value.get('id') == 51]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_changed_patch_during_native_verification_cannot_approve_old_content(enabled_board, monkeypatch):
    client, token, task, card, upstream, store = enabled_board
    verifying, finish = threading.Event(), threading.Event()
    def verify(*_args):
        verifying.set()
        assert finish.wait(5)
    monkeypatch.setattr(upstream.bridge, 'verify_approval_turn', verify)
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_started())
        assert ws.receive_json()['type'] == 'files-start'
        deliver(upstream, file_request(grantRoot=None))
        old = ws.receive_json()
        ws.send_json({'type': 'approval-decision', 'requestKey': old['requestKey'],
                      'reviewToken': old['reviewToken'], 'decision': 'accept', 'confirm': True})
        assert verifying.wait(5)
        updated = file_started('CHANGED\n')
        deliver(upstream, {'method': 'item/fileChange/patchUpdated', 'params': {'threadId': 'native',
            'turnId': 'turn', 'itemId': 'file', 'changes': updated['params']['item']['changes']}})
        fresh = ws.receive_json()
        assert fresh['type'] == 'approval-request' and fresh['reviewToken'] != old['reviewToken']
        assert fresh['files'][0]['diff'] == 'CHANGED\n'
        assert ws.receive_json()['type'] == 'files-update'
        finish.set()
        revision = ws.receive_json()
        assert revision == {'type': 'approval-revised', 'requestKey': old['requestKey'],
                            'rejectedReviewToken': old['reviewToken'], 'approval': fresh}
        assert not [value for value in upstream.sent if value.get('id') == 51]
        assert store.codex_watch_receipt(old['requestKey']) is None
        ws.send_json({'type': 'approval-decision', 'requestKey': fresh['requestKey'],
                      'reviewToken': fresh['reviewToken'], 'decision': 'accept', 'confirm': True})
        assert ws.receive_json()['status'] == 'sent'
        assert [value for value in upstream.sent if value.get('id') == 51] == [{'id': 51, 'result': {'decision': 'accept'}}]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


@pytest.mark.parametrize('changes', [[], [{'path': '/tmp/a', 'kind': {'type': 'add'}, 'diff': 'x' * 16001}], 'malformed'])
def test_missing_or_truncated_patch_update_revokes_acceptance(enabled_board, changes):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, file_started())
        assert ws.receive_json()['type'] == 'files-start'
        deliver(upstream, file_request(grantRoot=None))
        old = ws.receive_json()
        deliver(upstream, {'method': 'item/fileChange/patchUpdated', 'params': {'threadId': 'native',
            'turnId': 'turn', 'itemId': 'file', 'changes': changes}})
        fresh = ws.receive_json()
        assert fresh['type'] == 'approval-request' and not fresh['canAccept'] and fresh['incomplete']
        if changes != 'malformed':
            assert ws.receive_json()['type'] == 'files-update'
        ws.send_json({'type': 'approval-decision', 'requestKey': fresh['requestKey'],
                      'reviewToken': fresh['reviewToken'], 'decision': 'accept', 'confirm': True})
        assert ws.receive_json()['type'] == 'approval-error'
        assert not [value for value in upstream.sent if value.get('id') == 51]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


@pytest.mark.parametrize('field,text', [
    ('command', 'safe\rdanger'), ('command', 'safe\u200bdanger'),
    ('command', 'safe\u0085danger'), ('cwd', '/tmp/\u2060hidden'),
    ('reason', '说明\ufeff隐藏内容'),
])
def test_invisible_approval_text_is_not_accepted(field, text):
    value = command_approval(approval(**{field: text}), 'native', [1, 2], True)
    assert value['incomplete'] and not value['canAccept']
    assert value[field] == ''


def test_user_decision_is_delivered_once_and_resolved_by_original_server(enabled_board):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, approval())
        request = ws.receive_json()
        assert request['type'] == 'approval-request' and request['canAccept']
        assert request['command'] == 'printf SYNTHETIC' and request['cwd'] == '/tmp/synthetic'
        decision = {'type': 'approval-decision', 'requestKey': request['requestKey'], 'reviewToken': request['reviewToken'],
                    'decision': 'accept', 'confirm': True}
        ws.send_json(decision)
        assert ws.receive_json() == {'type': 'approval-receipt', 'requestKey': request['requestKey'], 'status': 'sent'}
        assert [v for v in upstream.sent if v.get('id') == 50] == [{'id': 50, 'result': {'decision': 'accept'}}]
        ws.send_json(decision)
        assert ws.receive_json()['status'] == 'sent'
        assert len([v for v in upstream.sent if v.get('id') == 50]) == 1
        deliver(upstream, {'method': 'serverRequest/resolved', 'params': {'threadId': 'native', 'requestId': 50}})
        assert ws.receive_json() == {'type': 'approval-resolved', 'requestKey': request['requestKey']}
        ws.send_json(decision)
        assert ws.receive_json()['type'] == 'approval-error'
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'
    assert store.codex_watch_receipt(request['requestKey']) == 'sent'


@pytest.mark.parametrize('factory,choice', [(approval, 'accept'), (file_request, 'decline')])
def test_wrong_review_or_archived_card_cannot_send_a_decision(enabled_board, factory, choice):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        request = ws.receive_json()
        decision = {'type': 'approval-decision', 'requestKey': request['requestKey'], 'reviewToken': 'bad',
                    'decision': choice, 'confirm': True}
        ws.send_json(decision)
        assert ws.receive_json()['type'] == 'approval-error'
        assert store.codex_watch_receipt(request['requestKey']) is None
        assert store.apply([{'id': task['id'], 'revision': task['revision']}], 'archive')['changed']
        ws.send_json({**decision, 'reviewToken': request['reviewToken']})
        assert ws.receive_json()['type'] == 'approval-error'
        assert store.codex_watch_receipt(request['requestKey']) is None
        assert not [v for v in upstream.sent if v.get('id') == 50]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_receipt_survives_reopening_the_board_store(tmp_path):
    path = tmp_path / 'board.sqlite'
    first = TaskStore(path)
    assert first.reserve_codex_watch_decision('key', 'task', 'session', 'review', 'accept') == (True, 'unconfirmed')
    first.close()
    second = TaskStore(path)
    assert second.reserve_codex_watch_decision('key', 'task', 'session', 'review', 'accept') == (False, 'unconfirmed')
    second.mark_codex_watch_decision_sent('key')
    assert second.codex_watch_receipt('key') == 'sent'
    second.close()

@pytest.mark.parametrize('factory,choice', [(approval, 'accept'), (file_request, 'decline')])
def test_read_only_watch_never_sends_decisions(board, factory, choice):
    client, token, task, card, upstream = board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        request = ws.receive_json()
        assert not request['canAccept'] and request['rejectDecision'] is None
        ws.send_json({'type': 'approval-decision', 'requestKey': request['requestKey'], 'reviewToken': request['reviewToken'],
                      'decision': choice, 'confirm': True})
        assert ws.receive_json()['type'] == 'approval-error'
        assert not [v for v in upstream.sent if v.get('id') == 50]
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


@pytest.mark.parametrize('factory,choice', [(approval, 'cancel'), (file_request, 'decline')])
def test_replayed_approval_after_reconnect_cannot_be_sent_twice(enabled_board, factory, choice):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        request = ws.receive_json()
        decision = {'type': 'approval-decision', 'requestKey': request['requestKey'], 'reviewToken': request['reviewToken'],
                    'decision': choice, 'confirm': True}
        ws.send_json(decision)
        assert ws.receive_json()['status'] == 'sent'
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        replayed = ws.receive_json()
        assert replayed['requestKey'] == request['requestKey'] and replayed['delivery'] == 'sent'
        ws.send_json(decision)
        assert ws.receive_json()['status'] == 'sent'
        assert len([v for v in upstream.sent if v.get('id') == 50]) == 1
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


@pytest.mark.parametrize('factory,choice', [(approval, 'accept'), (file_request, 'decline')])
def test_original_window_resolves_before_board_choice(enabled_board, factory, choice):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        request = ws.receive_json()
        deliver(upstream, {'method': 'serverRequest/resolved', 'params': {'threadId': 'native', 'requestId': 50}})
        assert ws.receive_json()['type'] == 'approval-resolved'
        ws.send_json({'type': 'approval-decision', 'requestKey': request['requestKey'],
                      'reviewToken': request['reviewToken'], 'decision': choice, 'confirm': True})
        assert ws.receive_json()['type'] == 'approval-error'
        assert not [v for v in upstream.sent if v.get('id') == 50]
        assert store.codex_watch_receipt(request['requestKey']) is None
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


@pytest.mark.parametrize('factory,choice,change', [(approval, 'accept', {'command': 'printf CHANGED'}),
    (file_request, 'decline', {'grantRoot': '/tmp/changed'})])
def test_changed_request_invalidates_the_previous_review(enabled_board, factory, choice, change):
    client, token, task, card, upstream, store = enabled_board
    with start_watch(client, token, task, card) as ws:
        deliver(upstream, factory(50))
        old = ws.receive_json()
        deliver(upstream, factory(50, **change))
        new = ws.receive_json()
        assert old['requestKey'] == new['requestKey'] and old['reviewToken'] != new['reviewToken']
        ws.send_json({'type': 'approval-decision', 'requestKey': old['requestKey'],
                      'reviewToken': old['reviewToken'], 'decision': choice, 'confirm': True})
        assert ws.receive_json()['type'] == 'approval-error'
        assert not [v for v in upstream.sent if v.get('id') == 50]
        assert store.codex_watch_receipt(old['requestKey']) is None
        ws.send_json({'type': 'end-test'})
        assert ws.receive_json()['type'] == 'error'


def test_competing_board_store_instances_reserve_one_decision(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    path = tmp_path / 'shared.sqlite'
    stores = [TaskStore(path), TaskStore(path)]
    barrier = Barrier(2)
    def reserve(store, choice):
        barrier.wait()
        return store.reserve_codex_watch_decision('same', 'task', 'session', 'review', choice)
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(lambda pair: reserve(*pair), zip(stores, ['accept', 'cancel'])))
        assert sorted(inserted for inserted, _ in results) == [False, True]
        assert all(status == 'unconfirmed' for _, status in results)
    finally:
        for store in stores:
            store.close()


