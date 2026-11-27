from __future__ import annotations

from datetime import UTC, datetime, timedelta
from pathlib import Path
import json
import time
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_control.models import (
    WorkflowPrincipalCreate,
    WorkflowRunCreate,
    WorkflowTemplateCreate,
)
from newma_workflow.workflow_control.service import WorkflowControlService
from newma_workflow.workflow_runtime.adapters import (
    AgentRuntimeNodeExecutionAdapter,
    NodeExecutionAdapterRegistry,
    NodeExecutionContext,
    NodeExecutionResult,
)
from newma_workflow.workflow_runtime.conditions import (
    ConditionExpressionError,
    evaluate_condition,
)
from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine
import newma_workflow.workflow_runtime.engine as workflow_engine_module
from newma_workflow.workflow_runtime.http_capability import (
    HttpCapabilityNodeExecutionAdapter,
)
from newma_workflow.workflow_runtime.remote_agent import (
    RemoteServerAgentNodeExecutionAdapter,
)
from newma_workflow.workflow_runtime.signing import WorkflowRequestSigner


class MutableClock:
    def __init__(self):
        self.value = datetime(2026, 8, 31, tzinfo=UTC)

    def __call__(self) -> datetime:
        return self.value

    def advance(self, seconds: int) -> None:
        self.value += timedelta(seconds=seconds)


class FlakyAdapter:
    id = "flaky"

    def __init__(self):
        self.calls = 0

    def execute(
        self,
        context: NodeExecutionContext,
        parameters: dict[str, Any],
    ) -> NodeExecutionResult:
        self.calls += 1
        if self.calls == 1:
            raise RuntimeError("temporary failure")
        return NodeExecutionResult(output={"calls": self.calls})


class SlowOnceAdapter:
    id = "slow_once"

    def __init__(self, clock: MutableClock):
        self.clock = clock
        self.calls = 0

    def execute(
        self,
        context: NodeExecutionContext,
        parameters: dict[str, Any],
    ) -> NodeExecutionResult:
        self.calls += 1
        if self.calls == 1:
            self.clock.advance(2)
        return NodeExecutionResult(output={"calls": self.calls})


class FakeAgentTaskPort:
    def __init__(self):
        self.requests: list[dict[str, Any]] = []
        self.cancelled: list[str] = []
        self.gets = 0

    def create_task(
        self,
        *,
        user_id: str,
        workspace_id: str,
        request: dict[str, Any],
    ) -> dict[str, Any]:
        self.requests.append(
            {"userId": user_id, "workspaceId": workspace_id, **request}
        )
        return {
            "id": "agent-task-1",
            "status": "queued",
            "request": {"adapter": "fake"},
        }

    def get_task(self, task_id: str) -> dict[str, Any]:
        self.gets += 1
        return {
            "id": task_id,
            "status": "completed",
            "request": {"adapter": "fake"},
            "result": {"answer": "done"},
        }

    def cancel_task(self, task_id: str) -> dict[str, Any]:
        self.cancelled.append(task_id)
        return {"id": task_id, "status": "cancelled", "request": {}}


class FakeHttpCapabilityPort:
    def __init__(self):
        self.calls: list[dict[str, Any]] = []

    def invoke(self, **request: Any) -> dict[str, Any]:
        self.calls.append(request)
        return {
            "capabilityId": request["capability_id"],
            "serviceId": request["service_id"] or "default-service",
            "permission": "market.read",
            "data": {"ok": True, **request["input_data"]},
        }


class FakeWorkflowDataServiceClient:
    def __init__(self):
        self.calls: list[tuple[str, str, dict[str, Any]]] = []

    async def invoke(
        self,
        service: DataServiceDescriptor,
        capability_id: str,
        input_data: dict[str, Any],
    ) -> dict[str, Any]:
        self.calls.append((service.id, capability_id, input_data))
        return {"accepted": True, "input": input_data}


def setup_runtime(
    database_path: Path,
    *,
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]] | None = None,
    clock: MutableClock | None = None,
    adapters: list[Any] | None = None,
):
    control = WorkflowControlService(database_path)
    owner = control.identity(organization_id="org-1", user_id="owner")["id"]
    template = control.create_template(
        organization_id="org-1",
        actor_principal_id=owner,
        request=WorkflowTemplateCreate(
            name="Runtime test",
            nodes=nodes,
            edges=edges or [],
        ),
    )
    run = control.create_run(
        organization_id="org-1",
        actor_principal_id=owner,
        request=WorkflowRunCreate(template_id=template["id"], title="Runtime run"),
    )
    engine = WorkflowRuntimeEngine(
        database_path,
        control,
        adapters=NodeExecutionAdapterRegistry(adapters),
        clock=clock or MutableClock(),
    )
    return control, engine, owner, run


def start(engine: WorkflowRuntimeEngine, owner: str, run: dict[str, Any], **kwargs):
    return engine.start(
        organization_id="org-1",
        actor_principal_id=owner,
        run_id=run["id"],
        trigger_type="manual",
        idempotency_key=kwargs.pop("idempotency_key", "runtime-once"),
        input_payload=kwargs.pop("input_payload", {}),
        **kwargs,
    )


def test_condition_interpreter_supports_paths_without_eval():
    context = {
        "run": {"status": "active"},
        "data": {"source": {"score": 3}},
        "enabled": True,
    }
    assert evaluate_condition(
        "enabled and data.source.score >= 3 and run.status == 'active'",
        context,
    )
    with pytest.raises(ConditionExpressionError):
        evaluate_condition("__import__('os').system('echo unsafe')", context)


def test_runtime_executes_condition_edges_and_persists_adapter_output(tmp_path: Path):
    control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "source",
                "name": "Source",
                "roleKey": "owner",
                "executorId": "noop",
                "executorParameters": {"score": 3},
            },
            {
                "id": "target",
                "name": "Target",
                "roleKey": "owner",
                "executorId": "data_transform",
                "executorParameters": {
                    "mapping": {"score": "data.source.runtimeOutput.score"}
                },
            },
        ],
        edges=[
            {
                "source": "source",
                "target": "target",
                "kind": "condition",
                "condition": "data.source.runtimeOutput.score >= minimum",
                "parameters": {"minimum": 3},
            }
        ],
    )

    execution = start(engine, owner, run)

    assert execution["status"] == "completed"
    assert [(job["nodeId"], job["status"]) for job in execution["jobs"]] == [
        ("source", "completed"),
        ("target", "completed"),
    ]
    assert execution["jobs"][1]["result"] == {"score": 3}
    data = control.repository.list_node_data("org-1", run["id"])
    assert any(
        item["nodeId"] == "source"
        and item["slotKey"] == "runtimeOutput"
        and item["payload"]["score"] == 3
        for item in data
    )


def test_agent_handoff_preserves_requested_target(tmp_path: Path):
    _control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "handoff",
                "name": "Handoff",
                "roleKey": "owner",
                "executorId": "agent_handoff",
                "executorParameters": {
                    "principalId": "agent-reviewer",
                    "instruction": "review the result",
                },
            }
        ],
    )

    execution = start(engine, owner, run)

    assert execution["jobs"][0]["result"]["handoff"] == {
        "status": "requested",
        "targetPrincipalId": "agent-reviewer",
        "instruction": "review the result",
        "executionId": execution["id"],
        "nodeId": "handoff",
    }


def test_false_condition_skips_downstream_and_idempotency_returns_same_execution(
    tmp_path: Path,
):
    _control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "source",
                "name": "Source",
                "roleKey": "owner",
                "executorId": "noop",
            },
            {
                "id": "target",
                "name": "Target",
                "roleKey": "owner",
                "executorId": "noop",
            },
        ],
        edges=[
            {
                "source": "source",
                "target": "target",
                "kind": "condition",
                "condition": "enabled == True",
                "parameters": {"enabled": False},
            }
        ],
    )

    first = start(engine, owner, run, idempotency_key="same-trigger")
    second = start(engine, owner, run, idempotency_key="same-trigger")

    assert first["id"] == second["id"]
    assert first["status"] == "completed"
    assert first["jobs"][1]["status"] == "skipped"
    assert len(engine.list("org-1", run["id"])) == 1


def test_retry_wait_recovers_after_adapter_failure(tmp_path: Path):
    clock = MutableClock()
    flaky = FlakyAdapter()
    _control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "work",
                "name": "Work",
                "roleKey": "owner",
                "executorId": "flaky",
                "retryLimit": 1,
                "retryDelaySeconds": 5,
            }
        ],
        clock=clock,
        adapters=[flaky],
    )

    first = start(engine, owner, run)
    assert first["status"] == "running"
    assert first["jobs"][0]["status"] == "retry_wait"
    clock.advance(5)
    completed = engine.tick(
        organization_id="org-1",
        execution_id=first["id"],
    )
    assert completed["status"] == "completed"
    assert completed["jobs"][0]["attempt"] == 2
    assert flaky.calls == 2


def test_timeout_pauses_until_confirmed_retry(tmp_path: Path):
    clock = MutableClock()
    adapter = SlowOnceAdapter(clock)
    _control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "slow",
                "name": "Slow",
                "roleKey": "owner",
                "executorId": "slow_once",
                "retryLimit": 1,
                "retryDelaySeconds": 5,
                "timeoutSeconds": 1,
            }
        ],
        clock=clock,
        adapters=[adapter],
    )

    first = start(engine, owner, run)
    assert first["status"] == "paused"
    assert first["jobs"][0]["status"] == "outcome_unknown"
    assert first["jobs"][0]["error"]["type"] == "OutcomeUnknown"
    clock.advance(5)
    assert engine.tick(organization_id="org-1", execution_id=first["id"])["status"] == "paused"
    completed = engine.retry_job(
        organization_id="org-1",
        execution_id=first["id"],
        job_id=first["jobs"][0]["id"],
        acknowledge_unknown=True,
    )
    assert completed["status"] == "completed"
    assert completed["jobs"][0]["attempt"] == 2


def test_agent_runtime_job_polls_existing_gateway_task_without_new_attempt(
    tmp_path: Path,
):
    port = FakeAgentTaskPort()
    adapter = AgentRuntimeNodeExecutionAdapter(port)
    _control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "agent-work",
                "name": "Agent Work",
                "description": "Analyze the workflow input",
                "roleKey": "owner",
                "executorId": "agent_runtime",
                "executorParameters": {"mode": "research"},
            }
        ],
        adapters=[adapter],
    )

    waiting = start(engine, owner, run, user_id="workflow-user")

    assert waiting["status"] == "running"
    assert waiting["jobs"][0]["status"] == "waiting"
    assert waiting["jobs"][0]["result"]["agentTaskId"] == "agent-task-1"
    completed = engine.tick(
        organization_id="org-1",
        execution_id=waiting["id"],
    )
    assert completed["status"] == "completed"
    assert completed["jobs"][0]["attempt"] == 1
    assert completed["jobs"][0]["result"]["output"] == {"answer": "done"}
    assert port.requests[0]["userId"] == "workflow-user"
    assert port.requests[0]["profile"] == "deep"


def test_remote_server_agent_adapter_signs_and_polls_same_task(tmp_path: Path):
    secret = "remote-agent-test-secret"
    signer = WorkflowRequestSigner(secret)
    requests: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        body = request.content
        signer.verify(
            timestamp=request.headers["X-Newma-Agent-Timestamp"],
            signature=request.headers["X-Newma-Agent-Signature"],
            scope=(
                "remote-agent:org-1:"
                f"{request.method}:{request.url.path}"
            ),
            body=body,
        )
        assert request.headers["X-Workspace-Id"] == "org-1"
        if request.method == "POST":
            payload = json.loads(body)
            assert payload["userId"] == "workflow-user"
            assert payload["workspaceId"] == "org-1"
            assert payload["request"]["userId"] == "workflow-user"
            assert payload["request"]["context"]["workflow"]["organizationId"] == "org-1"
            return httpx.Response(
                202,
                json={"id": "remote-task-1", "status": "queued"},
            )
        return httpx.Response(
            200,
            json={
                "id": "remote-task-1",
                "status": "completed",
                "result": {"answer": "remote done"},
            },
        )

    control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "remote-work",
                "name": "Remote work",
                "roleKey": "owner",
                "executorId": "server_agent",
                "executorParameters": {
                    "principalId": "agent:remote",
                    "prompt": "analyze remotely",
                },
            }
        ],
    )
    control.create_principal(
        organization_id="org-1",
        actor_principal_id=owner,
        request=WorkflowPrincipalCreate(
            principal_id="agent:remote",
            kind="server_agent",
            name="Remote Agent",
            endpoint="http://agent.example",
            capabilities=["workflow.execute"],
        ),
    )
    client = httpx.Client(transport=httpx.MockTransport(handle))
    engine.adapters = NodeExecutionAdapterRegistry(
        [
            RemoteServerAgentNodeExecutionAdapter(
                control,
                secret=secret,
                allowed_hosts="agent.example",
                client=client,
            )
        ]
    )

    waiting = start(engine, owner, run, user_id="workflow-user")
    assert waiting["jobs"][0]["status"] == "waiting"
    completed = engine.tick(
        organization_id="org-1",
        execution_id=waiting["id"],
    )

    assert completed["status"] == "completed"
    assert completed["jobs"][0]["attempt"] == 1
    assert completed["jobs"][0]["result"]["output"] == {
        "answer": "remote done"
    }
    assert [request.method for request in requests] == ["POST", "GET"]
    client.close()


def test_agent_runtime_waits_for_required_human_review(tmp_path: Path):
    port = FakeAgentTaskPort()
    adapter = AgentRuntimeNodeExecutionAdapter(port)
    control, engine, owner, run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "reviewed-agent-work",
                "name": "Reviewed Agent Work",
                "roleKey": "owner",
                "requiresReview": True,
                "executorId": "agent_runtime",
            }
        ],
        adapters=[adapter],
    )
    waiting = start(engine, owner, run)
    reviewed = engine.tick(
        organization_id="org-1",
        execution_id=waiting["id"],
    )

    assert reviewed["jobs"][0]["status"] == "waiting"
    assert control.repository.get_run("org-1", run["id"])["nodes"][0]["status"] == "waiting_review"
    unchanged = engine.tick(
        organization_id="org-1",
        execution_id=waiting["id"],
    )
    assert unchanged["jobs"][0]["status"] == "waiting"
    assert port.gets == 1


def test_http_capability_adapter_maps_workflow_input_and_rejects_url_override():
    port = FakeHttpCapabilityPort()
    adapter = HttpCapabilityNodeExecutionAdapter(port)
    context = NodeExecutionContext(
        organization_id="org-1",
        execution_id="execution-1",
        user_id="user-1",
        run={"id": "run-1"},
        node={"id": "node-1"},
        job={"timeoutSeconds": 30},
        input={"symbol": "600000"},
        data={},
        artifacts={},
        results={},
    )

    result = adapter.execute(
        context,
        {
            "capabilityId": "market.quote",
            "input": {"market": "CN"},
            "mapping": {"symbol": "input.symbol"},
        },
    )

    assert result.output["data"]["symbol"] == "600000"
    assert port.calls[0]["input_data"] == {
        "market": "CN",
        "symbol": "600000",
    }
    with pytest.raises(ValueError, match="does not accept parameters"):
        adapter.execute(
            context,
            {
                "capabilityId": "market.quote",
                "url": "http://169.254.169.254/latest/meta-data",
            },
        )
    assert len(port.calls) == 1


def test_pause_resume_cancel_and_restart_recovery(tmp_path: Path):
    database_path = tmp_path / "workflow.db"
    control, engine, owner, run = setup_runtime(
        database_path,
        nodes=[
            {
                "id": "work",
                "name": "Work",
                "roleKey": "owner",
                "executorId": "noop",
            }
        ],
    )
    execution = start(engine, owner, run, dispatch=False)
    paused = engine.pause(
        organization_id="org-1",
        execution_id=execution["id"],
        reason="inspect",
    )
    assert paused["status"] == "paused"
    assert engine.tick(
        organization_id="org-1",
        execution_id=execution["id"],
    )["jobs"][0]["status"] == "pending"

    restarted = WorkflowRuntimeEngine(database_path, control)
    completed = restarted.resume(
        organization_id="org-1",
        execution_id=execution["id"],
    )
    assert completed["status"] == "completed"

    second_run = control.create_run(
        organization_id="org-1",
        actor_principal_id=owner,
        request=WorkflowRunCreate(
            template_id=run["templateId"],
            title="Cancelled run",
        ),
    )
    cancellable = start(
        restarted,
        owner,
        second_run,
        idempotency_key="cancel-once",
        dispatch=False,
    )
    cancelled = restarted.cancel(
        organization_id="org-1",
        execution_id=cancellable["id"],
        reason="stop",
    )
    assert cancelled["status"] == "cancelled"
    assert cancelled["jobs"][0]["status"] == "cancelled"
    assert control.repository.get_run("org-1", second_run["id"])["status"] == "cancelled"


def test_event_and_schedule_triggers_create_new_run_instances(tmp_path: Path):
    clock = MutableClock()
    control, engine, owner, source_run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "work",
                "name": "Work",
                "roleKey": "owner",
                "executorId": "noop",
            }
        ],
        clock=clock,
    )
    event_trigger = engine.create_trigger(
        organization_id="org-1",
        actor_principal_id=owner,
        run_id=source_run["id"],
        trigger_type="event",
        event_type="research.ready",
        interval_seconds=None,
        input_payload={"source": "event"},
        user_id="owner",
    )
    schedule_trigger = engine.create_trigger(
        organization_id="org-1",
        actor_principal_id=owner,
        run_id=source_run["id"],
        trigger_type="schedule",
        event_type=None,
        interval_seconds=60,
        input_payload={"source": "schedule"},
        user_id="owner",
    )

    event_execution = engine.emit_event(
        organization_id="org-1",
        event_type="research.ready",
        idempotency_key="event-1",
        input_payload={"recordId": "record-1"},
    )[0]
    duplicate = engine.emit_event(
        organization_id="org-1",
        event_type="research.ready",
        idempotency_key="event-1",
        input_payload={"recordId": "record-1"},
    )[0]

    assert event_execution["id"] == duplicate["id"]
    assert event_execution["runId"] != source_run["id"]
    assert event_execution["input"]["triggerId"] == event_trigger["id"]
    assert engine.tick(
        organization_id="org-1",
        execution_id=event_execution["id"],
    )["status"] == "completed"

    clock.advance(60)
    schedule_execution = engine.dispatch_due_schedules()[0]
    assert schedule_execution["runId"] not in {
        source_run["id"],
        event_execution["runId"],
    }
    assert schedule_execution["input"]["triggerId"] == schedule_trigger["id"]
    assert control.repository.get_run(
        "org-1", schedule_execution["runId"]
    )["status"] == "active"


def test_due_schedule_scan_skips_failure_and_wraps_at_snapshot_horizon(tmp_path: Path, monkeypatch):
    clock = MutableClock()
    timer = [100.0]
    monkeypatch.setattr(workflow_engine_module, "monotonic", lambda: timer[0])
    _control, engine, owner, source = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[{"id": "work", "name": "Work", "roleKey": "owner", "executorId": "noop"}], clock=clock,
    )
    def create():
        return engine.create_trigger(organization_id="org-1", actor_principal_id=owner, run_id=source["id"],
            trigger_type="schedule", event_type=None, interval_seconds=60, input_payload={}, user_id="owner")
    create()
    create()
    clock.advance(60)
    broken, healthy = engine.repository.list_due_schedule_triggers(clock().isoformat())
    original = engine._dispatch_trigger
    calls = []
    def dispatch(trigger, **kwargs):
        calls.append(trigger["id"])
        if trigger["id"] == broken["id"]:
            raise ValueError("synthetic failure")
        return original(trigger, **kwargs)
    monkeypatch.setattr(engine, "_dispatch_trigger", dispatch)
    assert engine.dispatch_due_schedules(limit=1) == []
    create()
    clock.advance(60)
    created = engine.dispatch_due_schedules(limit=1)
    assert len(created) == 1 and created[0]["input"]["triggerId"] == healthy["id"]
    assert created[0]["status"] == "queued"
    timer[0] += 5
    assert engine.dispatch_due_schedules(limit=1) == []
    assert calls == [broken["id"], healthy["id"], broken["id"]]


def test_failed_schedule_waits_before_retry_and_then_recovers(tmp_path: Path, monkeypatch):
    clock = MutableClock()
    _control, engine, owner, source = setup_runtime(tmp_path / "workflow.db",
        nodes=[{"id": "work", "name": "Work", "roleKey": "owner", "executorId": "noop"}], clock=clock)
    trigger = engine.create_trigger(organization_id="org-1", actor_principal_id=owner, run_id=source["id"],
        trigger_type="schedule", event_type=None, interval_seconds=60, input_payload={}, user_id="owner")
    clock.advance(60)
    timer = [100.0]
    monkeypatch.setattr(workflow_engine_module, "monotonic", lambda: timer[0])
    original = engine._dispatch_trigger
    calls = []
    def fail_once(item, **kwargs):
        calls.append(item["id"])
        if len(calls) == 1:
            raise RuntimeError("synthetic")
        return original(item, **kwargs)
    monkeypatch.setattr(engine, "_dispatch_trigger", fail_once)
    assert engine.dispatch_due_schedules(limit=1) == []
    for _ in range(5):
        assert engine.dispatch_due_schedules(limit=1) == []
    assert calls == [trigger["id"]]
    timer[0] += 5
    assert engine.dispatch_due_schedules(limit=1)[0]["status"] == "queued"
    assert calls == [trigger["id"], trigger["id"]]


def test_schedule_checkpoint_failure_preserves_one_execution_and_backs_off(tmp_path: Path, monkeypatch):
    clock = MutableClock()
    _control, engine, owner, source = setup_runtime(tmp_path / "workflow.db",
        nodes=[{"id": "work", "name": "Work", "roleKey": "owner", "executorId": "noop"}], clock=clock)
    engine.create_trigger(organization_id="org-1", actor_principal_id=owner, run_id=source["id"],
        trigger_type="schedule", event_type=None, interval_seconds=60, input_payload={}, user_id="owner")
    clock.advance(60)
    timer = [100.0]
    monkeypatch.setattr(workflow_engine_module, "monotonic", lambda: timer[0])
    original = engine.repository.advance_schedule_trigger
    calls = []
    def advance(**kwargs):
        calls.append(kwargs["trigger_id"])
        if len(calls) == 1:
            raise RuntimeError("synthetic database failure")
        return original(**kwargs)
    monkeypatch.setattr(engine.repository, "advance_schedule_trigger", advance)
    assert engine.dispatch_due_schedules(limit=1) == []
    assert len(engine.repository.list_executions("org-1")) == 1
    assert engine.dispatch_due_schedules(limit=1) == []
    assert len(calls) == 1
    timer[0] += 5
    assert engine.dispatch_due_schedules(limit=1)[0]["status"] == "queued"
    assert len(engine.repository.list_executions("org-1")) == 1
    assert len(calls) == 2


def test_due_schedule_scan_recovers_if_first_page_disappears(tmp_path: Path, monkeypatch):
    clock = MutableClock()
    _control, engine, owner, source = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[{"id": "work", "name": "Work", "roleKey": "owner", "executorId": "noop"}], clock=clock,
    )
    def create():
        return engine.create_trigger(organization_id="org-1", actor_principal_id=owner, run_id=source["id"],
            trigger_type="schedule", event_type=None, interval_seconds=60, input_payload={}, user_id="owner")
    first = create()
    clock.advance(60)
    original = engine.repository.list_due_schedule_triggers
    changed = False
    def read(*args, **kwargs):
        nonlocal changed
        if not changed:
            changed = True
            engine.set_trigger_enabled(organization_id="org-1", trigger_id=first["id"], enabled=False, actor_principal_id=owner)
        return original(*args, **kwargs)
    monkeypatch.setattr(engine.repository, "list_due_schedule_triggers", read)
    assert engine.dispatch_due_schedules(limit=1) == []
    second = create()
    clock.advance(60)
    result = engine.dispatch_due_schedules(limit=1)
    assert len(result) == 1 and result[0]["input"]["triggerId"] == second["id"]


def test_cron_trigger_uses_declared_timezone_and_validates_expression(tmp_path: Path):
    clock = MutableClock()
    _control, engine, owner, source_run = setup_runtime(
        tmp_path / "workflow.db",
        nodes=[
            {
                "id": "work",
                "name": "Work",
                "roleKey": "owner",
                "executorId": "noop",
            }
        ],
        clock=clock,
    )

    trigger = engine.create_trigger(
        organization_id="org-1",
        actor_principal_id=owner,
        run_id=source_run["id"],
        trigger_type="schedule",
        event_type=None,
        interval_seconds=None,
        cron_expression="0 9 * * 1-5",
        timezone="Asia/Shanghai",
        input_payload={},
        user_id="owner",
    )

    assert trigger["cronExpression"] == "0 9 * * 1-5"
    assert trigger["timezone"] == "Asia/Shanghai"
    assert trigger["nextFireAt"] == "2026-08-31T01:00:00+00:00"
    with pytest.raises(ValueError, match="invalid workflow schedule"):
        engine.create_trigger(
            organization_id="org-1",
            actor_principal_id=owner,
            run_id=source_run["id"],
            trigger_type="schedule",
            event_type=None,
            interval_seconds=None,
            cron_expression="not a cron",
            timezone="Asia/Shanghai",
            input_payload={},
            user_id="owner",
        )


