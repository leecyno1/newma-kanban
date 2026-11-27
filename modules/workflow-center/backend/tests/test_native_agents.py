import asyncio

import pytest
from fastapi.testclient import TestClient

from test_board_runs import fixture, TARGETS, until
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def test_agent_catalog_is_read_only_and_validates_active_task_and_target(tmp_path):
    store, task, _, gateway, _ = fixture()
    calls = []
    async def options(workspace, adapter):
        calls.append((workspace, adapter))
        return {'supported': True, 'agents': [{'id': 'reviewer', 'enabled': True}], 'note': 'synthetic'}
    gateway.agent_options = options
    app = create_app(task_store=store, run_gateway=gateway,
        run_targets={'sample': {**TARGETS['sample'], 'workspace': str(tmp_path)}, 'other': {**TARGETS['sample'], 'workspace': str(tmp_path)}},
        run_adapters=[{'id': 'opencode-native', 'nativeAgents': True, 'targetIds': ['sample']}])
    with TestClient(app) as client:
        url = '/api/local-sessions/tasks/' + task['id'] + '/agent-options'
        params = {'targetId': 'sample', 'adapter': 'opencode-native'}
        assert client.get(url, params=params).status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        assert client.get(url, params=params).json()['agents'][0]['id'] == 'reviewer'
        assert client.get(url, params={**params, 'targetId': 'other'}).status_code == 422
        assert client.get(url, params=params, headers={'Origin': 'https://unknown.test'}).status_code == 403
        store.apply([{'id': task['id'], 'revision': task['revision']}], 'archive')
        assert client.get(url, params=params).status_code == 409
        assert len(calls) == 1 and not gateway.created
    store.close()


@pytest.mark.parametrize('adapter', ['opencode-native', 'claude-native'])
def test_native_role_is_in_run_receipt_and_gateway_input_without_automatic_reuse(adapter):
    async def check():
        store, task, req, gateway, _ = fixture()
        gateway.status = 'completed'
        runs = BoardRuns(store, gateway, TARGETS, [{'id': adapter, 'nativeAgents': True, 'conversation': True}], poll_seconds=.001)
        request = {**req, 'adapter': adapter, 'nativeAgentId': 'reviewer'}
        await runs.start(task['id'], request)
        await until(lambda: store.run(req['requestId'])['status'] == 'completed')
        assert gateway.created[0][0].input['nativeAgentId'] == 'reviewer'
        assert store.run(req['requestId'])['request']['nativeAgentId'] == 'reviewer'
        await runs.start(task['id'], request)
        assert len(gateway.created) == 1
        await runs.start(task['id'], {**req, 'adapter': adapter, 'requestId': 'plain-next-request', 'revision': store.get(task['id'])['revision']})
        await until(lambda: len(gateway.created) == 2)
        assert 'nativeAgentId' not in gateway.created[1][0].input
        await runs.close(); store.close()
    asyncio.run(check())


@pytest.mark.parametrize('adapter,capability,extra', [('opencode-native', False, {}), ('codex-native', True, {}),
    ('opencode-native', True, {'mode': 'plan'}), ('opencode-native', True, {'operation': 'compact'}),
    ('claude-native', False, {}), ('claude-native', True, {'mode': 'plan'}), ('claude-native', True, {'operation': 'compact'})])
def test_role_cannot_bypass_adapter_or_operation_capabilities(adapter, capability, extra):
    async def check():
        store, task, req, gateway, _ = fixture()
        runs = BoardRuns(store, gateway, TARGETS, [{'id': adapter, 'nativeAgents': capability}], poll_seconds=.001)
        with pytest.raises(ValueError, match='原生角色'):
            await runs.start(task['id'], {**req, 'adapter': adapter, 'nativeAgentId': 'reviewer', **extra})
        assert not gateway.created
        await runs.close(); store.close()
    asyncio.run(check())
