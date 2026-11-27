import asyncio
import pytest
import importlib.util
from pathlib import Path
from types import SimpleNamespace

from vibe_visualization_api.agent_gateway.models import TaskEvent


def scoped_gateway(service, native=None):
    path = Path(__file__).resolve().parents[4] / "scripts/serve-kanban-local.py"
    spec = importlib.util.spec_from_file_location("kanban_assembly_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.ScopedGateway(service, native)


def test_native_revert_assembly_uses_owned_terminal_task_and_persisted_message_order():
    async def check():
        request = SimpleNamespace(adapter="opencode-native", module_id="module", input={"conversationId": "card"})

        class Service:
            status = "completed"
            events = [
                TaskEvent(task_id="task", sequence=1, type="progress", data={"kind": "thread", "threadId": "thread"}),
                TaskEvent(task_id="task", sequence=2, type="progress", data={"kind": "turn", "turnId": "first"}),
                TaskEvent(task_id="task", sequence=3, type="progress", data={"kind": "turn", "turnId": "supplement"}),
            ]

            async def get_scoped(self, task_id, **scope):
                assert scope == {"user_id": "kanban-local", "workspace_id": "kanban-local"}
                return SimpleNamespace(status=self.status, request=request)

            async def list_events(self, task_id):
                return self.events

        calls = []

        async def read(*args, **kwargs):
            calls.append((args, kwargs))
            return {"action": kwargs["action"] or "undo"}

        service = Service()
        gateway = scoped_gateway(service, {"opencode-native": SimpleNamespace(revert=SimpleNamespace(read=read))})
        messages = ["first", "supplement"]
        for card, module, boundary in [("other", "module", messages), ("card", "other", messages),
                                       ("card", "module", messages[::-1]), ("card", "module", messages[:1])]:
            with pytest.raises(ValueError):
                await gateway.native_revert("task", card, module, boundary)
        for status in ["queued", "running", "unconfirmed"]:
            service.status = status
            with pytest.raises((ValueError, RuntimeError)):
                await gateway.native_revert("task", "card", "module", messages)
        service.status = "completed"
        service.events.append(TaskEvent(task_id="task", sequence=4, type="progress", data={"kind": "thread", "threadId": "other"}))
        with pytest.raises(ValueError):
            await gateway.native_revert("task", "card", "module", messages)
        service.events.pop()
        request.adapter = "claude-native"
        with pytest.raises(ValueError):
            await gateway.native_revert("task", "card", "module", messages)
        request.adapter = "opencode-native"
        assert calls == []
        for status in ["completed", "failed", "cancelled"]:
            service.status = status
            assert await gateway.native_revert("task", "card", "module", messages, token="preview", action="redo") == {"action": "redo"}
        assert calls == [(("task", request, "thread", messages), {"token": "preview", "action": "redo"})] * 3
    asyncio.run(check())


def test_decision_attention_is_scoped_and_does_not_mix_uncertain_with_pending():
    async def check():
        class Service:
            status = "running"
            async def get_scoped(self, task_id, **scope):
                assert scope == {"user_id": "kanban-local", "workspace_id": "kanban-local"}
                return SimpleNamespace(status=self.status, request=SimpleNamespace(adapter="opencode-native"))
        class Native:
            calls = []
            def pending_approval_count(self, task_id):
                self.calls.append(task_id)
                return 0
            def unconfirmed_decision_count(self, task_id): return 2
        service, native = Service(), Native()
        gateway = scoped_gateway(service, {"opencode-native": native})
        with pytest.raises(RuntimeError): await gateway.decision_attention("foreign")
        assert native.calls == []
        gateway.started.add("owned")
        assert await gateway.decision_attention("owned") == {"pendingApprovals": 0, "unconfirmedDecisions": 2}
        service.status = "completed"
        assert await gateway.decision_attention("owned") == {"pendingApprovals": 0, "unconfirmedDecisions": 0}
        assert native.calls == ["owned"]
    asyncio.run(check())


def test_background_refresh_only_uses_owned_running_claude_process():
    async def check():
        class Service:
            status, adapter = "running", "claude-native"
            async def get_scoped(self, task_id, **scope):
                assert scope == {"user_id": "kanban-local", "workspace_id": "kanban-local"}
                return SimpleNamespace(status=self.status, request=SimpleNamespace(adapter=self.adapter))
        class Native:
            calls = []
            async def refresh_background_tasks(self, task_id):
                self.calls.append(task_id)
                return {"status": "observed", "taskCount": 0}
        service, native = Service(), Native()
        gateway = scoped_gateway(service, {"claude-native": native})
        with pytest.raises(RuntimeError): await gateway.refresh_background_tasks("old-process")
        gateway.started.add("owned")
        assert await gateway.refresh_background_tasks("owned") == {"status": "observed", "taskCount": 0}
        service.status = "completed"
        with pytest.raises(ValueError): await gateway.refresh_background_tasks("owned")
        service.status, service.adapter = "running", "codex-native"
        with pytest.raises(ValueError): await gateway.refresh_background_tasks("owned")
        assert native.calls == ["owned"]
    asyncio.run(check())


def test_codex_child_steer_requires_owned_live_task_and_proven_child():
    async def check():
        class Service:
            status = "running"
            card = "card"
            events = [TaskEvent(task_id="task", sequence=1, type="progress", data={"kind": "thread", "threadId": "parent"}),
                      TaskEvent(task_id="task", sequence=2, type="progress", data={"kind": "tool", "itemId": "item", "collabChildIds": ["child"]})]
            async def get_scoped(self, task_id, **scope):
                assert scope == {"user_id": "kanban-local", "workspace_id": "kanban-local"}
                return SimpleNamespace(status=self.status, request=SimpleNamespace(adapter="codex-native", module_id="module", input={"conversationId": self.card}))
            async def list_events_page(self, task_id, after, limit):
                return [event for event in self.events if event.sequence > after][:limit]
        class Native:
            calls = []
            async def steer_child(self, *args):
                self.calls.append(args)
                return {"status": "delivered", "turnId": "turn"}
        service, native = Service(), Native()
        gateway = scoped_gateway(service, {"codex-native": native})
        args = ("task", "card", "module", "parent", "item", "child", "turn", "request-123", "补充")
        with pytest.raises(RuntimeError):
            await gateway.steer_codex_child(*args)
        gateway.started.add("task")
        for changed in [("other-card", "parent", "item", "child"), ("card", "other-parent", "item", "child"),
                        ("card", "parent", "other-item", "child"), ("card", "parent", "item", "other-child")]:
            with pytest.raises(ValueError):
                await gateway.steer_codex_child("task", changed[0], "module", *changed[1:], "turn", "request-123", "补充")
        service.events[1].sequence = 3
        with pytest.raises(ValueError, match="不连续"):
            await gateway.steer_codex_child(*args)
        service.events[1].sequence = 2
        service.status = "completed"
        with pytest.raises(ValueError):
            await gateway.steer_codex_child(*args)
        assert native.calls == []
        service.status = "running"
        assert await gateway.steer_codex_child(*args) == {"status": "delivered", "turnId": "turn"}
        assert native.calls == [("task", "module", "parent", "child", "turn", "request-123", "补充")]
    asyncio.run(check())


@pytest.mark.parametrize("change", ["finished", "card", "module"])
def test_codex_child_steer_rechecks_owner_after_reading_events(change):
    async def check():
        class Service:
            reads = 0
            async def get_scoped(self, task_id, **scope):
                self.reads += 1
                changed = self.reads > 1
                return SimpleNamespace(
                    status="completed" if changed and change == "finished" else "running",
                    request=SimpleNamespace(adapter="codex-native", module_id="other" if changed and change == "module" else "module",
                                            input={"conversationId": "other" if changed and change == "card" else "card"}))
            async def list_events_page(self, task_id, after, limit):
                return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "thread", "threadId": "parent"}),
                        TaskEvent(task_id=task_id, sequence=2, type="progress", data={"kind": "tool", "itemId": "item", "collabChildIds": ["child"]})]
        class Native:
            async def steer_child(self, *args): pytest.fail("must not send after ownership or status changes")
        gateway = scoped_gateway(Service(), {"codex-native": Native()})
        gateway.started.add("task")
        with pytest.raises(ValueError):
            await gateway.steer_codex_child("task", "card", "module", "parent", "item", "child", "turn", "request-123", "补充")
    asyncio.run(check())


def test_codex_child_read_only_verification_requires_contiguous_owned_events():
    async def check():
        class Service:
            events = [TaskEvent(task_id="task", sequence=1, type="progress", data={"kind": "thread", "threadId": "parent"}),
                      TaskEvent(task_id="task", sequence=2, type="progress", data={"kind": "tool", "itemId": "item", "collabChildIds": ["child"]})]
            async def get_scoped(self, task_id, **scope):
                return SimpleNamespace(status="completed", request=SimpleNamespace(adapter="codex-native", module_id="module", input={"conversationId": "card"}))
            async def list_events_page(self, task_id, after, limit):
                return [event for event in self.events if event.sequence > after][:limit]
        service = Service()
        gateway = scoped_gateway(service, {"codex-native": object()})
        assert await gateway.verify_codex_child("task", "card", "module", "parent", "item", "child") is None
        with pytest.raises(ValueError): await gateway.verify_codex_child("task", "card", "module", "parent", "item", "foreign")
        service.events[1].sequence = 3
        with pytest.raises(ValueError): await gateway.verify_codex_child("task", "card", "module", "parent", "item", "child")
    asyncio.run(check())


def test_codex_child_read_only_verification_rejects_running_gateway():
    async def check():
        class Service:
            async def get_scoped(self, task_id, **scope):
                return SimpleNamespace(status="running", request=SimpleNamespace(adapter="codex-native", module_id="module", input={"conversationId": "card"}))
            async def list_events_page(self, task_id, after, limit):
                return [TaskEvent(task_id=task_id, sequence=1, type="progress", data={"kind": "thread", "threadId": "parent"}),
                        TaskEvent(task_id=task_id, sequence=2, type="progress", data={"kind": "tool", "itemId": "item", "collabChildIds": ["child"]})]
        gateway = scoped_gateway(Service(), {"codex-native": object()}); gateway.started.add("task")
        with pytest.raises(ValueError):
            await gateway.verify_codex_child("task", "card", "module", "parent", "item", "child")
    asyncio.run(check())


def test_live_event_gap_is_replayed_without_losing_text_deltas():
    async def check():
        class Service:
            reads = 0
            unsubscribed = False
            async def get_scoped(self, task_id, **scope):
                return SimpleNamespace(status="completed")
            async def subscribe(self, task_id):
                queue = asyncio.Queue()
                queue.put_nowait(TaskEvent(task_id=task_id, sequence=3, type="completed"))
                return queue
            async def list_events(self, task_id, after):
                self.reads += 1
                if self.reads == 1:
                    return []  # Simulate two events arriving after initial replay.
                return [TaskEvent(task_id=task_id, sequence=2, type="progress", data={"kind": "text-delta", "delta": "not-lost"}),
                        TaskEvent(task_id=task_id, sequence=3, type="completed")]
            async def unsubscribe(self, task_id, queue):
                self.unsubscribed = True
        service = Service()
        received = [e async for e in scoped_gateway(service).watch_events("owned", after=1)]
        assert [e.sequence for e in received] == [2, 3]
        assert service.unsubscribed and service.reads == 2
    asyncio.run(check())


def test_live_gap_catchup_uses_bounded_pages_and_keeps_every_event():
    async def check():
        class Service:
            calls = []
            async def get_scoped(self, task_id, **scope): return SimpleNamespace(status="completed")
            async def subscribe(self, task_id):
                queue = asyncio.Queue()
                queue.put_nowait(TaskEvent(task_id=task_id, sequence=140, type="completed"))
                return queue
            async def list_events(self, *_): raise AssertionError("unbounded history read")
            async def list_events_page(self, task_id, after, limit):
                self.calls.append((after, limit))
                if len(self.calls) == 1: return []
                return [TaskEvent(task_id=task_id, sequence=i, type="completed" if i == 140 else "progress")
                        for i in range(after + 1, min(140, after + limit) + 1)]
            async def unsubscribe(self, task_id, queue): pass
        service = Service()
        received = [event async for event in scoped_gateway(service).watch_events("owned")]
        assert [event.sequence for event in received] == list(range(1, 141))
        assert len(service.calls) >= 4 and all(limit <= 64 for _, limit in service.calls)
    asyncio.run(check())


def test_unknown_native_interrupt_does_not_publish_optimistic_cancel():
    async def check():
        class Service:
            cancelled = False
            async def get_scoped(self, task_id, **scope):
                return SimpleNamespace(status="running", request=SimpleNamespace(adapter="codex-native"))
            async def cancel(self, task_id):
                self.cancelled = True
        class Native:
            async def cancel(self, task_id):
                raise TimeoutError("unknown native interrupt")
        service = Service()
        gateway = scoped_gateway(service, {"codex-native": Native()})
        gateway.started.add("owned")
        try:
            await gateway.cancel("owned")
            assert False
        except TimeoutError:
            pass
        assert not service.cancelled
    asyncio.run(check())


@pytest.mark.parametrize("adapter", ["codex-native", "claude-native", "qoder-native", "hermes-native"])
def test_acknowledged_native_interrupt_waits_for_actual_gateway_terminal(adapter, monkeypatch):
    async def check():
        class Service:
            cancelled = False
            async def get_scoped(self, task_id, **scope):
                return SimpleNamespace(status="running", request=SimpleNamespace(adapter=adapter))
            async def cancel(self, task_id):
                self.cancelled = True
                return SimpleNamespace(status="cancelled")
        class Native:
            async def cancel(self, task_id): pass
        async def immediate(_): pass
        monkeypatch.setattr(asyncio, "sleep", immediate)
        service = Service()
        gateway = scoped_gateway(service, {adapter: Native()}); gateway.started.add("owned")
        with pytest.raises(ValueError, match="待核验"):
            await gateway.cancel("owned")
        assert not service.cancelled
    asyncio.run(check())


def test_native_stop_returns_actual_late_failed_terminal_without_optimistic_cancel(monkeypatch):
    async def check():
        class Service:
            calls = 0
            cancelled = False
            async def get_scoped(self, task_id, **scope):
                self.calls += 1
                return SimpleNamespace(status="failed" if self.calls >= 4 else "running", request=SimpleNamespace(adapter="qoder-native"))
            async def cancel(self, task_id):
                self.cancelled = True
                return SimpleNamespace(status="cancelled")
        class Native:
            async def cancel(self, task_id): pass
        async def immediate(_): pass
        monkeypatch.setattr(asyncio, "sleep", immediate)
        service = Service()
        gateway = scoped_gateway(service, {"qoder-native": Native()}); gateway.started.add("owned")
        assert (await gateway.cancel("owned")).status == "failed"
        assert not service.cancelled
    asyncio.run(check())


def test_single_child_stop_requires_owned_live_native_task():
    async def check():
        calls = []
        class Service:
            status = "running"
            async def get_scoped(self, task_id, **scope):
                assert scope == {"user_id": "kanban-local", "workspace_id": "kanban-local"}
                return SimpleNamespace(status=self.status, request=SimpleNamespace(adapter="claude-native"))
        class Native:
            async def stop_subtask(self, task_id, subtask_id):
                calls.append((task_id, subtask_id))
                return {"subtaskId": subtask_id, "status": "requested"}
        service = Service()
        gateway = scoped_gateway(service, {"claude-native": Native()})
        with pytest.raises(RuntimeError):
            await gateway.stop_subtask("old-process", "child")
        gateway.started.add("owned")
        assert await gateway.stop_subtask("owned", "child") == {"subtaskId": "child", "status": "requested"}
        service.status = "completed"
        with pytest.raises(ValueError):
            await gateway.stop_subtask("owned", "child")
        assert calls == [("owned", "child")]
    asyncio.run(check())


def test_gateway_shutdown_closes_owned_persistent_connections():
    async def check():
        calls = []
        class Service:
            async def shutdown(self, *, cancel_task=None):
                calls.append('service')
        class Native:
            async def close(self):
                calls.append('native')
        native = Native()
        gateway = scoped_gateway(Service(), {'hermes-native': native, 'alias': native})
        await gateway.close()
        assert calls == ['service', 'native']
    asyncio.run(check())


@pytest.mark.parametrize('adapter_id', ['openclaw-native', 'claude-native', 'opencode-native', 'codex-native'])
def test_native_readback_checks_gateway_task_owner_card_and_project(adapter_id):
    async def check():
        calls = []
        request = SimpleNamespace(adapter=adapter_id, module_id='project-a', input={'conversationId': 'card-a'})
        class Service:
            async def get_scoped(self, task_id, **scope):
                assert scope == {'user_id': 'kanban-local', 'workspace_id': 'kanban-local'}
                return SimpleNamespace(request=request)
        class Native:
            async def inspect_unconfirmed(self, task_id, owned_request):
                calls.append((task_id, owned_request))
                return {'status': 'unconfirmed', 'candidate': None}
        gateway = scoped_gateway(Service(), {adapter_id: Native()})
        with pytest.raises(ValueError): await gateway.inspect_unconfirmed('run-a', 'card-b', 'project-a')
        with pytest.raises(ValueError): await gateway.inspect_unconfirmed('run-a', 'card-a', 'project-b')
        request.adapter = 'unsupported-native'
        with pytest.raises(ValueError): await gateway.inspect_unconfirmed('run-a', 'card-a', 'project-a')
        request.adapter = adapter_id
        assert (await gateway.inspect_unconfirmed('run-a', 'card-a', 'project-a'))['status'] == 'unconfirmed'
        assert calls == [('run-a', request)]
    asyncio.run(check())


@pytest.mark.parametrize('outcome', ['uncertain', 'timeout', 'cancelled', 'completed'])
@pytest.mark.parametrize('adapter_id', ['codex-native', 'claude-native', 'qoder-native', 'hermes-native', 'openclaw-native', 'opencode-native'])
def test_shutdown_preserves_native_outcome_and_recovers_unknown_board_run(tmp_path, outcome, adapter_id):
    from vibe_visualization_api.agent_gateway.event_bus import TaskEventBus
    from vibe_visualization_api.agent_gateway.models import AdapterEvent
    from vibe_visualization_api.agent_gateway.registry import AgentAdapterRegistry
    from vibe_visualization_api.agent_gateway.service import AgentTaskService
    from vibe_visualization_api.agent_gateway.store import TaskStore as GatewayStore
    from newma_workflow.workflow_runtime.local_sessions.runs import BoardRuns
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore as BoardStore

    class Native:
        id = adapter_id
        def __init__(self):
            self.started, self.stopped, self.submissions = asyncio.Event(), asyncio.Event(), 0
        async def run(self, task_id, request):
            self.submissions += 1
            self.started.set()
            yield AdapterEvent(type='progress', data={'kind': 'thread', 'threadId': 'test-thread'})
            await self.stopped.wait()
            yield AdapterEvent(type=outcome, data={'answer': 'synthetic' if outcome == 'completed' else ''})
        async def cancel(self, task_id):
            if outcome == 'uncertain': raise ValueError('原生停止未确认')
            if outcome == 'timeout': await asyncio.Event().wait()
            self.stopped.set()
        async def close(self): pass

    async def check():
        native = Native()
        gateway_store = GatewayStore(tmp_path / 'gateway.db')
        service = AgentTaskService(gateway_store, TaskEventBus(), AgentAdapterRegistry([native], native.id))
        gateway = scoped_gateway(service, {native.id: native})
        if outcome == 'timeout': gateway.shutdown_timeout = .05
        board_store = BoardStore(tmp_path / 'board.db')
        task = board_store.create({'title': 'synthetic'}, 'test-card')
        targets = {'sample': {'label': 'synthetic', 'moduleId': 'test', 'workspace': str(tmp_path)}}
        adapters = [{'id': native.id, 'conversation': True, 'models': []}]
        runs = BoardRuns(board_store, gateway, targets, adapters, poll_seconds=.01)
        await runs.start(task['id'], {'requestId': 'test-run-123', 'revision': task['revision'], 'targetId': 'sample',
                                      'adapter': native.id, 'model': '', 'text': 'synthetic'})
        await asyncio.wait_for(native.started.wait(), 2)
        while not board_store.run('test-run-123')['gatewayTaskId']: await asyncio.sleep(.01)
        gateway_id = board_store.run('test-run-123')['gatewayTaskId']
        await runs.close()
        await asyncio.wait_for(gateway.close(), 1 if outcome == 'timeout' else 5)
        recorded = await service.get(gateway_id)
        if outcome in {'uncertain', 'timeout'}:
            assert recorded.status in {'queued', 'running'}
            assert not any(event.type == 'cancelled' for event in await service.list_events(gateway_id))
        else:
            assert recorded.status == outcome
        restarted = AgentTaskService(gateway_store, TaskEventBus(), AgentAdapterRegistry([native], native.id))
        recovered_gateway = scoped_gateway(restarted, {native.id: native})
        recovered = BoardRuns(board_store, recovered_gateway, targets, adapters, poll_seconds=.01)
        await recovered.recover()
        expected = 'unconfirmed' if outcome in {'uncertain', 'timeout'} else outcome
        for _ in range(100):
            if board_store.run('test-run-123')['status'] == expected: break
            await asyncio.sleep(.01)
        assert board_store.run('test-run-123')['status'] == expected
        assert native.submissions == 1
        await recovered.close(); await recovered_gateway.close()
        board_store.close()
    asyncio.run(check())


def test_shutdown_keeps_non_native_cancellation_behavior(tmp_path):
    from vibe_visualization_api.agent_gateway.event_bus import TaskEventBus
    from vibe_visualization_api.agent_gateway.models import AgentTaskCreate, AdapterEvent
    from vibe_visualization_api.agent_gateway.registry import AgentAdapterRegistry
    from vibe_visualization_api.agent_gateway.service import AgentTaskService
    from vibe_visualization_api.agent_gateway.store import TaskStore

    class Ordinary:
        id = 'plain-cli'
        def __init__(self): self.started = asyncio.Event(); self.cancelled = False
        async def run(self, task_id, request):
            self.started.set()
            await asyncio.Event().wait()
            yield AdapterEvent(type='completed')
        async def cancel(self, task_id): self.cancelled = True

    async def check():
        adapter = Ordinary()
        service = AgentTaskService(TaskStore(tmp_path / 'gateway.db'), TaskEventBus(), AgentAdapterRegistry([adapter], adapter.id))
        gateway = scoped_gateway(service)
        task = await gateway.create(AgentTaskCreate(user_id='kanban-local', module_id='test', capability='module.analyze',
            adapter=adapter.id, prompt='synthetic'), workspace_id='kanban-local')
        await asyncio.wait_for(adapter.started.wait(), 2)
        await gateway.close()
        assert (await service.get(task.id)).status == 'cancelled'
        assert adapter.cancelled
    asyncio.run(check())


def test_hermes_candidate_declares_only_supported_capabilities(tmp_path):
    import json
    from vibe_visualization_api.agent_gateway.conversation_store import AgentConversationStore
    from vibe_visualization_api.kanban_settings import KanbanSettings as Settings

    path = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    spec = importlib.util.spec_from_file_location('kanban_assembly_candidate_test', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    source = tmp_path / 'hermes'
    (source / 'venv/bin').mkdir(parents=True)
    (source / 'venv/bin/python').touch()
    home = tmp_path / 'home'
    home.mkdir()
    (home / 'config.yaml').write_text(json.dumps({'model': {'provider': 'custom:test', 'default': 'fixture'},
        'providers': {'test': {'base_url': 'https://example.test/v1', 'key_env': 'FIXTURE_API_KEY'}}}))
    (home / '.env').write_text('FIXTURE_API_KEY=synthetic\n')
    profiles = tmp_path / 'profiles'
    profiles.mkdir()
    settings = Settings(_env_file=None, database_path=tmp_path / 'gateway.db', workspace_root=tmp_path)
    adapter, choice = module.build_hermes_candidate(settings, AgentConversationStore(settings.database_path),
                                                    source, home, profiles, {})
    assert adapter.id == choice['id'] == 'hermes-native'
    assert choice['conversation'] and choice['streaming']
    assert choice['attachments'] is False and choice['editing'] is False and choice['mcp'] is False
    assert choice['models'] == [{'id': 'custom:test:fixture', 'label': 'fixture（当前配置）'}]


def test_hermes_candidate_edit_requires_explicit_workspaces(tmp_path, monkeypatch):
    import json
    from vibe_visualization_api.agent_gateway.conversation_store import AgentConversationStore
    from vibe_visualization_api.kanban_settings import KanbanSettings as Settings
    path = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    spec = importlib.util.spec_from_file_location('kanban_hermes_edit_test', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    calls = []
    def factory(*args, **kwargs):
        calls.append(kwargs.get('enable_file_tools', False))
        return object()
    monkeypatch.setattr(module, 'HermesIsolatedFactory', factory)
    (tmp_path / 'config.yaml').write_text(json.dumps({'model': {'provider': 'custom:test', 'default': 'fixture'},
        'providers': {'test': {'base_url': 'https://example.test/v1', 'key_env': 'FIXTURE_API_KEY'}}}))
    settings = Settings(_env_file=None, database_path=tmp_path / 'gateway.db', workspace_root=tmp_path)
    adapter, choice = module.build_hermes_candidate(settings, AgentConversationStore(settings.database_path),
        tmp_path, tmp_path, tmp_path, {}, editable_workspaces=[tmp_path])
    assert choice['editing'] is True and adapter.editable_workspaces == {tmp_path.resolve()}
    assert calls == [False, True]


def test_hermes_mode_switch_uses_shared_ownership_and_is_opt_in(tmp_path, monkeypatch):
    import json
    from vibe_visualization_api.agent_gateway.conversation_store import AgentConversationStore
    from vibe_visualization_api.kanban_settings import KanbanSettings as Settings
    path = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    spec = importlib.util.spec_from_file_location('kanban_hermes_switch_test', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    calls = []
    class Factory:
        def __init__(self, *args, **kwargs): calls.append(kwargs)
        def create_owned(self, *args): pass
    monkeypatch.setattr(module, 'HermesIsolatedFactory', Factory)
    (tmp_path / 'config.yaml').write_text(json.dumps({'model': {'provider': 'custom:test', 'default': 'fixture'},
        'providers': {'test': {'base_url': 'https://example.test/v1', 'key_env': 'FIXTURE_API_KEY'}}}))
    settings = Settings(_env_file=None, database_path=tmp_path / 'gateway.db', workspace_root=tmp_path)
    adapter, choice = module.build_hermes_candidate(settings, AgentConversationStore(settings.database_path),
        tmp_path, tmp_path, tmp_path, {}, editable_workspaces=[tmp_path], enable_mode_switch=True)
    assert choice['sessionModeSwitch'] is True and adapter.enable_mode_switch
    assert calls[0]['profiles'] is calls[1]['profiles']


def test_hermes_mode_switch_requires_edit_switch(tmp_path):
    import subprocess, sys
    script = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    args = [sys.executable, str(script), '--workflow-root', str(tmp_path), '--frontend-dist', str(tmp_path),
            '--tasks-path', str(tmp_path / 'tasks.db'), '--receipts-path', str(tmp_path / 'receipts.db'),
            '--gateway-path', str(tmp_path / 'gateway.db'), '--targets', str(tmp_path / 'targets.json'),
            '--enable-hermes-mode-switch']
    result = subprocess.run(args, text=True, capture_output=True, timeout=10)
    assert result.returncode == 2 and 'Hermes模式切换需要' in result.stderr


@pytest.mark.parametrize('flags', [[], ['--enable-native-hermes'], ['--enable-native-edits']])
def test_hermes_edit_switch_requires_explicit_native_and_edit_flags(tmp_path, flags):
    import subprocess, sys
    script = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    args = [sys.executable, str(script), '--workflow-root', str(tmp_path), '--frontend-dist', str(tmp_path),
            '--tasks-path', str(tmp_path / 'tasks.db'), '--receipts-path', str(tmp_path / 'receipts.db'),
            '--gateway-path', str(tmp_path / 'gateway.db'), '--targets', str(tmp_path / 'targets.json'),
            '--hermes-source-root', str(tmp_path), '--enable-hermes-edits', *flags]
    result = subprocess.run(args, text=True, capture_output=True, timeout=10)
    assert result.returncode == 2 and 'Hermes实验编辑需要同时启用' in result.stderr


def test_qoder_candidate_declares_only_supported_capabilities(tmp_path):
    from vibe_visualization_api.agent_gateway.conversation_store import AgentConversationStore
    from vibe_visualization_api.kanban_settings import KanbanSettings as Settings
    path = Path(__file__).resolve().parents[4] / 'scripts/serve-kanban-local.py'
    spec = importlib.util.spec_from_file_location('kanban_qoder_assembly_test', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    profiles, auth = tmp_path / 'profiles', tmp_path / 'auth'
    profiles.mkdir(); auth.mkdir()
    settings = Settings(_env_file=None, database_path=tmp_path / 'gateway.db', workspace_root=tmp_path)
    adapter, choice = module.build_qoder_candidate(settings, AgentConversationStore(settings.database_path),
                                                   profiles, auth, [{'id': 'model-a', 'label': 'Model A'}])
    assert adapter.id == choice['id'] == 'qoder-native'
    assert choice['conversation'] and choice['streaming']
    assert choice['attachments'] is False and choice['editing'] is False and choice['mcp'] is False
    assert choice['models'][0]['id'] == 'model-a'
