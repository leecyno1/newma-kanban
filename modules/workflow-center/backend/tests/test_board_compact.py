import asyncio
import copy
import json

from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.updates import BoardUpdates


class SyntheticCatalog:
    def __init__(self):
        self.rows = [dict(id='codex:one', nativeId='one', tool='codex', title='Synthetic',
                         projectName='Demo', model='test', status='idle', updatedAt='2026-10-30',
                         active=False, replySupported=False)]

    def refresh(self):
        return dict(fetchedAt='2026-10-30', sessions=copy.deepcopy(self.rows), providers=[], processError=False)


def test_compact_board_keeps_full_catalog_and_null_sessions_without_duplicate_bodies():
    catalog = SyntheticCatalog()
    with TestClient(create_app(catalog=catalog)) as client:
        assert client.get('/api/local-sessions/board?compact=true').status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        full = client.get('/api/local-sessions/board').json()
        compact = client.get('/api/local-sessions/board?compact=true').json()
        assert compact.pop('sessionEncoding') == 'references-v1'
        assert compact['sessions'] == full['sessions']
        assert compact['tasks'][0]['session'] == 'codex:one'
        by_id = {row['id']: row for row in compact['sessions']}
        for task in compact['tasks']:
            if isinstance(task['session'], str):
                task['session'] = by_id[task['session']]
        assert compact == full
        assert client.get('/api/local-sessions/board?compact=true', headers={'Origin': 'https://outside.invalid'}).status_code == 403
        catalog.rows = []
        missing = client.get('/api/local-sessions/board?compact=true').json()
        assert missing['sessions'] == [] and missing['tasks'][0]['session'] is None


def test_old_and_compact_streams_share_scans_and_encoding_and_keep_live_transitions():
    async def check():
        calls, encodes = [], []
        state = {'status': 'running'}

        def read():
            calls.append(1)
            return {'fetchedAt': str(len(calls)), **state}

        def compact(snapshot):
            encodes.append(1)
            return {**snapshot, 'encoding': 'compact'}

        updates = BoardUpdates(read, interval=0.01, projections={'compact': compact})
        old = updates.events()
        first = await anext(old)
        small = updates.events(projection='compact')
        small_first = await anext(small)
        second = updates.events(projection='compact')
        assert await anext(second) == small_first
        assert len(calls) == len(encodes) == 1
        assert 'encoding' not in first and 'compact' in small_first
        state['status'] = 'review'
        event = await asyncio.wait_for(anext(small), 1)
        while event.startswith(':'):
            event = await asyncio.wait_for(anext(small), 1)
        assert json.loads(event.split('data: ')[1])['status'] == 'review'
        assert 'review' in await anext(old)
        await old.aclose(); await small.aclose()
        assert updates.worker is not None
        await second.aclose()
        assert updates.worker is None and updates.latest is None and not updates.listeners

    asyncio.run(check())
