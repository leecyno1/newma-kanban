from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from newma_workflow.agent_contract import AgentTaskCreate
from newma_workflow.workflow_control.models import WorkflowRunCreate, WorkflowTemplateCreate
from newma_workflow.workflow_runtime.external import ExternalAgentTaskService, ExternalCapabilityPort, Settings
from newma_workflow.workflow_runtime.standalone import create_app


def test_standalone_control_execution_persists_without_desk_or_agent(tmp_path):
    settings = Settings(database_path=tmp_path / "workflow.db", enable_worker=False)
    headers = {"X-User-Id": "owner", "X-Workspace-Id": "org-1"}
    with TestClient(create_app(settings)) as client:
        control = client.app.state.workflow_control_service
        owner = control.identity(organization_id="org-1", user_id="owner")["id"]
        template = control.create_template(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowTemplateCreate(name="Independent", nodes=[{
                "id": "research", "name": "Research", "roleKey": "owner", "executorId": "noop"}]))
        run = control.create_run(organization_id="org-1", actor_principal_id=owner,
            request=WorkflowRunCreate(template_id=template["id"], title="Independent run"))
        path = f"/api/workflows/runtime/runs/{run['id']}/executions"
        first = client.post(path, headers=headers, json={"idempotencyKey": "standalone-once"})
        assert first.status_code == 201
        execution = first.json()
        assert client.post(path, headers=headers, json={"idempotencyKey": "standalone-once"}).json()["id"] == execution["id"]
        tick = client.post(f"/api/workflows/runtime/executions/{execution['id']}/tick", headers=headers, json={"maxJobs": 20})
        assert tick.status_code == 200
        assert tick.json()["status"] == "completed"
        assert client.get("/api/health").json()["agentGatewayConfigured"] is False
        assert not hasattr(client.app.state, "agent_task_service")
    with TestClient(create_app(settings)) as client:
        assert client.get("/api/workflows/runs/" + run["id"], headers=headers).status_code == 200
        assert client.get("/api/workflows/runs/" + run["id"], headers={**headers, "X-Workspace-Id": "other"}).status_code == 404


def test_two_static_paths_and_missing_signer(tmp_path):
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "index.html").write_text("<html>workflow</html>")
    settings = Settings(database_path=tmp_path / "workflow.db", enable_worker=False)
    with TestClient(create_app(settings, str(dist))) as client:
        for route in ["/", "/mod-runtime/workflow-center/"]:
            assert client.get(route).text == "<html>workflow</html>"
        response = client.post("/api/workflows/runtime/remote-agent/tasks", content="{}", headers={
            "X-Workspace-Id": "org-1", "X-Newma-Agent-Timestamp": "1720000000",
            "X-Newma-Agent-Signature": "sha256=" + "0" * 64})
        assert response.status_code == 503


@pytest.mark.asyncio
async def test_external_agent_retains_task_scope_after_restart_and_does_not_resubmit(tmp_path):
    settings = Settings(database_path=tmp_path / "workflow.db", gateway_base_url="https://gateway.test")
    seen = []
    request = AgentTaskCreate(user_id="owner", prompt="synthetic workflow test")
    def respond(req):
        seen.append((req.method, req.url.path, req.headers["X-Workspace-Id"]))
        return httpx.Response(200, json={"id": "task-1", "status": "completed",
                                        "request": request.model_dump(by_alias=True), "result": {"answer": "done"}})
    transport = httpx.MockTransport(respond)
    first = ExternalAgentTaskService(settings, transport=transport)
    await first.create(request, workspace_id="org-1")
    restarted = ExternalAgentTaskService(settings, transport=transport)
    assert (await restarted.get("task-1")).status == "completed"
    assert seen == [("POST", "/api/agent/tasks", "org-1"), ("GET", "/api/agent/tasks/task-1", "org-1")]


def test_external_data_requires_registered_capability_and_permission():
    settings = Settings(gateway_base_url="https://gateway.test", capabilities={
        "market.quote": {"service_id": "market-data"},
        "market.write": {"service_id": "market-data", "permission": "write"}})
    seen = []
    def respond(request):
        seen.append(request.url.path)
        return httpx.Response(200, json={"price": 12.3})
    port = ExternalCapabilityPort(settings, transport=httpx.MockTransport(respond))
    args = {"service_id": None, "input_data": {}, "timeout_seconds": 5}
    assert port.invoke(capability_id="market.quote", **args)["data"] == {"price": 12.3}
    with pytest.raises(ValueError):
        port.invoke(capability_id="market.write", **args)
    with pytest.raises(ValueError):
        port.invoke(capability_id="unknown", **args)
    assert seen == ["/api/data-services/market-data/invoke/market.quote"]
