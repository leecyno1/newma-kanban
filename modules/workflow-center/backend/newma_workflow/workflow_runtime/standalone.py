"""Standalone assembly of the original workflow control and persistent runtime."""
import asyncio
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles

from newma_workflow.workflow_control.routes import router as control_router
from newma_workflow.workflow_control.service import WorkflowControlService
from newma_workflow.workflow_runtime.adapters import AgentRuntimeNodeExecutionAdapter, NodeExecutionAdapterRegistry
from newma_workflow.workflow_runtime.agent_gateway import AgentGatewayWorkflowPort
from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine
from newma_workflow.workflow_runtime.external import ExternalAgentTaskService, ExternalCapabilityPort, Settings
from newma_workflow.workflow_runtime.http_capability import HttpCapabilityNodeExecutionAdapter
from newma_workflow.workflow_runtime.remote_agent import RemoteServerAgentNodeExecutionAdapter
from newma_workflow.workflow_runtime.routes import router as runtime_router
from newma_workflow.workflow_runtime.signing import WorkflowRequestSigner
from newma_workflow.workflow_runtime.worker import WorkflowRuntimeWorker


def create_app(settings: Settings | None = None, frontend_dist: str | None = None,
               *, agent_service=None, capability_port=None):
    settings = settings or Settings()
    settings.database_path.parent.mkdir(parents=True, exist_ok=True)
    control = WorkflowControlService(settings.database_path)
    service = agent_service or ExternalAgentTaskService(settings)

    def resolve_agent_service():
        if agent_service is None and not settings.gateway_base_url:
            raise HTTPException(503, "Agent Gateway is not configured")
        return service

    @asynccontextmanager
    async def lifespan(app):
        app.state.agent_event_loop = asyncio.get_running_loop()
        if settings.enable_worker:
            await app.state.workflow_runtime_worker.start()
        try:
            yield
        finally:
            if settings.enable_worker:
                await app.state.workflow_runtime_worker.stop()
            app.state.agent_event_loop = None

    app = FastAPI(title="Organization Workflow", version="0.4.0", lifespan=lifespan)
    app.state.agent_event_loop = None
    app.state.workflow_control_service = control
    app.state.resolve_agent_task_service = resolve_agent_service
    agent_port = AgentGatewayWorkflowPort(resolve_agent_service, lambda: app.state.agent_event_loop)
    engine = WorkflowRuntimeEngine(settings.database_path, control,
        adapters=NodeExecutionAdapterRegistry([
            AgentRuntimeNodeExecutionAdapter(agent_port),
            HttpCapabilityNodeExecutionAdapter(capability_port or ExternalCapabilityPort(settings)),
            RemoteServerAgentNodeExecutionAdapter(control,
                secret=settings.server_agent_secret.get_secret_value(),
                allowed_hosts=settings.server_agent_allowed_hosts),
        ]))
    app.state.workflow_runtime_engine = engine
    app.state.workflow_runtime_worker = WorkflowRuntimeWorker(engine)
    app.state.workflow_request_signer = WorkflowRequestSigner(settings.webhook_secret.get_secret_value())
    app.state.workflow_server_agent_signer = WorkflowRequestSigner(settings.server_agent_secret.get_secret_value())
    app.include_router(control_router)
    app.include_router(runtime_router)

    @app.exception_handler(RuntimeError)
    async def external_unavailable(request: Request, error: RuntimeError):
        return JSONResponse(status_code=503, content={"detail": "Configured workflow execution service is unavailable"})

    @app.get("/api/health")
    async def health():
        return {"ok": True, "project": "workflow-center",
                "agentGatewayConfigured": bool(settings.gateway_base_url or agent_service),
                "registeredCapabilities": sorted(settings.capabilities),
                "workerEnabled": settings.enable_worker}

    if frontend_dist:
        directory = Path(frontend_dist).resolve(strict=True)
        if not (directory / "index.html").is_file():
            raise ValueError("frontend_dist must contain a built index.html")
        app.mount("/mod-runtime/workflow-center", StaticFiles(directory=directory, html=True), name="desk-frontend")
        app.mount("/", StaticFiles(directory=directory, html=True), name="frontend")
    return app


def main():
    import argparse
    import uvicorn
    parser = argparse.ArgumentParser(description="Independent organization workflow runtime")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=18960)
    parser.add_argument("--database-path", type=Path)
    parser.add_argument("--frontend-dist")
    parser.add_argument("--no-worker", action="store_true")
    args = parser.parse_args()
    settings = Settings()
    if args.database_path is not None:
        settings.database_path = args.database_path
    if args.no_worker:
        settings.enable_worker = False
    uvicorn.run(create_app(settings, args.frontend_dist), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
