"""Business permission contract; the host keeps its own Gateway implementation."""
import json
import threading
from types import SimpleNamespace

import pytest

from newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes import AgentTerminals, NativeWorkspaceAccess
from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


class HostTerminal:
    supported = True

    def __init__(self):
        self.sessions = {}
        self.authorize = None

    def set_native_workspace_authorizer(self, authorize):
        self.authorize = authorize

    def list(self, scope):
        return []

    async def start_agent(self, *args, **kwargs):
        raise AssertionError("permission must not start an agent")


def test_observed_native_identity_blocks_a_second_controller_without_changing_card_permission():
    host = HostTerminal()
    host.agent_owned = lambda tool, native_id: (tool, native_id) == ("claude", "switched")
    catalog = SimpleNamespace(records={"claude:switched": {"card": {"tool": "claude", "nativeId": "switched"}}})
    store = TaskStore()
    access = AgentTerminals(host, catalog, store, {}, Replies(), threading.RLock())
    assert access.owned("claude:switched")
    assert not access.owned("claude:unverified")
    assert not host.sessions and host.authorize is None and store.list() == []
    store.close()


def test_native_workspace_access_survives_store_reopen_without_granting_another_card(tmp_path, monkeypatch):
    home, workspace = tmp_path / "home", tmp_path / "project"
    workspace.mkdir()
    folder = home / ".qoder/projects/synthetic"
    folder.mkdir(parents=True)
    history = folder / "source.jsonl"
    original = json.dumps({"type": "user", "sessionId": "original", "cwd": str(workspace), "entrypoint": "cli",
        "message": {"role": "user", "content": "Synthetic session"}})
    history.write_text(original)
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.agent_terminal_routes.executable", lambda *_: "/bin/true")
    catalog = Catalog(home, process_reader=lambda: [])
    store = TaskStore(tmp_path / "tasks.sqlite3")
    store.sync(catalog.refresh()["sessions"])
    task = store.list()[0]
    targets = {"original-project": {"workspace": str(workspace), "editable": False}}
    host = HostTerminal()
    access = AgentTerminals(host, catalog, store, targets, Replies(), threading.RLock(), allow_workspace_access=True)
    view = access.view(task["id"])
    approved = access.set_workspace_access(task["id"], NativeWorkspaceAccess(**view["authorization"], allow=True, confirm=True))
    assert approved["canStart"] and approved["terminal"] is None
    assert not host.sessions and targets["original-project"]["editable"] is False
    store.close()
    reopened = TaskStore(tmp_path / "tasks.sqlite3")
    host = HostTerminal()
    access = AgentTerminals(host, catalog, reopened, targets, Replies(), threading.RLock(), allow_workspace_access=True)
    view = access.view(task["id"])
    assert view["workspaceAccess"] == approved["workspaceAccess"]
    agent = {"tool": "qoder", "nativeId": "original"}
    scope = (task["id"], "original-project")
    assert host.authorize(scope, str(workspace.resolve()), agent)
    assert not host.authorize(("another-card", scope[1]), str(workspace.resolve()), agent)
    assert not host.authorize(scope, str(tmp_path.resolve()), agent)
    with pytest.raises(ValueError, match="卡片已变化"):
        access.set_workspace_access(task["id"], NativeWorkspaceAccess(**view["workspaceAccess"], allow=False, confirm=True).model_copy(update={"revision": 999}))
    revoked = access.set_workspace_access(task["id"], NativeWorkspaceAccess(**view["workspaceAccess"], allow=False, confirm=True))
    assert not revoked["canStart"] and revoked["authorization"]
    assert not host.authorize(scope, str(workspace.resolve()), agent)
    assert history.read_text() == original and not host.sessions
    reopened.close()
