import asyncio
from types import SimpleNamespace

import pytest

@pytest.mark.parametrize('events_readable', [True, False])
def test_recovered_reply_is_searchable_and_exported_beside_partial_history(events_readable):
    from newma_workflow.workflow_runtime.local_sessions.history import search_history, search_board_history
    from newma_workflow.workflow_runtime.local_sessions.conversation_export import export_history_page

    store, card, run, gateway, runs = fixture()

    async def check():
        await runs.reconcile_codex(card['id'], run['id'])

        async def partial_events(_):
            if not events_readable:
                raise OSError('history unavailable')
            return [TaskEvent(task_id='gateway', sequence=1, type='progress',
                data={'kind': 'text', 'itemId': 'partial', 'text': 'original fragment'})]

        gateway.list_events = partial_events
        before = store.get(card['id'])
        for result in (await search_history(store, gateway, card['id'], 'verified'),
                       await search_board_history(store, gateway, 'verified')):
            assert len(result['matches']) == 1
            assert result['matches'][0]['anchor'] == 'recovered-answer'
            assert result['matches'][0]['label'] == 'Agent 回复（已核验恢复）'
            assert result['unavailableRuns'] == int(not events_readable)
        exported = (await export_history_page(store, gateway, card['id']))['runs'][0]
        answer = next(block for block in exported['blocks'] if block['anchor'] == 'recovered-answer')
        assert answer['text'] == 'verified answer'
        assert answer['label'] == 'Agent 回复（已核验恢复）'
        if events_readable:
            assert next(block for block in exported['blocks'] if block['anchor'] == 'text:partial')['text'] == 'original fragment'
        assert store.get(card['id']) == before and gateway.calls == 1

    try:
        asyncio.run(check())
    finally:
        store.close()

from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.agent_contract import TaskEvent


def fixture(adapter='codex-native', operation=None):
    store = TaskStore(':memory:')
    card = store.create({'title': '合成恢复任务'}, 'recovery-card')
    request = {'requestId': 'recovery-run', 'revision': card['revision'], 'targetId': 'fixture',
               'adapter': adapter, 'text': 'original prompt', 'confirm': True,
               **({'operation': operation} if operation else {})}
    run, _ = store.reserve_run(card['id'], request)
    store.update_run(run['id'], status='unconfirmed', gatewayTaskId='gateway')
    recovery = {'threadId': 'thread', 'turnId': 'turn', 'sequence': 3}

    class Gateway:
        calls = 0
        status = 'failed'
        result = None

        async def get(self, _):
            return SimpleNamespace(id='gateway', status=self.status, result=self.result, error=None)

        async def inspect_unconfirmed(self, *_):
            return {'status': 'unconfirmed', 'candidate': 'candidate', 'canReconcile': True}

        async def reconcile_codex(self, gateway_id, task_id, module_id):
            assert (gateway_id, task_id, module_id) == ('gateway', card['id'], 'module')
            self.calls += 1
            self.status = 'completed'
            self.result = {'answer': 'verified answer', 'nativeRecovery': recovery}
            return await self.get(gateway_id)

        async def list_events(self, _, after=0):
            rows = [
                TaskEvent(task_id='gateway', sequence=1, type='progress', data={'kind': 'thread', 'threadId': 'thread'}),
                TaskEvent(task_id='gateway', sequence=2, type='failed', data={'code': 'native_unconfirmed'}),
            ]
            if self.result:
                rows.append(TaskEvent(task_id='gateway', sequence=3, type='completed',
                    data={'kind': 'native-reconciled', 'answer': 'verified answer'}))
            return [row for row in rows if row.sequence > after]

        reconcile_opencode = reconcile_codex

    gateway = Gateway()
    runs = BoardRuns(store, gateway, {'fixture': {'moduleId': 'module', 'label': 'fixture'}},
                     [{'id': 'codex-native', 'conversation': True}], poll_seconds=.01)
    return store, card, run, gateway, runs


def test_opencode_saved_compaction_recovery_preserves_task_and_does_not_resubmit():
    store, card, run, gateway, runs = fixture('opencode-native', 'compact')
    async def check():
        assert (await runs.inspect_unconfirmed(card['id'], run['id']))['canReconcile']
        recovered = await runs.reconcile(card['id'], run['id'])
        assert recovered['status'] == 'completed'
        assert recovered['request']['operation'] == 'compact'
        assert store.get(card['id'])['lane'] == card['lane']
        assert store.get(card['id'])['disposition'] == 'active'
        assert await runs.reconcile(card['id'], run['id']) == recovered
        assert gateway.calls == 1
    try:
        asyncio.run(check())
    finally:
        store.close()


@pytest.mark.parametrize('adapter,operation', [('codex-native', 'compact'), ('claude-native', 'compact'), ('opencode-native', 'review')])
def test_other_native_operations_remain_unrecoverable(adapter, operation):
    store, card, run, gateway, runs = fixture(adapter, operation)
    async def check():
        assert not (await runs.inspect_unconfirmed(card['id'], run['id']))['canReconcile']
        with pytest.raises(ValueError):
            await runs.reconcile(card['id'], run['id'])
        assert gateway.calls == 0
        assert store.run(run['id'])['status'] == 'unconfirmed'
    try:
        asyncio.run(check())
    finally:
        store.close()


def test_board_recovery_survives_refresh_without_completing_or_archiving_task():
    store, card, run, gateway, runs = fixture()

    async def check():
        assert (await runs.inspect_unconfirmed(card['id'], run['id']))['canReconcile']
        recovered = await runs.reconcile_codex(card['id'], run['id'])
        assert recovered['status'] == 'completed' and recovered['answer'] == 'verified answer'
        assert store.get(card['id'])['lane'] == 'review'
        assert store.get(card['id'])['disposition'] == 'active'
        assert await runs.reconcile_codex(card['id'], run['id']) == recovered
        assert gateway.calls == 1
        # Simulate a lost Board commit after the durable Gateway receipt.
        with store.lock, store.db:
            import json
            store.db.execute('UPDATE board_runs SET payload=? WHERE id=?',
                (json.dumps({**recovered, 'status': 'unconfirmed', 'nativeRecovery': None}), run['id']))
        await runs.recover()
        await asyncio.gather(*list(runs.jobs.values()))
        restored = store.run(run['id'])
        assert restored['status'] == 'completed' and restored['nativeRecovery']['sequence'] == 3
        replay = ''.join([part async for part in runs.events(card['id'], run['id'])])
        assert 'native-reconciled' in replay and replay.count('event: end') == 1
        assert gateway.calls == 1

    try:
        asyncio.run(check())
    finally:
        store.close()


@pytest.mark.parametrize('case', ['other-card', 'operation', 'inputs', 'childInputs', 'archived'])
def test_recovery_rejects_wrong_scope_or_unresolved_operations(case):
    store, card, run, gateway, runs = fixture()
    if case == 'operation':
        store.update_run(run['id'], request={**run['request'], 'operation': 'review'})
    if case in {'inputs', 'childInputs'}:
        store.update_run(run['id'], **{case: {'pending': {'status': 'unconfirmed'}}})
    if case == 'archived':
        with store.lock, store.db:
            item = store.get(card['id'])
            item['disposition'] = 'archived'
            store._save(item)
    try:
        with pytest.raises(ValueError):
            asyncio.run(runs.reconcile_codex('other' if case == 'other-card' else card['id'], run['id']))
        assert gateway.calls == 0
        assert store.run(run['id'])['status'] == 'unconfirmed'
    finally:
        store.close()
