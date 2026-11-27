"""Explicit, in-memory reuse of Claude's provider; no credential files are copied."""
from __future__ import annotations

from urllib.parse import urlsplit
from uuid import uuid4

from .claude_transport import ClaudeStream


async def from_claude(binary, workspace):
    environment, configured = ClaudeStream._provider_config()
    token = environment.get("ANTHROPIC_AUTH_TOKEN") or environment.get("ANTHROPIC_API_KEY")
    if not token:
        raise ValueError("Claude 未配置可复用的模型服务凭据")
    base = environment.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com").rstrip("/")
    url = urlsplit(base)
    if url.scheme not in {"http", "https"} or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError("Claude 模型服务地址格式不可复用")
    requested = environment.get("ANTHROPIC_MODEL") or configured or "default"
    alias = requested.removesuffix("[1m]")
    resolved = alias
    if not alias.startswith("claude-"):
        if not binary:
            raise ValueError("需要 Claude CLI 将当前模型别名解析为实际模型")
        connection = ClaudeStream(binary, workspace, str(uuid4()))
        try:
            catalog = await connection.start()  # Initialize only; never sends a model turn.
            resolved = next((m.get("resolvedModel") for m in catalog.get("models", []) if m.get("value") == alias), None)
        finally:
            await connection.close()
        if not resolved:
            raise ValueError("当前 Claude 模型别名未能解析，请指定实际模型后重试")
    if not base.endswith("/v1"):
        base += "/v1"
    headers = {"Authorization": "Bearer " + token} if environment.get("ANTHROPIC_AUTH_TOKEN") else {}
    model = {"name": "当前 Claude · " + resolved, "tool_call": True,
             "limit": {"context": 1000000 if requested.endswith("[1m]") else 200000, "output": 32000}}
    return {"model": "claude-service/" + resolved, "small_model": "claude-service/" + resolved,
            "enabled_providers": ["claude-service"], "provider": {"claude-service": {
                "name": "当前 Claude 模型服务", "npm": "@ai-sdk/anthropic",
                "options": {"baseURL": base, "apiKey": token, "headers": headers},
                "models": {resolved: model}}}}
