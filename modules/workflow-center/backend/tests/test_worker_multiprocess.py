import multiprocessing
from datetime import UTC, datetime, timedelta
from queue import Empty

from newma_workflow.workflow_control.models import WorkflowRunCreate, WorkflowTemplateCreate
from newma_workflow.workflow_control.service import WorkflowControlService
from newma_workflow.workflow_runtime.adapters import NodeExecutionResult
from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine


def _tick_in_process(database, execution_id, timestamp, entered, release, calls, outcomes):
    class BlockingAdapter:
        id = "multiprocess_slow"

        def execute(self, context, parameters):
            calls.put(context.execution_id)
            entered.set()
            if not release.wait(15):
                raise RuntimeError("synthetic adapter did not receive release")
            return NodeExecutionResult(output={"value": "late"})

    try:
        control = WorkflowControlService(database)
        engine = WorkflowRuntimeEngine(database, control, clock=lambda: datetime.fromtimestamp(timestamp.value, UTC))
        engine.adapters._adapters[BlockingAdapter.id] = BlockingAdapter()
        result = engine.tick(organization_id="org", execution_id=execution_id)
        outcomes.put(("ok", result["status"]))
    except Exception as error:
        outcomes.put(("error", type(error).__name__, str(error)))


def _verify_in_process(database, execution_id, job_id, owner, timestamp, barrier, outcomes):
    try:
        control = WorkflowControlService(database)
        engine = WorkflowRuntimeEngine(database, control, clock=lambda: datetime.fromtimestamp(timestamp.value, UTC))
        barrier.wait(timeout=10)
        result = engine.verified_success(organization_id="org", execution_id=execution_id, job_id=job_id,
            actor_principal_id=owner, attempt=1, evidence="人工核验外部记录")
        outcomes.put(("ok", result["status"]))
    except Exception as error:
        outcomes.put(("error", type(error).__name__))


def _tick_with_delayed_lease(database, execution_id, timestamp, entered, release, calls, outcomes, delay):
    class Adapter:
        id = "multiprocess_reclaim"
        def execute(self, context, parameters):
            calls.put("old" if delay else "new")
            return NodeExecutionResult(output={"worker": "new"})

    try:
        control = WorkflowControlService(database)
        engine = WorkflowRuntimeEngine(database, control, clock=lambda: datetime.fromtimestamp(timestamp.value, UTC))
        engine.adapters._adapters[Adapter.id] = Adapter()
        if delay:
            original = engine._execute_job
            def held(*args, **kwargs):
                entered.set()
                if not release.wait(15):
                    raise RuntimeError("synthetic lease was not released")
                return original(*args, **kwargs)
            engine._execute_job = held
        result = engine.tick(organization_id="org", execution_id=execution_id)
        outcomes.put(("ok", result["status"]))
    except Exception as error:
        outcomes.put(("error", type(error).__name__, str(error)))


def test_stale_lease_cannot_execute_after_reclaim_in_another_process(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    database = tmp_path / "workflow.db"
    now = datetime(2026, 10, 30, tzinfo=UTC)
    timestamp = ctx.Value("d", now.timestamp())
    entered, release = ctx.Event(), ctx.Event()
    calls, outcomes = ctx.Queue(), ctx.Queue()
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now)
    engine.adapters._adapters["multiprocess_reclaim"] = object()
    owner = control.identity(organization_id="org", user_id="owner")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": "multiprocess_reclaim", "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="multiprocess-reclaim", input_payload={}, dispatch=False)["id"]
    args = (database, execution, timestamp, entered, release, calls, outcomes)
    first = ctx.Process(target=_tick_with_delayed_lease, args=(*args, True))
    second = ctx.Process(target=_tick_with_delayed_lease, args=(*args, False))
    first.start()
    try:
        assert entered.wait(10), "first process did not receive its lease"
        timestamp.value = (now + timedelta(seconds=61)).timestamp()
        second.start()
        second.join(10)
        assert not second.is_alive()
        assert second.exitcode == 0
        assert outcomes.get(timeout=3) == ("ok", "completed")
        assert calls.get(timeout=3) == "new"
    finally:
        release.set()
        first.join(10)
        if first.is_alive():
            first.terminate()
            first.join(5)
        if second.is_alive():
            second.terminate()
            second.join(5)
    assert first.exitcode == 0
    assert outcomes.get(timeout=3) == ("ok", "completed")
    try:
        duplicate = calls.get(timeout=.3)
    except Empty:
        duplicate = None
    assert duplicate is None
    assert engine.get("org", execution)["jobs"][0]["result"] == {"worker": "new"}


def test_two_processes_do_not_repeat_external_operation_after_deadline(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    database = tmp_path / "workflow.db"
    now = datetime(2026, 10, 30, tzinfo=UTC)
    timestamp = ctx.Value("d", now.timestamp())
    entered, release = ctx.Event(), ctx.Event()
    calls, outcomes = ctx.Queue(), ctx.Queue()
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now)
    engine.adapters._adapters["multiprocess_slow"] = object()
    owner = control.identity(organization_id="org", user_id="owner")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": "multiprocess_slow", "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="multiprocess", input_payload={}, dispatch=False)["id"]
    first = ctx.Process(target=_tick_in_process, args=(database, execution, timestamp, entered, release, calls, outcomes))
    second = ctx.Process(target=_tick_in_process, args=(database, execution, timestamp, entered, release, calls, outcomes))
    first.start()
    try:
        assert entered.wait(10), "first process did not start its synthetic operation"
        assert calls.get(timeout=3) == execution
        timestamp.value = (now + timedelta(seconds=301)).timestamp()
        second.start()
        second.join(10)
        assert not second.is_alive(), "second process failed to finish recovery"
        assert second.exitcode == 0
        assert outcomes.get(timeout=3) == ("ok", "paused")
        snapshot = engine.get("org", execution)
        assert snapshot["jobs"][0]["status"] == "outcome_unknown"
        try:
            duplicate = calls.get(timeout=.3)
        except Empty:
            duplicate = None
        assert duplicate is None
    finally:
        release.set()
        first.join(10)
        if first.is_alive():
            first.terminate()
            first.join(5)
        if second.is_alive():
            second.terminate()
            second.join(5)
    assert first.exitcode == 0
    assert outcomes.get(timeout=3) == ("ok", "paused")
    snapshot = engine.get("org", execution)
    assert snapshot["status"] == "paused"
    assert snapshot["jobs"][0]["status"] == "outcome_unknown"
    assert control.repository.get_run("org", run["id"])["nodes"][0]["status"] == "blocked"


def test_verified_success_is_atomic_across_processes_and_rejects_late_result(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    database = tmp_path / "workflow.db"
    now = datetime(2026, 10, 30, tzinfo=UTC)
    timestamp = ctx.Value("d", now.timestamp())
    entered, release = ctx.Event(), ctx.Event()
    calls, outcomes = ctx.Queue(), ctx.Queue()
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now)
    engine.adapters._adapters["multiprocess_slow"] = object()
    owner = control.identity(organization_id="org", user_id="owner")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
            "executorId": "multiprocess_slow", "timeoutSeconds": 300, "retryLimit": 1}]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="verified-multiprocess", input_payload={}, dispatch=False)["id"]
    first = ctx.Process(target=_tick_in_process, args=(database, execution, timestamp, entered, release, calls, outcomes))
    first.start()
    workers = []
    try:
        assert entered.wait(10)
        assert calls.get(timeout=3) == execution
        timestamp.value = (now + timedelta(seconds=301)).timestamp()
        recovery = WorkflowRuntimeEngine(database, WorkflowControlService(database), clock=lambda: datetime.fromtimestamp(timestamp.value, UTC))
        assert recovery.tick(organization_id="org", execution_id=execution)["status"] == "paused"
        job = recovery.get("org", execution)["jobs"][0]
        barrier, verification_results = ctx.Barrier(2), ctx.Queue()
        workers = [ctx.Process(target=_verify_in_process, args=(database, execution, job["id"], owner, timestamp, barrier, verification_results)) for _ in range(2)]
        for worker in workers: worker.start()
        for worker in workers:
            worker.join(10)
            assert not worker.is_alive() and worker.exitcode == 0
        results = [verification_results.get(timeout=3) for _ in workers]
        assert ("ok", "completed") in results
        assert any(row[0] == "error" and row[1] in {"WorkflowRuntimeConflictError", "WorkflowConflictError"} for row in results)
    finally:
        release.set()
        first.join(10)
        if first.is_alive():
            first.terminate()
            first.join(5)
        for worker in workers:
            if worker.is_alive():
                worker.terminate()
                worker.join(5)
    assert first.exitcode == 0
    assert outcomes.get(timeout=3) == ("ok", "completed")
    assert engine.get("org", execution)["jobs"][0]["result"] is None
    try:
        duplicate = calls.get(timeout=.3)
    except Empty:
        duplicate = None
    assert duplicate is None
    events = engine.repository.list_events("org", execution)
    assert len([event for event in events if event["type"] == "job.verified_success"]) == 1


def test_multiple_unknown_nodes_remain_paused_until_each_is_verified(tmp_path):
    ctx = multiprocessing.get_context("spawn")
    database = tmp_path / "workflow.db"
    now = datetime(2026, 10, 30, tzinfo=UTC)
    timestamp = ctx.Value("d", now.timestamp())
    entered, release = ctx.Event(), ctx.Event()
    calls, outcomes = ctx.Queue(), ctx.Queue()
    control = WorkflowControlService(database)
    engine = WorkflowRuntimeEngine(database, control, clock=lambda: now)
    engine.adapters._adapters["multiprocess_slow"] = object()
    owner = control.identity(organization_id="org", user_id="owner")["id"]
    template = control.create_template(organization_id="org", actor_principal_id=owner,
        request=WorkflowTemplateCreate(name="test", nodes=[
            {"id": name, "name": name, "roleKey": "owner", "executorId": "multiprocess_slow", "timeoutSeconds": 300}
            for name in ("first", "second")]))
    run = control.create_run(organization_id="org", actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="test"))
    execution = engine.start(organization_id="org", actor_principal_id=owner, run_id=run["id"],
        trigger_type="manual", idempotency_key="two-unknowns", input_payload={}, dispatch=False)["id"]
    workers = [ctx.Process(target=_tick_in_process, args=(database, execution, timestamp, entered, release, calls, outcomes)) for _ in range(2)]
    try:
        workers[0].start()
        assert calls.get(timeout=10) == execution
        workers[1].start()
        assert calls.get(timeout=10) == execution
        timestamp.value = (now + timedelta(seconds=301)).timestamp()
        recovery = WorkflowRuntimeEngine(database, WorkflowControlService(database), clock=lambda: datetime.fromtimestamp(timestamp.value, UTC))
        paused = recovery.tick(organization_id="org", execution_id=execution)
        assert paused["status"] == "paused" and all(job["status"] == "outcome_unknown" for job in paused["jobs"])
        first, second = paused["jobs"]
        partial = recovery.verified_success(organization_id="org", execution_id=execution, job_id=first["id"],
            attempt=first["attempt"], evidence="已核验第一项", actor_principal_id=owner)
        assert partial["status"] == "paused"
        assert [job["status"] for job in partial["jobs"]].count("outcome_unknown") == 1
        finished = recovery.verified_success(organization_id="org", execution_id=execution, job_id=second["id"],
            attempt=second["attempt"], evidence="已核验第二项", actor_principal_id=owner)
        assert finished["status"] == "completed"
    finally:
        release.set()
        for worker in workers:
            worker.join(10)
            if worker.is_alive():
                worker.terminate()
                worker.join(5)
    assert all(worker.exitcode == 0 for worker in workers)
    assert all(job["result"] is None for job in engine.get("org", execution)["jobs"])
