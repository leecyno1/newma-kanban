"""Explicit external Gateway adapters, without a second Agent implementation."""
from pathlib import Path
import sqlite3
from urllib.parse import quote

import httpx
from pydantic import BaseModel, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

from newma_workflow.agent_contract import AgentTask, AgentTaskCreate
from newma_workflow.agent_errors import InvalidTaskStateError, TaskNotFoundError


class Capability(BaseModel):
    service_id: str = Field(pattern=r"^[a-z][a-z0-9-]{1,63}$")
    permission: str = "read"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="WORKFLOW_", extra="ignore")
    database_path: Path = Path.home() / ".local/state/newma-workflow/workflow.sqlite3"
    gateway_base_url: str = ""
    gateway_token: SecretStr = SecretStr("")
    gateway_instance_id: str = ""
    capabilities: dict[str, Capability] = Field(default_factory=dict)
    http_allowed_permissions: str = "read"
    webhook_secret: SecretStr = SecretStr("")
    server_agent_secret: SecretStr = SecretStr("")
    server_agent_allowed_hosts: str = ""
    enable_worker: bool = True


def headers(settings: Settings):
    value = {"Accept": "application/json"}
    if token := settings.gateway_token.get_secret_value():
        value["Authorization"] = f"Bearer {token}"
    if settings.gateway_instance_id:
        value["X-Newma-Desk-Instance-Id"] = settings.gateway_instance_id
    return value


class ExternalAgentTaskService:
    """Task execution stays in the configured Gateway. Persist only scope IDs."""

    def __init__(self, settings: Settings, *, transport=None):
        self.settings = settings
        self.transport = transport
        with sqlite3.connect(settings.database_path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS workflow_gateway_scopes "
                       "(task_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL)")

    async def _request(self, method, suffix, user_id, workspace_id, body=None):
        if not self.settings.gateway_base_url:
            raise RuntimeError("Agent Gateway is not configured")
        try:
            async with httpx.AsyncClient(timeout=15, follow_redirects=False, trust_env=False,
                                         transport=self.transport) as client:
                response = await client.request(method,
                    self.settings.gateway_base_url.rstrip("/") + "/api/agent/tasks" + suffix,
                    headers={**headers(self.settings), "X-User-Id": user_id,
                             "X-Workspace-Id": workspace_id}, json=body)
                if response.status_code == 404:
                    raise TaskNotFoundError("Agent task not found")
                if response.status_code == 409:
                    raise InvalidTaskStateError("Agent task cannot be cancelled")
                response.raise_for_status()
                return AgentTask.model_validate(response.json())
        except (httpx.HTTPError, ValueError) as error:
            raise RuntimeError("Agent Gateway is unavailable or returned an invalid task") from error

    async def create(self, request: AgentTaskCreate, *, workspace_id: str):
        task = await self._request("POST", "", request.user_id, workspace_id,
                                   request.model_dump(mode="json", by_alias=True))
        with sqlite3.connect(self.settings.database_path) as db:
            db.execute("INSERT INTO workflow_gateway_scopes VALUES (?, ?, ?)",
                       (task.id, request.user_id, workspace_id))
        return task

    async def _scoped(self, task_id, *, cancel=False):
        with sqlite3.connect(self.settings.database_path) as db:
            scope = db.execute("SELECT user_id, workspace_id FROM workflow_gateway_scopes "
                               "WHERE task_id = ?", (task_id,)).fetchone()
        if scope is None:
            raise TaskNotFoundError("Agent task not found")
        return await self._request("POST" if cancel else "GET",
                                   "/" + quote(task_id, safe="") + ("/cancel" if cancel else ""),
                                   *scope)

    async def get(self, task_id):
        return await self._scoped(task_id)

    async def cancel(self, task_id):
        return await self._scoped(task_id, cancel=True)


class ExternalCapabilityPort:
    def __init__(self, settings: Settings, *, transport=None):
        self.settings = settings
        self.transport = transport

    def invoke(self, *, capability_id, service_id, input_data, timeout_seconds):
        configured = self.settings.capabilities.get(capability_id)
        if configured is None or (service_id and service_id != configured.service_id):
            raise ValueError("Data capability is not registered for this service")
        allowed = self.settings.http_allowed_permissions.split(",")
        if configured.permission not in {item.strip() for item in allowed}:
            raise ValueError("Data capability permission is not allowed")
        if not self.settings.gateway_base_url:
            raise RuntimeError("Data Gateway is not configured")
        try:
            with httpx.Client(timeout=min(timeout_seconds, 300), follow_redirects=False,
                              trust_env=False, transport=self.transport) as client:
                response = client.post(self.settings.gateway_base_url.rstrip("/")
                    + f"/api/data-services/{configured.service_id}/invoke/{quote(capability_id, safe='')}",
                    headers=headers(self.settings), json=input_data)
                response.raise_for_status()
                result = response.json()
        except (httpx.HTTPError, ValueError) as error:
            raise RuntimeError("Data Gateway is unavailable or returned invalid data") from error
        return {"capabilityId": capability_id, "serviceId": configured.service_id,
                "permission": configured.permission, "data": result}
