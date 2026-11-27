import asyncio

import pytest
from fastapi.testclient import TestClient

from test_board_runs import fixture, TARGETS, until
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def test_command_lookup_is_read_only_and_scoped_to_active_task(tmp_path):
    store, task, _, gateway, _ = fixture()
    async def options(workspace, adapter):
        assert workspace == str(tmp_path) and adapter == 'opencode-native'
        return {'supported': True, 'commands': [{'id': 'proof', 'enabled': True}], 'note': 'synthetic'}
    gateway.command_options = options
    app = create_app(task_store=store, run_gateway=gateway,
        run_targets={'sample': {**TARGETS['sample'], 'workspace': str(tmp_path)}},
        run_adapters=[{'id': 'opencode-native', 'commands': True, 'conversation': True}])
    with TestClient(app) as client:
        url = '/api/local-sessions/tasks/' + task['id'] + '/command-options'
        params = {'targetId': 'sample', 'adapter': 'opencode-native'}
        assert client.get(url, params=params).status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        assert client.get(url, params=params).json()['commands'][0]['id'] == 'proof'
        assert client.get(url, params={**params, 'targetId': '../other'}).status_code == 422
        assert client.get(url, params=params, headers={'Origin': 'https://unknown.test'}).status_code == 403
        store.apply([{'id': task['id'], 'revision': task['revision']}], 'archive')
        assert client.get(url, params=params).status_code == 409
        assert not gateway.created
    store.close()


def test_native_command_is_single_turn_and_keeps_empty_arguments():
    async def check():
        store, task, req, gateway, _ = fixture()
        gateway.status = 'completed'
        adapters = [{'id': 'opencode-native', 'conversation': True, 'commands': True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        selected = {**req, 'adapter': 'opencode-native', 'commandId': 'proof'}
        await runs.start(task['id'], selected)
        await until(lambda: store.run(req['requestId'])['status'] == 'completed')
        assert gateway.created[0][0].input['commandId'] == 'proof'
        assert gateway.created[0][0].prompt == ''
        await runs.start(task['id'], selected)
        assert len(gateway.created) == 1
        next_request = {**req, 'requestId': 'next-no-command', 'adapter': 'opencode-native', 'revision': store.get(task['id'])['revision']}
        await runs.start(task['id'], next_request)
        await until(lambda: len(gateway.created) == 2)
        assert 'commandId' not in gateway.created[1][0].input
        assert gateway.created[1][0].prompt
        await runs.close(); store.close()
    asyncio.run(check())


def test_command_capability_and_compaction_cannot_be_bypassed():
    async def check():
        store, task, req, gateway, _ = fixture()
        for capability, extra in [(False, {}), (True, {'operation': 'compact'}), (True, {'skillIds': ['skill']})]:
            runs = BoardRuns(store, gateway, TARGETS, [{'id': 'claude-native', 'commands': capability}], poll_seconds=.001)
            with pytest.raises(ValueError, match='原生命令'):
                await runs.start(task['id'], {**req, 'adapter': 'claude-native', 'commandId': 'proof', **extra})
            await runs.close()
        assert not gateway.created
        store.close()
    asyncio.run(check())
