import asyncio
import threading
import time
from datetime import UTC, datetime, timedelta

import pytest
import httpx


def test_unknown_outcome_stops_other_ready_nodes_before_dispatch(tmp_path):
    from newma_workflow.workflow_control.models import WorkflowRunCreate, WorkflowTemplateCreate
    from newma_workflow.workflow_control.service import WorkflowControlService
    from newma_workflow.workflow_runtime.adapters import NodeExecutionResult
    from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine

    calls = []

    class Adapter:
        id = "unknown_stops_dispatch"
        def execute(self, context, parameters):
            calls.append(context.node["id"])
            if len(calls) == 1:
                raise TimeoutError("external operation may continue")
            return NodeExecutionResult(output={})

    control = WorkflowControlService(tmp_path / "workflow.db")
    engine = WorkflowRuntimeEngine(tmp_path / "workflow.db", control)
    engine.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="owner")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[
            {"id": "first", "name": "first", "roleKey": "owner", "executorId": Adapter.id},
            {"id": "second", "name": "second", "roleKey": "owner", "executorId": Adapter.id},
        ]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="unknown-stops", input_payload={}, dispatch=False)
    result = engine.tick(organization_id="org", execution_id=execution["id"])
    assert result["status"] == "paused"
    assert len(calls) == 1
    assert engine.repository.lease_next_ready_job(
        organization_id="org", execution_id=execution["id"], worker_id="late-worker",
        timestamp=datetime.now(UTC).isoformat(), lease_expires_at=(datetime.now(UTC) + timedelta(seconds=60)).isoformat()
    ) is None
    engine.repository.set_execution_status(
        organization_id="org", execution_id=execution["id"], status="running",
        expected_statuses={"paused"}, timestamp=datetime.now(UTC).isoformat()
    )
    assert engine.repository.lease_next_ready_job(
        organization_id="org", execution_id=execution["id"], worker_id="late-worker",
        timestamp=datetime.now(UTC).isoformat(), lease_expires_at=(datetime.now(UTC) + timedelta(seconds=60)).isoformat()
    ) is None

from newma_workflow.workflow_control.models import WorkflowRunCreate, WorkflowTemplateCreate
from newma_workflow.workflow_control.service import WorkflowControlService
from newma_workflow.workflow_runtime.adapters import NodeExecutionResult
from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine
from newma_workflow.workflow_runtime.repository import WorkflowRuntimeConflictError
from newma_workflow.workflow_runtime.worker import WorkflowRuntimeWorker


def test_waiting_poll_does_not_start_after_other_node_becomes_unknown(tmp_path):
    calls = []

    class Adapter:
        id = "waiting_race"
        def execute(self, context, parameters):
            return NodeExecutionResult(status="waiting", output={"task": "synthetic"})
        def poll(self, context, parameters, state):
            calls.append(context.node["id"])
            return NodeExecutionResult(status="waiting", output=state)

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    first = WorkflowRuntimeEngine(database, control)
    second = WorkflowRuntimeEngine(database, control)
    first.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[
            {"id": "aa", "name": "a", "roleKey": "owner", "executorId": Adapter.id},
            {"id": "bb", "name": "b", "roleKey": "owner", "executorId": Adapter.id},
        ]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="waiting-race", input_payload={}, dispatch=False)
    first.tick(organization_id="org", execution_id=execution["id"])
    execution = first.repository.get_execution("org", execution["id"])
    jobs = first.repository.list_jobs("org", execution["id"])
    assert all(job["status"] == "waiting" for job in jobs)

    def stale_check(org, execution_id):
        second._mark_outcome_unknown(org, execution, jobs[1])
        return False

    first._has_unknown_outcome = stale_check
    first._poll_waiting_jobs("org", execution, worker_id="first", limit=1)
    assert calls == []
    assert first.repository.get_job("org", execution["id"], jobs[0]["id"])["status"] == "waiting"


def test_expired_lease_cannot_start_after_other_worker_reclaims_it(tmp_path):
    calls = []
    class Adapter:
        id = "lease_owner_race"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            return NodeExecutionResult(output={})

    now = datetime(2026, 10, 30, tzinfo=UTC)
    control = WorkflowControlService(tmp_path / "workflow.db")
    engine = WorkflowRuntimeEngine(tmp_path / "workflow.db", control, clock=lambda: now)
    engine.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "nn", "name": "n", "roleKey": "owner", "executorId": Adapter.id}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="lease-race", input_payload={}, dispatch=False)
    execution = engine.repository.set_execution_status(organization_id="org", execution_id=execution["id"],
        status="running", expected_statuses={"queued"}, timestamp=now.isoformat())
    engine._refresh_jobs("org", execution)
    old = engine.repository.lease_next_ready_job(organization_id="org", execution_id=execution["id"],
        worker_id="old", timestamp=now.isoformat(), lease_expires_at=(now + timedelta(seconds=60)).isoformat())
    engine.repository.transition_job(organization_id="org", execution_id=execution["id"], job_id=old["id"],
        status="ready", expected_statuses={"leased"}, timestamp=(now + timedelta(seconds=61)).isoformat())
    new = engine.repository.lease_next_ready_job(organization_id="org", execution_id=execution["id"],
        worker_id="new", timestamp=(now + timedelta(seconds=61)).isoformat(), lease_expires_at=(now + timedelta(seconds=121)).isoformat())
    assert new["attempt"] == old["attempt"] + 1
    engine._execute_job("org", execution, old)
    assert calls == []
    assert engine.repository.get_job("org", execution["id"], old["id"])["leaseOwner"] == "new"


def test_expired_poll_lease_recovers_waiting_without_restarting_external_task(tmp_path):
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    calls = []
    class Adapter:
        id = "poll_lease_recovery"
        def execute(self, context, parameters):
            calls.append("execute")
            return NodeExecutionResult(status="waiting", output={"task": "original"})
        def poll(self, context, parameters, state):
            calls.append("poll")
            assert state == {"task": "original"}
            return NodeExecutionResult(status="waiting", output=state)

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    engine.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "nn", "name": "node", "roleKey": "owner",
            "executorId": Adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="poll-recover", input_payload={}, dispatch=False)
    snapshot = engine.tick(organization_id="org", execution_id=execution["id"])
    job = snapshot["jobs"][0]
    assert job["status"] == "waiting"
    engine.repository.transition_job(organization_id="org", execution_id=execution["id"], job_id=job["id"],
        status="leased", expected_statuses={"waiting"}, timestamp=now[0].isoformat(),
        fields={"leaseOwner": "crashed-poller", "leaseExpiresAt": (now[0] + timedelta(seconds=60)).isoformat()})
    now[0] += timedelta(seconds=61)
    snapshot = engine.tick(organization_id="org", execution_id=execution["id"])
    assert calls == ["execute", "poll"]
    assert snapshot["jobs"][0]["status"] == "waiting"
    assert snapshot["jobs"][0]["result"] == {"task": "original"}


def test_timeout_before_control_start_cannot_be_overwritten_or_dispatched(tmp_path):
    calls = []
    class Adapter:
        id = "control_start_race"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            return NodeExecutionResult(output={})

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    first = WorkflowRuntimeEngine(database, control)
    second = WorkflowRuntimeEngine(database, control)
    first.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "nn", "name": "node", "roleKey": "owner", "executorId": Adapter.id}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="control-race", input_payload={}, dispatch=False)
    original = control.runtime_transition_node

    def interrupted(**kwargs):
        if kwargs["status"] == "running":
            active = second.repository.get_execution("org", execution["id"])
            job = second.repository.get_job("org", execution["id"], kwargs["job_id"])
            second._mark_outcome_unknown("org", active, job)
        return original(**kwargs)

    control.runtime_transition_node = interrupted
    result = first.tick(organization_id="org", execution_id=execution["id"])
    assert calls == []
    assert result["status"] == "paused"
    assert result["jobs"][0]["status"] == "outcome_unknown"
    assert control.repository.get_run("org", run["id"])["nodes"][0]["status"] == "blocked"


def test_slow_organization_does_not_block_another_organization(tmp_path):
    entered, release = threading.Event(), threading.Event()
    calls = []

    class SlowAdapter:
        id = "synthetic_slow"

        def execute(self, context, parameters):
            calls.append(context.execution_id)
            if len(calls) == 2:
                entered.set()
            if not release.wait(10):
                raise RuntimeError("test hold timed out")
            return NodeExecutionResult(output={"result": "slow"})

    control = WorkflowControlService(tmp_path / "workflow.db")
    engine = WorkflowRuntimeEngine(tmp_path / "workflow.db", control)
    engine.adapters._adapters["synthetic_slow"] = SlowAdapter()

    def create(org, adapter):
        owner = control.identity(organization_id=org, user_id=org)["id"]
        template = control.create_template(organization_id=org, actor_principal_id=owner,
            request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner", "executorId": adapter}]))
        run = control.create_run(organization_id=org, actor_principal_id=owner,
            request=WorkflowRunCreate(template_id=template["id"], title="test"))
        return engine.start(organization_id=org, actor_principal_id=owner, run_id=run["id"],
            trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)["id"]

    async def run():
        slow = [create("slow-org", "synthetic_slow") for _ in range(3)]
        worker = WorkflowRuntimeWorker(engine, poll_seconds=0.05, batch_size=1)
        await worker.start()
        stop = None
        try:
            assert await asyncio.to_thread(entered.wait, 4)
            fast = await asyncio.to_thread(create, "fast-org", "noop")
            deadline = time.monotonic() + 4
            while time.monotonic() < deadline:
                state = await asyncio.to_thread(engine.get, "fast-org", fast)
                if state["status"] == "completed":
                    break
                await asyncio.sleep(0.05)
            assert state["status"] == "completed", "a different organization must progress while the slow adapter is blocked"
            await asyncio.sleep(0.2)
            assert len(calls) == 2, "one organization must not occupy every worker slot or dispatch a duplicate execution"
            stop = asyncio.create_task(worker.stop())
            await asyncio.sleep(0.1)
            assert not stop.done(), "shutdown must wait for running executions"
        finally:
            release.set()
            await (stop if stop is not None else worker.stop())
        assert sum(engine.get("slow-org", item)["status"] == "completed" for item in slow) == 2

    asyncio.run(run())


def test_worker_bounds_concurrency_deduplicates_and_drains():
    release, entered = threading.Event(), threading.Event()
    calls = []
    guard = threading.Lock()

    class Repository:
        def list_runnable_execution_refs(self, timestamp, *, limit, excluded_organizations):
            return [{"organizationId": f"org-{i}", "executionId": f"run-{i}"}
                    for i in range(8) if f"org-{i}" not in excluded_organizations][:limit]

    class Engine:
        repository = Repository()
        def current_timestamp(self):
            return "2026-10-30T00:00:00+00:00"
        def dispatch_due_schedules(self, *, limit):
            pass
        def tick(self, *, organization_id, execution_id):
            with guard:
                calls.append((organization_id, execution_id))
                if len(calls) == 4:
                    entered.set()
            assert release.wait(10)

    async def run():
        worker = WorkflowRuntimeWorker(Engine(), poll_seconds=0.02)
        await worker.start()
        stop = None
        try:
            assert await asyncio.to_thread(entered.wait, 4)
            await asyncio.sleep(0.15)
            assert len(calls) == 4
            assert len(set(calls)) == 4
            stop = asyncio.create_task(worker.stop())
            await asyncio.sleep(0.1)
            assert not stop.done()
        finally:
            release.set()
            await (stop if stop is not None else worker.stop())
        assert len(calls) == 4, "stop must not dispatch queued work while draining"

    asyncio.run(run())


def test_worker_reports_failure_without_leaking_details_or_stopping_other_executions(caplog):
    finished = threading.Event()

    class Repository:
        def list_runnable_execution_refs(self, timestamp, *, limit, excluded_organizations):
            return [{"organizationId": "bad-org", "executionId": "bad"},
                    {"organizationId": "good-org", "executionId": "good"}]

    class Engine:
        repository = Repository()
        def current_timestamp(self):
            return "2026-10-30T00:00:00+00:00"
        def dispatch_due_schedules(self, *, limit):
            pass
        def tick(self, *, organization_id, execution_id):
            if execution_id == "bad":
                raise RuntimeError("sensitive provider details")
            finished.set()

    async def run():
        worker = WorkflowRuntimeWorker(Engine(), poll_seconds=0.05)
        await worker.start()
        try:
            assert await asyncio.to_thread(finished.wait, 4)
        finally:
            await worker.stop()

    asyncio.run(run())
    assert "error_type=RuntimeError" in caplog.text
    assert "sensitive provider details" not in caplog.text


def test_expired_dispatch_lease_does_not_retry_a_running_node_before_its_deadline(tmp_path):
    entered, release = threading.Event(), threading.Event()
    calls, failures = [], []
    now = [datetime(2026, 10, 30, tzinfo=UTC)]

    class SlowAdapter:
        id = "lease_test"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            if len(calls) == 1:
                entered.set()
                if not release.wait(10):
                    raise RuntimeError("test hold timed out")
            return NodeExecutionResult(output={"result": "test"})

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    first = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    second = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    adapter = SlowAdapter()
    first.adapters._adapters[adapter.id] = adapter
    second.adapters._adapters[adapter.id] = adapter
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)["id"]

    def dispatch():
        try:
            first.tick(organization_id="org", execution_id=execution)
        except Exception as error:
            failures.append(error)

    thread = threading.Thread(target=dispatch)
    thread.start()
    try:
        assert entered.wait(4)
        now[0] += timedelta(seconds=61)
        refs = first.repository.list_runnable_execution_refs(now[0].isoformat())
        assert not any(ref["executionId"] == execution for ref in refs)
        second.tick(organization_id="org", execution_id=execution)
        assert len(calls) == 1, "another instance must not repeat a still-running node before its deadline"
        refs = first.repository.list_runnable_execution_refs((now[0] + timedelta(seconds=240)).isoformat())
        assert any(ref["executionId"] == execution for ref in refs), "the node deadline must still be observable"
    finally:
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not failures
    assert first.get("org", execution)["status"] == "completed"


def test_deadline_marks_unknown_and_late_result_cannot_restart_or_overwrite(tmp_path):
    entered, release = threading.Event(), threading.Event()
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    calls, failures = [], []

    class SlowAdapter:
        id = "unknown_test"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            if len(calls) == 1:
                entered.set()
                assert release.wait(10)
            return NodeExecutionResult(output={"result": "late" if len(calls) == 1 else "confirmed-retry"})

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    first = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    second = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    adapter = SlowAdapter()
    first.adapters._adapters[adapter.id] = adapter
    second.adapters._adapters[adapter.id] = adapter
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)["id"]

    def dispatch():
        try:
            first.tick(organization_id="org", execution_id=execution)
        except Exception as error:
            failures.append(error)

    thread = threading.Thread(target=dispatch)
    thread.start()
    try:
        assert entered.wait(4)
        now[0] += timedelta(seconds=301)
        unknown = second.tick(organization_id="org", execution_id=execution)
        assert unknown["status"] == "paused"
        assert unknown["jobs"][0]["status"] == "outcome_unknown"
        assert unknown["jobs"][0]["error"]["type"] == "OutcomeUnknown"
        assert calls == [execution]
        with pytest.raises(WorkflowRuntimeConflictError):
            second.retry_job(organization_id="org", execution_id=execution, job_id=unknown["jobs"][0]["id"])
    finally:
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not failures
    persisted = second.get("org", execution)
    assert persisted["status"] == "paused"
    assert persisted["jobs"][0]["status"] == "outcome_unknown"
    assert persisted["jobs"][0]["result"] is None
    completed = second.retry_job(organization_id="org", execution_id=execution,
        job_id=persisted["jobs"][0]["id"], acknowledge_unknown=True)
    assert completed["status"] == "completed"
    assert completed["jobs"][0]["result"] == {"result": "confirmed-retry"}
    assert calls == [execution, execution]


def test_deadline_wins_over_late_result_during_control_write(tmp_path):
    entered, release = threading.Event(), threading.Event()
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    original = control.record_runtime_output

    def blocked_write(**kwargs):
        entered.set()
        assert release.wait(10)
        return original(**kwargs)

    control.record_runtime_output = blocked_write
    first = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    second = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": "noop", "timeoutSeconds": 300}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)["id"]
    failures = []

    def dispatch():
        try:
            first.tick(organization_id="org", execution_id=execution)
        except Exception as error:
            failures.append(error)

    thread = threading.Thread(target=dispatch)
    thread.start()
    try:
        assert entered.wait(4)
        now[0] += timedelta(seconds=301)
        unknown = second.tick(organization_id="org", execution_id=execution)
        assert unknown["jobs"][0]["status"] == "outcome_unknown"
    finally:
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not failures
    assert control.repository.get_run("org", run["id"])["nodes"][0]["status"] == "blocked"
    assert control.repository.list_node_data("org", run["id"]) == []


def test_deadline_wins_before_completion_commit(tmp_path):
    entered, release = threading.Event(), threading.Event()
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    original = control.runtime_transition_node

    def delayed_completion(**kwargs):
        if kwargs["status"] == "completed":
            entered.set()
            assert release.wait(10)
        return original(**kwargs)

    control.runtime_transition_node = delayed_completion
    first = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    second = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": "noop", "timeoutSeconds": 300}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)["id"]
    failures = []

    def dispatch():
        try:
            first.tick(organization_id="org", execution_id=execution)
        except Exception as error:
            failures.append(error)

    thread = threading.Thread(target=dispatch)
    thread.start()
    try:
        assert entered.wait(4)
        now[0] += timedelta(seconds=301)
        assert second.tick(organization_id="org", execution_id=execution)["status"] == "paused"
    finally:
        release.set()
        thread.join(timeout=5)
    assert not thread.is_alive()
    assert not failures
    assert control.repository.get_run("org", run["id"])["nodes"][0]["status"] == "blocked"
    assert second.get("org", execution)["jobs"][0]["status"] == "outcome_unknown"
    events = second.repository.list_events("org", execution)
    assert not any(event["type"] == "job.completed" for event in events)


@pytest.mark.parametrize("status,expired_after_61", [("leased", True), ("running", False), ("waiting", False)])
def test_dispatch_lease_and_node_deadline_have_distinct_recovery_rules(tmp_path, status, expired_after_61):
    now = datetime(2026, 10, 30, tzinfo=UTC)
    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now)
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner", "executorId": "noop", "timeoutSeconds": 300}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)
    execution = engine.repository.set_execution_status(
        organization_id="org", execution_id=execution["id"], status="running",
        expected_statuses={"queued"}, timestamp=now.isoformat()
    )
    engine._refresh_jobs("org", execution)
    job = engine.repository.lease_next_ready_job(organization_id="org", execution_id=execution["id"],
        worker_id="test", timestamp=now.isoformat(), lease_expires_at=(now + timedelta(seconds=60)).isoformat())
    assert job is not None
    engine.repository.transition_job(organization_id="org", execution_id=execution["id"], job_id=job["id"],
        status=status, expected_statuses={"leased"}, timestamp=now.isoformat(),
        fields={"deadlineAt": (now + timedelta(seconds=300)).isoformat()})
    expired = lambda seconds: engine.repository.list_expired_jobs(organization_id="org", execution_id=execution["id"],
        timestamp=(now + timedelta(seconds=seconds)).isoformat())
    assert bool(expired(61)) is expired_after_61
    assert len(expired(301)) == 1


def test_expired_lease_before_execution_can_be_recovered(tmp_path):
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    calls = []

    class Adapter:
        id = "recovery_test"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            return NodeExecutionResult(output={"result": "recovered"})

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    first = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    recovered = WorkflowRuntimeEngine(database, control, clock=lambda: now[0])
    recovered.adapters._adapters[Adapter.id] = Adapter()
    first.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": Adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = first.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={}, dispatch=False)
    first.repository.set_execution_status(organization_id="org", execution_id=execution["id"], status="running",
        expected_statuses={"queued"}, timestamp=now[0].isoformat())
    first._refresh_jobs("org", execution)
    leased = first.repository.lease_next_ready_job(organization_id="org", execution_id=execution["id"],
        worker_id="abandoned-worker", timestamp=now[0].isoformat(),
        lease_expires_at=(now[0] + timedelta(seconds=60)).isoformat())
    assert leased is not None
    assert calls == []
    now[0] += timedelta(seconds=61)
    result = recovered.tick(organization_id="org", execution_id=execution["id"])
    assert result["status"] == "completed"
    assert calls == [execution["id"]]
    assert result["jobs"][0]["attempt"] == 2


@pytest.mark.parametrize("cause", [TimeoutError("gateway"), httpx.ReadTimeout("transport")])
def test_wrapped_external_timeout_stops_automatic_retry_before_node_deadline(tmp_path, cause):
    class Adapter:
        id = "external_timeout"
        def execute(self, context, parameters):
            raise RuntimeError("upstream timed out") from cause

    database = tmp_path / "workflow.db"
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control)
    engine.adapters._adapters[Adapter.id] = Adapter()
    owner = control.identity(organization_id="org", user_id="user")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": Adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    result = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="test", input_payload={})
    assert result["status"] == "paused"
    assert result["jobs"][0]["status"] == "outcome_unknown"
    assert result["jobs"][0]["attempt"] == 1
