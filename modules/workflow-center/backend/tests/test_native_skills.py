import asyncio

from fastapi.testclient import TestClient

from test_board_runs import fixture, TARGETS, until
from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
from newma_workflow.workflow_runtime.local_sessions.server import create_app


def test_skill_lookup_needs_active_task_and_known_target_but_not_attachments(tmp_path):
    store, task, _, gateway, _ = fixture()
    async def options(workspace, adapter):
        assert workspace == str(tmp_path) and adapter == 'codex-native'
        return {'supported': True, 'skills': [], 'unavailable': 0, 'note': 'synthetic'}
    gateway.skill_options = options
    app = create_app(task_store=store, run_gateway=gateway,
        run_targets={'sample': {**TARGETS['sample'], 'workspace': str(tmp_path)}},
        run_adapters=[{'id': 'codex-native', 'skills': True, 'conversation': True}])
    with TestClient(app) as client:
        url = '/api/local-sessions/tasks/' + task['id'] + '/skill-options'
        params = {'targetId': 'sample', 'adapter': 'codex-native'}
        assert client.get(url, params=params).status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        assert client.get(url, params=params).json()['supported']
        assert client.get(url, params={**params, 'targetId': '../other'}).status_code == 422
        assert client.get(url, params=params, headers={'Origin': 'https://unknown.test'}).status_code == 403
        store.apply([{'id': task['id'], 'revision': task['revision']}], 'archive')
        assert client.get(url, params=params).status_code == 409
        assert not gateway.created
    store.close()


def test_skills_are_persisted_passed_to_gateway_and_not_reused_on_next_turn():
    async def check():
        store, task, req, gateway, _ = fixture()
        gateway.status = 'completed'
        adapters = [{'id': 'codex-native', 'conversation': True, 'skills': True}]
        runs = BoardRuns(store, gateway, TARGETS, adapters, poll_seconds=.001)
        selected = {**req, 'adapter': 'codex-native', 'skillIds': ['/native/proof/SKILL.md']}
        await runs.start(task['id'], selected)
        await until(lambda: store.run(req['requestId'])['status'] == 'completed')
        assert gateway.created[0][0].input['skillIds'] == selected['skillIds']
        assert store.run(req['requestId'])['request'] == selected
        await runs.start(task['id'], selected)
        assert len(gateway.created) == 1
        next_request = {**req, 'requestId': 'next-no-skill', 'adapter': 'codex-native', 'revision': store.get(task['id'])['revision']}
        await runs.start(task['id'], next_request)
        await until(lambda: len(gateway.created) == 2)
        assert 'skillIds' not in gateway.created[1][0].input
        await runs.close(); store.close()
    asyncio.run(check())
