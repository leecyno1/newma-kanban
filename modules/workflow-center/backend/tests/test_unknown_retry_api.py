from datetime import UTC, datetime, timedelta
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from fastapi.testclient import TestClient
import pytest

from newma_workflow.workflow_control.models import WorkflowRunCreate, WorkflowTemplateCreate
from newma_workflow.workflow_runtime.adapters import NodeExecutionResult
from newma_workflow.workflow_runtime.external import Settings
from newma_workflow.workflow_runtime.standalone import create_app


@pytest.mark.parametrize("cancel_before_retry", [False, True])
def test_unknown_retry_requires_explicit_confirmation_and_is_audited(tmp_path, cancel_before_retry):
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    calls = []

    class Adapter:
        id = "unknown_test"
        def execute(self, context, parameters):
            calls.append(context.execution_id)
            if len(calls) == 1:
                now[0] += timedelta(seconds=301)
            return NodeExecutionResult(output={"call": len(calls)})

    app = create_app(Settings(database_path=tmp_path / "workflow.db", enable_worker=False, _env_file=None))
    app.state.workflow_runtime_engine._clock = lambda: now[0]
    app.state.workflow_runtime_engine.adapters._adapters[Adapter.id] = Adapter()
    headers = {"X-User-Id": "owner", "X-Workspace-Id": "org-1"}
    with TestClient(app) as client:
        control = app.state.workflow_control_service
        owner = control.identity(organization_id="org-1", user_id="owner")["id"]
        template = control.create_template(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowTemplateCreate(name="test", nodes=[{"id": "node", "name": "node", "roleKey": "owner",
                "executorId": Adapter.id, "timeoutSeconds": 300, "retryLimit": 1}]))
        run = control.create_run(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowRunCreate(template_id=template["id"], title="test"))
        started = client.post(f"/api/workflows/runtime/runs/{run['id']}/executions", headers=headers, json={"idempotencyKey": "test-once"})
        execution = started.json()["id"]
        tick = client.post(f"/api/workflows/runtime/executions/{execution}/tick", headers=headers, json={"maxJobs": 20})
        assert tick.status_code == 200
        assert tick.json()["status"] == "paused"
        job = tick.json()["jobs"][0]
        assert job["status"] == "outcome_unknown"
        url = f"/api/workflows/runtime/executions/{execution}/jobs/{job['id']}/retry"
        assert client.post(url, headers=headers, json={}).status_code == 409
        assert client.post(f"/api/workflows/runtime/executions/{execution}/resume", headers=headers, json={}).status_code == 409
        assert client.post(url, headers=headers, json={"acknowledgeUnknown": False}).status_code == 409
        assert client.post(url, headers=headers, json={"acknowledgeUnknown": "true"}).status_code == 422
        assert calls == [execution]
        if cancel_before_retry:
            assert client.post(f"/api/workflows/runtime/executions/{execution}/cancel", headers=headers, json={}).status_code == 200
            assert client.post(url, headers=headers, json={"acknowledgeUnknown": True}).status_code == 409
            remaining = client.get(f"/api/workflows/runtime/executions/{execution}", headers=headers).json()
            assert remaining["jobs"][0]["status"] == "outcome_unknown"
            assert remaining["jobs"][0]["error"]["type"] == "OutcomeUnknown"
            return
        confirmed = client.post(url, headers=headers, json={"acknowledgeUnknown": True})
        assert confirmed.status_code == 200
        assert confirmed.json()["status"] == "completed"
        assert calls == [execution, execution]
        events = client.get(f"/api/workflows/runtime/executions/{execution}/events", headers=headers).json()["events"]
        assert any(event["payload"].get("outcomeUnknownAcknowledged") is True for event in events)


@pytest.mark.parametrize("requires_review", [False, True])
@pytest.mark.parametrize("cancel_before_verification", [False, True])
def test_verified_success_continues_without_reexecuting_unknown_job(tmp_path, requires_review, cancel_before_verification):
    now = [datetime(2026, 10, 30, tzinfo=UTC)]
    calls = []

    class Adapter:
        id = "verified_unknown_test"

        def execute(self, context, parameters):
            calls.append(context.job["nodeId"])
            if context.job["nodeId"] == "source":
                now[0] += timedelta(seconds=301)
            return NodeExecutionResult(output={"node": context.job["nodeId"]})

    app = create_app(Settings(database_path=tmp_path / "workflow.db", enable_worker=False, _env_file=None))
    app.state.workflow_runtime_engine._clock = lambda: now[0]
    app.state.workflow_runtime_engine.adapters._adapters[Adapter.id] = Adapter()
    headers = {"X-User-Id": "owner", "X-Workspace-Id": "org-1"}
    with TestClient(app) as client:
        control = app.state.workflow_control_service
        owner = control.identity(organization_id="org-1", user_id="owner")["id"]
        template = control.create_template(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowTemplateCreate(name="verified", nodes=[
                {"id": "source", "name": "source", "roleKey": "owner", "executorId": Adapter.id, "timeoutSeconds": 300, "requiresReview": requires_review},
                {"id": "target", "name": "target", "roleKey": "owner", "executorId": Adapter.id, "timeoutSeconds": 300},
            ], edges=[{"source": "source", "target": "target"}]))
        run = control.create_run(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowRunCreate(template_id=template["id"], title="verified"))
        execution = client.post(f"/api/workflows/runtime/runs/{run['id']}/executions", headers=headers, json={"idempotencyKey": "verified-once"}).json()["id"]
        paused = client.post(f"/api/workflows/runtime/executions/{execution}/tick", headers=headers, json={"maxJobs": 20}).json()
        job = next(item for item in paused["jobs"] if item["nodeId"] == "source")
        assert paused["status"] == "paused" and job["status"] == "outcome_unknown"
        url = f"/api/workflows/runtime/executions/{execution}/jobs/{job['id']}/verified-success"
        payload = {"attempt": job["attempt"], "evidence": "已在外部系统核对记录 123", "confirmSuccess": True}
        assert client.post(url, headers=headers, json={**payload, "evidence": " "}).status_code == 422
        assert client.post(url, headers=headers, json={**payload, "confirmSuccess": False}).status_code == 422
        assert client.post(url, headers=headers, json={**payload, "confirmSuccess": "true"}).status_code == 422
        assert client.post(url, headers=headers, json={**payload, "attempt": job["attempt"] + 1}).status_code == 409
        assert client.post(url, headers={**headers, "X-Workspace-Id": "org-2"}, json=payload).status_code in {403, 404}
        assert client.post(url, headers={**headers, "X-User-Id": "other", "X-Workflow-Principal-Id": owner}, json=payload).status_code == 403
        assert client.post(url, headers={**headers, "X-User-Id": "other"}, json=payload).status_code == 403
        if cancel_before_verification:
            assert client.post(f"/api/workflows/runtime/executions/{execution}/cancel", headers=headers, json={}).status_code == 200
            assert client.post(url, headers=headers, json=payload).status_code == 409
            assert calls == ["source"]
            return
        barrier = Barrier(2)
        def submit():
            barrier.wait(timeout=5)
            return client.post(url, headers=headers, json=payload)
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: submit(), range(2)))
        assert sorted(response.status_code for response in responses) == [200, 409]
        response = next(response for response in responses if response.status_code == 200)
        assert response.status_code == 200
        assert response.json()["status"] == ("running" if requires_review else "completed")
        assert calls == (["source"] if requires_review else ["source", "target"])
        source = next(item for item in response.json()["jobs"] if item["nodeId"] == "source")
        assert source["status"] == ("waiting" if requires_review else "completed") and source["result"] is None
        assert not any(item["slotKey"] == "runtimeOutput" and item["nodeId"] == "source"
                       for item in control.repository.list_node_data("org-1", run["id"]))
        assert client.post(url, headers=headers, json=payload).status_code == 409
        assert calls == (["source"] if requires_review else ["source", "target"])
        events = client.get(f"/api/workflows/runtime/executions/{execution}/events", headers=headers).json()["events"]
        assert any(event["payload"].get("verificationEvidence") == payload["evidence"] and event["payload"].get("verifiedBy") == owner for event in events)
        if requires_review:
            revision = control.repository.get_run("org-1", run["id"])["revision"]
            reviewed = client.post(f"/api/workflows/runs/{run['id']}/nodes/source/review", headers=headers,
                json={"expectedRevision": revision, "decision": "approve"})
            assert reviewed.status_code == 200
            continued = client.post(f"/api/workflows/runtime/executions/{execution}/tick", headers=headers, json={"maxJobs": 20})
            assert continued.status_code == 200 and continued.json()["status"] == "completed"
            assert calls == ["source", "target"]
