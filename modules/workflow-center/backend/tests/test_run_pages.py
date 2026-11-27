import asyncio

import pytest

from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.history import search_history


def fixture():
    store = TaskStore()
    task = store.create({'title': 'Synthetic pagination', 'description': ''}, 'history-page-task')
    for i in range(65):
        row = store.get(task['id'])
        run, _ = store.reserve_run(row['id'], {'requestId': f'page-run-{i}', 'revision': row['revision'],
            'targetId': 'old-project' if i == 0 else 'current-project', 'adapter': 'claude-native' if i == 0 else 'codex-native', 'model': 'synthetic'})
        store.update_run(run['id'], status='completed', startedAt='same-time', answer=f'visible-{i}' + ' content' * 100,
                         nativeThreadId='original-thread' if i == 0 else None)
    return store, task


def test_owned_codex_threads_are_scoped_to_the_profile_that_started_them():
    store = TaskStore()
    task = store.create({"title": "profile isolation"}, "profile-task")
    legacy, _ = store.reserve_run(task["id"], {"requestId": "legacy-run", "revision": 1, "targetId": "p", "adapter": "codex-native"})
    store.update_run(legacy["id"], status="completed", nativeThreadId="legacy-thread")
    assert ("codex", "legacy-thread") in store.owned_native_threads("default")
    assert ("codex", "legacy-thread") not in store.owned_native_threads("profile-a")
    revision = store.get(task["id"])["revision"]
    custom, _ = store.reserve_run(task["id"], {"requestId": "custom-run", "revision": revision, "targetId": "p", "adapter": "codex-native"}, codex_profile="profile-a")
    store.update_run(custom["id"], status="completed", nativeThreadId="custom-thread")
    assert store.run("custom-run")["codexProfile"] == "profile-a"
    assert ("codex", "custom-thread") in store.owned_native_threads("profile-a")
    assert ("codex", "custom-thread") not in store.owned_native_threads("default")
    store.close()


def test_keyset_pages_cover_tied_timestamps_without_duplicates_and_keep_old_scopes():
    store, task = fixture()
    latest = store.run_page(task['id'])
    assert len(latest['runs']) == 20 and latest['totalRuns'] == 65
    assert latest['continuations'] == [{'adapter': 'claude-native', 'targetId': 'old-project'}]
    ids, page = [], latest
    while True:
        ids += [run['id'] for run in page['runs']]
        if not page['nextCursor']:
            break
        page = store.run_page(task['id'], before=page['nextCursor'])
    assert ids == [f'page-run-{i}' for i in range(64, -1, -1)]
    assert len(store.runs(task['id'])) == 65  # Internal recovery remains unpaged.
    assert store.owned_native_threads() == {('claude', 'original-thread')}
    row = store.get(task['id'])
    store.reserve_run(row['id'], {'requestId': 'new-while-reading', 'revision': row['revision'], 'targetId': 'sample', 'adapter': 'codex-native', 'model': ''})
    older = store.run_page(task['id'], before=latest['nextCursor'])
    assert older['runs'][0]['id'] == 'page-run-44'
    assert older['totalRuns'] == 66
    store.close()


def test_http_pages_and_direct_lookup_are_scoped_authenticated_and_readable_without_gateway():
    store, task = fixture()
    other = store.create({'title': 'Other'}, 'other-page-task')
    row = store.get(task['id'])
    store.apply([{'id': row['id'], 'revision': row['revision']}], 'archive')
    with TestClient(create_app(task_store=store)) as client:
        url = f'/api/local-sessions/tasks/{task["id"]}/runs'
        assert client.get(url).status_code == 401
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        data = client.get(url).json()
        assert len(data['runs']) == 20
        assert client.get(url + '/page-run-0').json()['answer'].startswith('visible-0')
        assert client.get(url.replace(task['id'], other['id']) + '/page-run-0').status_code == 404
        assert client.get(url.replace(task['id'], other['id']), params={'before': data['nextCursor']}).status_code == 422
        assert client.get(url, params={'limit': 101}).status_code == 422
        assert len(client.get(url, params={'limit': 5, 'before': data['nextCursor']}).json()['runs']) == 5
        assert client.get(url, headers={'Origin': 'https://untrusted.test'}).status_code == 403
        assert store.get(task['id'])['disposition'] == 'archive'
        assert len(store.runs(task['id'])) == 65
    store.close()


def test_search_reads_bounded_batches_but_reaches_deep_history(monkeypatch):
    store, task = fixture()
    def no_full_materialization(*_):
        raise AssertionError('Search must use bounded pages')
    monkeypatch.setattr(store, 'runs', no_full_materialization)
    pages, original = [], store.run_page
    def observed(*args, **kwargs):
        page = original(*args, **kwargs)
        pages.append(len(page['runs']))
        return page
    monkeypatch.setattr(store, 'run_page', observed)
    result = asyncio.run(search_history(store, None, task['id'], 'visible-0'))
    assert result['matches'][0]['runId'] == 'page-run-0'
    assert result['scannedRuns'] == result['totalRuns'] == 65
    assert pages == [50, 15]
    store.close()


def test_incremental_search_http_pages_are_scoped_and_preserve_legacy_search():
    store, task = fixture()
    other = store.create({'title': 'Other'}, 'other-search-task')
    row = store.get(other['id'])
    foreign, _ = store.reserve_run(row['id'], {'requestId': 'other-search-run', 'revision': row['revision'],
        'targetId': 'sample', 'adapter': 'codex-native', 'model': 'synthetic'})
    with TestClient(create_app(task_store=store)) as client:
        path = f'/api/local-sessions/tasks/{task["id"]}/history'
        client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']
        page = client.get(path, params={'q': 'visible-', 'paged': 'true'}).json()
        assert page['scannedRuns'] == 8 and page['totalRuns'] == 65 and page['nextCursor'] == 'page-run-57'
        assert [m['runId'] for m in page['matches']] == [f'page-run-{i}' for i in range(64, 56, -1)]
        older = client.get(path, params={'q': 'visible-', 'paged': 'true', 'before': page['nextCursor']}).json()
        assert older['matches'][0]['runId'] == 'page-run-56' and older['scannedRuns'] == 8
        assert client.get(path, params={'q': 'visible-', 'paged': 'true', 'before': foreign['id']}).status_code == 422
        legacy = client.get(path, params={'q': 'visible-0'}).json()
        assert legacy['scannedRuns'] == 65 and legacy['matches'][0]['runId'] == 'page-run-0'
    store.close()


def test_search_reads_native_rounds_concurrently_with_bounded_fanout_and_stable_order():
    class Store:
        def run_page(self, *_args, **_kwargs):
            return {'runs': [{'id': str(i), 'gatewayTaskId': str(i), 'startedAt': '', 'answer': 'MATCH',
                              'request': {'adapter': 'codex-native'}} for i in range(12)], 'totalRuns': 12, 'nextCursor': None}

    class SlowGateway:
        def __init__(self):
            self.active = 0
            self.peak = 0
            self.enough = asyncio.Event()
            self.release = asyncio.Event()
        async def list_events(self, _id):
            self.active += 1
            self.peak = max(self.peak, self.active)
            if self.active >= 4:
                self.enough.set()
            try:
                await self.release.wait()
                return []
            finally:
                self.active -= 1

    async def exercise():
        gateway = SlowGateway()
        search = asyncio.create_task(search_history(Store(), gateway, 'task', 'MATCH'))
        try:
            await asyncio.wait_for(gateway.enough.wait(), 0.5)
            gateway.release.set()
            result = await search
            assert [hit['runId'] for hit in result['matches']] == [str(i) for i in range(12)]
            assert 4 <= gateway.peak <= 8 and gateway.active == 0
        finally:
            if not search.done():
                search.cancel()
                await asyncio.gather(search, return_exceptions=True)
    asyncio.run(exercise())


def test_cancelling_search_cancels_all_outstanding_event_reads():
    class Store:
        def run_page(self, *_args, **_kwargs):
            return {'runs': [{'id': str(i), 'gatewayTaskId': str(i), 'startedAt': '', 'answer': '',
                              'request': {'adapter': 'codex-native'}} for i in range(8)], 'totalRuns': 8, 'nextCursor': None}

    class WaitingGateway:
        def __init__(self):
            self.active = 0
            self.ready = asyncio.Event()
        async def list_events(self, _id):
            self.active += 1
            if self.active >= 4:
                self.ready.set()
            try:
                await asyncio.Event().wait()
            finally:
                self.active -= 1

    async def exercise():
        gateway = WaitingGateway()
        search = asyncio.create_task(search_history(Store(), gateway, 'task', 'MATCH'))
        try:
            await asyncio.wait_for(gateway.ready.wait(), 0.5)
            search.cancel()
            with pytest.raises(asyncio.CancelledError):
                await search
            assert gateway.active == 0
        finally:
            if not search.done():
                search.cancel()
                await asyncio.gather(search, return_exceptions=True)
    asyncio.run(exercise())


def test_search_keeps_original_order_and_fallback_when_one_parallel_read_fails():
    class Store:
        def run_page(self, *_args, **_kwargs):
            return {'runs': [{'id': str(i), 'gatewayTaskId': str(i), 'startedAt': '', 'answer': 'MATCH',
                              'request': {'adapter': 'codex-native'}} for i in range(4)], 'totalRuns': 4, 'nextCursor': None}
    class Gateway:
        async def list_events(self, task_id):
            await asyncio.sleep((3 - int(task_id)) * .005)
            if task_id == '2':
                raise RuntimeError('private detail')
            return []
    result = asyncio.run(search_history(Store(), Gateway(), 'task', 'MATCH'))
    assert [hit['runId'] for hit in result['matches']] == ['0', '1', '2', '3']
    assert result['unavailableRuns'] == 1 and result['scannedRuns'] == 4
    assert 'private detail' not in str(result)
