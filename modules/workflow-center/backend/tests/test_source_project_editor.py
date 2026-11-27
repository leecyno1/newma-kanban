import subprocess

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


@pytest.fixture(params=['codex', 'claude', 'opencode'])
def source_editor(tmp_path, request):
    root = tmp_path / 'original'
    other = tmp_path / 'other'
    for directory in (root, other):
        directory.mkdir()
        subprocess.run(['git', 'init', '-q', str(directory)], check=True)
        (directory / 'entry.ts').write_text('export const value = 1;\n')
    session = {'id': request.param + ':original', 'tool': request.param, 'title': '原生工程', 'cwd': str(root), 'status': 'idle'}

    class Catalog:
        def refresh(self):
            return {'sessions': [session.copy()]}

    class Gateway:
        async def create(self, *_args, **_kwargs):
            pytest.fail('File editing must not start an Agent')

    store = TaskStore()
    store.sync([session])
    task = store.list()[0]
    targets = {'original': {'workspace': root, 'editable': True, 'label': '原工程'},
               'other': {'workspace': other, 'editable': True, 'label': '其他工程'}}
    app = create_app(catalog=Catalog(), task_store=store, run_gateway=Gateway(), run_targets=targets,
                     attachment_root=tmp_path / 'attachments')
    with TestClient(app) as client:
        yield client, f"/api/local-sessions/tasks/{task['id']}", root, other, session, store, task, targets


def connect(client):
    client.headers['X-Local-Session-Token'] = client.get('/api/local-session-connection').json()['token']


def git(root, *args):
    return subprocess.run(['git', '-C', str(root), *args], check=True, capture_output=True).stdout.decode().strip()


def prepare_git(root):
    for key, value in {'user.name': 'Synthetic Author', 'user.email': 'test@example.invalid',
                       'commit.gpgSign': 'false', 'core.hooksPath': '/dev/null'}.items():
        git(root, 'config', key, value)


def test_source_git_explicit_index_and_commit_preserve_unstaged_work(source_editor):
    client, prefix, root, _, _, store, task, _ = source_editor
    prepare_git(root)
    assert client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'}).status_code == 401
    connect(client)
    listing = client.get(prefix + '/source-project-changes').json()
    assert listing['indexWritable'] is True and listing['commitsSupported'] is True
    patch = client.get(prefix + '/source-project-change', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    assert patch['indexAction'] == 'stage'
    payload = {'targetId': 'original', 'path': 'entry.ts', 'action': 'stage', 'expectedDiff': patch['diff'], 'confirm': True}
    assert client.post(prefix + '/source-project-index', json={**payload, 'confirm': False}).status_code == 422
    assert git(root, 'diff', '--cached') == ''
    assert client.post(prefix + '/source-project-index', json=payload).status_code == 200
    (root / 'entry.ts').write_text('UNSTAGED work\n')
    response = client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'})
    assert response.status_code == 200
    preview = response.json()
    assert preview['files'] == [{'path': 'entry.ts', 'status': 'A'}]
    assert '+export const value = 1;' in preview['diff'] and 'UNSTAGED' not in preview['diff']
    commit = {'targetId': 'original', 'expectedHead': preview['head'], 'expectedTree': preview['tree'],
              'expectedBranch': preview['branch'], 'message': 'Reviewed original project', 'confirm': True}
    assert client.post(prefix + '/source-project-commits', json={**commit, 'confirm': False}).status_code == 422
    assert client.post(prefix + '/project-commits', json=commit).status_code == 409
    response = client.post(prefix + '/source-project-commits', json=commit)
    assert response.status_code == 201 and response.json()['status'] == 'committed'
    assert git(root, 'show', 'HEAD:entry.ts') == 'export const value = 1;'
    assert (root / 'entry.ts').read_text() == 'UNSTAGED work\n'
    assert client.post(prefix + '/source-project-commits', json=commit).status_code == 409
    assert git(root, 'rev-list', '--count', 'HEAD') == '1' and store.runs(task['id']) == []


def test_source_git_rechecks_original_project_edit_permission_and_active_card(source_editor):
    client, prefix, root, other, session, store, task, targets = source_editor
    connect(client)
    index = {'targetId': 'original', 'path': 'entry.ts', 'action': 'stage', 'expectedDiff': 'stale', 'confirm': True}
    commit = {'targetId': 'original', 'expectedHead': None, 'expectedTree': 'a' * 40,
              'expectedBranch': 'refs/heads/main', 'message': 'Synthetic', 'confirm': True}
    for target in ('other',):
        assert client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': target}).status_code == 409
        for route, payload in [('/source-project-index', index), ('/source-project-commits', commit)]:
            assert client.post(prefix + route, json={**payload, 'targetId': target}).status_code == 409
    targets['original']['editable'] = False
    store.set_native_terminal_access(task['id'], store.get(task['id'])['revision'],
                                    {'sessionId': task['sessionId'], 'tool': task['tool'], 'nativeId': 'original',
                                     'workspace': str(root), 'targetId': 'original'})
    listing = client.get(prefix + '/source-project-changes').json()
    assert listing['indexWritable'] is False and listing['commitsSupported'] is False
    patch = client.get(prefix + '/source-project-change', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    assert patch['indexAction'] is None
    assert client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'}).status_code == 403
    for route, payload in [('/source-project-index', index), ('/source-project-commits', commit)]:
        assert client.post(prefix + route, json=payload).status_code == 403
    targets['original']['editable'] = True
    session['cwd'] = str(other)
    assert client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'}).status_code == 409
    for route, payload in [('/source-project-index', index), ('/source-project-commits', commit)]:
        assert client.post(prefix + route, json=payload).status_code == 409
    session['cwd'] = str(root)
    store.apply([{'id': task['id'], 'revision': store.get(task['id'])['revision']}], 'archive', [])
    listing = client.get(prefix + '/source-project-changes').json()
    assert listing['indexWritable'] is False and listing['commitsSupported'] is False
    assert client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'}).status_code == 409
    for route, payload in [('/source-project-index', index), ('/source-project-commits', commit)]:
        assert client.post(prefix + route, json=payload).status_code == 409
    assert (root / 'entry.ts').read_text() == (other / 'entry.ts').read_text() == 'export const value = 1;\n'


def test_source_git_rejects_changed_diff_and_index_before_commit(source_editor):
    client, prefix, root, _, _, store, task, _ = source_editor
    prepare_git(root)
    connect(client)
    patch = client.get(prefix + '/source-project-change', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    index = {'targetId': 'original', 'path': 'entry.ts', 'action': 'stage', 'expectedDiff': patch['diff'], 'confirm': True}
    (root / 'entry.ts').write_text('Changed by another tool\n')
    assert client.post(prefix + '/source-project-index', json=index).status_code == 409
    assert git(root, 'diff', '--cached') == ''
    git(root, 'add', 'entry.ts')
    preview = client.get(prefix + '/source-project-commit-preview', params={'expectedTargetId': 'original'}).json()
    (root / 'entry.ts').write_text('Newer staged work\n')
    git(root, 'add', 'entry.ts')
    commit = {'targetId': 'original', 'expectedHead': preview['head'], 'expectedTree': preview['tree'],
              'expectedBranch': preview['branch'], 'message': 'Stale preview', 'confirm': True}
    assert client.post(prefix + '/source-project-commits', json=commit).status_code == 409
    assert git(root, 'show', ':entry.ts') == 'Newer staged work'
    assert git(root, 'ls-files') == 'entry.ts' and store.runs(task['id']) == []


def test_original_editor_explicit_save_and_disk_conflict(source_editor):
    client, prefix, root, _, _, store, task, _ = source_editor
    query = {'expectedTargetId': 'original', 'path': 'entry.ts'}
    assert client.get(prefix + '/source-project-document', params=query).status_code == 401
    connect(client)
    reference = client.get(prefix + '/project-reference', params={'reference': 'entry.ts'}).json()
    assert reference['editable'] is False  # Default file preview remains read-only.
    assert reference['sourceEditable'] is True
    response = client.get(prefix + '/source-project-document', params=query)
    assert response.status_code == 200
    document = response.json()
    assert document['editable'] is True and document['targetId'] == 'original'
    payload = {key: document[key] for key in ('targetId', 'path', 'modified')}
    payload['text'] = 'export const value = 2;\n'
    assert client.put(prefix + '/source-project-document', json=payload).status_code == 422
    response = client.put(prefix + '/source-project-document', json={**payload, 'confirm': True})
    assert response.status_code == 200
    assert response.json()['text'] == (root / 'entry.ts').read_text() == payload['text']
    assert client.put(prefix + '/source-project-document', json={**payload, 'confirm': True}).status_code == 409
    assert store.runs(task['id']) == []
    # Existing managed-project/terminal routes are not granted to a source card.
    assert client.put(prefix + '/project-document', json={**payload, 'confirm': True}).status_code == 409
    assert client.post(prefix + '/project-document', json={'targetId': 'original', 'path': 'new.ts', 'confirm': True}).status_code == 409


def test_original_editor_revalidates_project_and_active_card(source_editor):
    client, prefix, root, other, session, store, task, _ = source_editor
    connect(client)
    document = client.get(prefix + '/source-project-document', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    payload = {**{key: document[key] for key in ('targetId', 'path', 'modified')}, 'text': 'NO', 'confirm': True}
    for route, query in [('/source-project-files', {'q': ''}), ('/source-project-search', {'q': 'value'}),
                         ('/source-project-document', {'path': 'entry.ts'})]:
        assert client.get(prefix + route, params={**query, 'expectedTargetId': 'other'}).status_code == 409
    assert client.put(prefix + '/source-project-document', json={**payload, 'targetId': 'other'}).status_code == 409
    session['cwd'] = str(other)
    assert client.put(prefix + '/source-project-document', json=payload).status_code == 409
    assert (root / 'entry.ts').read_text() == (other / 'entry.ts').read_text() == 'export const value = 1;\n'
    session['cwd'] = str(root)
    store.apply([{'id': task['id'], 'revision': store.get(task['id'])['revision']}], 'archive', [])
    assert client.get(prefix + '/source-project-document', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).status_code == 409
    assert client.put(prefix + '/source-project-document', json=payload).status_code == 409


def test_original_editor_does_not_inherit_cli_access_or_write_ignored_files(source_editor):
    client, prefix, root, _, _, store, task, targets = source_editor
    connect(client)
    document = client.get(prefix + '/source-project-document', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    payload = {**{key: document[key] for key in ('targetId', 'path', 'modified')}, 'text': 'NO', 'confirm': True}
    (root / '.gitignore').write_text('ignored.ts\n')
    (root / 'ignored.ts').write_text('KEEP')
    assert client.put(prefix + '/source-project-document', json={**payload, 'path': '../other/entry.ts'}).status_code == 422
    assert client.put(prefix + '/source-project-document', json={**payload, 'path': 'ignored.ts'}).status_code == 422
    targets['original']['editable'] = False
    access = {'sessionId': task['sessionId'], 'tool': task['tool'], 'nativeId': 'original',
              'workspace': str(root), 'targetId': 'original'}
    store.set_native_terminal_access(task['id'], store.get(task['id'])['revision'], access)
    reference = client.get(prefix + '/project-reference', params={'reference': 'entry.ts'}).json()
    assert reference['editable'] is False and not reference.get('sourceEditable')
    assert client.put(prefix + '/source-project-document', json=payload).status_code == 403
    assert store.get(task['id'])['nativeTerminalAccess'] == access
    assert (root / 'ignored.ts').read_text() == 'KEEP'


def test_original_editor_creates_and_renames_only_after_explicit_confirmation(source_editor):
    client, prefix, root, _, _, store, task, _ = source_editor
    create = {'targetId': 'original', 'path': 'new.ts', 'confirm': True}
    assert client.post(prefix + '/source-project-document', json=create).status_code == 401
    connect(client)
    reference = client.get(prefix + '/project-reference', params={'reference': 'entry.ts'}).json()
    assert reference['sourceFileOperations'] is True
    assert client.post(prefix + '/source-project-document', json={**create, 'confirm': False}).status_code == 422
    assert not (root / 'new.ts').exists()
    response = client.post(prefix + '/source-project-document', json=create)
    assert response.status_code == 201 and response.json()['text'] == ''
    document = response.json()
    assert client.post(prefix + '/source-project-document', json=create).status_code == 409
    rename = {**{key: document[key] for key in ('targetId', 'path', 'modified')}, 'destination': 'renamed.ts', 'confirm': True}
    assert client.post(prefix + '/source-project-document/rename', json={**rename, 'confirm': False}).status_code == 422
    (root / 'renamed.ts').write_text('existing')
    assert client.post(prefix + '/source-project-document/rename', json=rename).status_code == 409
    assert (root / 'renamed.ts').read_text() == 'existing' and (root / 'new.ts').exists()
    rename['destination'] = 'created.ts'
    response = client.post(prefix + '/source-project-document/rename', json=rename)
    assert response.status_code == 200 and response.json()['path'] == 'created.ts'
    assert not (root / 'new.ts').exists() and (root / 'created.ts').read_text() == ''
    assert client.post(prefix + '/project-document', json={**create, 'path': 'managed.ts'}).status_code == 409
    assert store.runs(task['id']) == []


def test_original_file_operations_recheck_project_permissions_versions_and_card(source_editor):
    client, prefix, root, other, session, store, task, targets = source_editor
    connect(client)
    document = client.get(prefix + '/source-project-document', params={'expectedTargetId': 'original', 'path': 'entry.ts'}).json()
    rename = {**{key: document[key] for key in ('targetId', 'path', 'modified')}, 'destination': 'moved.ts', 'confirm': True}
    create = {'targetId': 'original', 'path': 'created.ts', 'confirm': True}
    for route, payload in [('/source-project-document', create), ('/source-project-document/rename', rename)]:
        assert client.post(prefix + route, json={**payload, 'targetId': 'other'}).status_code == 409
        session['cwd'] = str(other)
        assert client.post(prefix + route, json=payload).status_code == 409
        session['cwd'] = str(root)
        targets['original']['editable'] = False
        assert client.post(prefix + route, json=payload).status_code == 403
        targets['original']['editable'] = True
    (root / 'entry.ts').write_text('changed by CLI\n')
    assert client.post(prefix + '/source-project-document/rename', json=rename).status_code == 409
    assert client.post(prefix + '/source-project-document', json={**create, 'path': '../other/created.ts'}).status_code == 422
    store.apply([{'id': task['id'], 'revision': store.get(task['id'])['revision']}], 'archive', [])
    for route, payload in [('/source-project-document', create), ('/source-project-document/rename', rename)]:
        assert client.post(prefix + route, json=payload).status_code == 409
    assert not (root / 'created.ts').exists() and not (root / 'moved.ts').exists() and not (other / 'created.ts').exists()
    assert (root / 'entry.ts').read_text() == 'changed by CLI\n' and store.runs(task['id']) == []
