"""Create an isolated OpenClaw configuration using the selected Claude service."""
from __future__ import annotations

import re
from pathlib import Path
from urllib.parse import urlsplit


def build_claude_provider(environment, model, workspace, models=None):
    bearer = environment.get("ANTHROPIC_AUTH_TOKEN")
    token = bearer or environment.get("ANTHROPIC_API_KEY")
    if not isinstance(token, str) or not token.strip():
        raise ValueError("Claude 模型服务凭据不可用")
    base = environment.get("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
    if not isinstance(base, str) or any(char.isspace() for char in base):
        raise ValueError("Claude 模型服务地址无效")
    try:
        parsed = urlsplit(base)
        if (parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password
                or parsed.query or parsed.fragment or parsed.port is not None and not 1 <= parsed.port <= 65535):
            raise ValueError("invalid URL")
    except ValueError:
        raise ValueError("Claude 模型服务地址无效") from None
    if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/+\[\]-]{0,127}", model):
        raise ValueError("Claude 模型标识无效")
    if models is not None:
        if (not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/+-]{0,112}", model)
                or not isinstance(models, (list, tuple)) or len(models) > 32
                or any(not isinstance(item, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/+-]{0,112}", item) for item in models)
                or len(set(models)) != len(models)):
            raise ValueError("Claude 模型列表无效")
        choices = [model, *(item for item in models if item != model)]
    else:
        choices = [model]
    workspace = Path(workspace)
    if not workspace.is_absolute() or not workspace.is_dir():
        raise ValueError("OpenClaw 工程目录不可用")
    base = base.rstrip("/")
    if base.endswith("/v1"):
        base = base[:-3]
    provider = {
        "baseUrl": base, "api": "anthropic-messages", "authHeader": bool(bearer),
        "apiKey": {"source": "env", "provider": "default", "id": "NEWMA_DESK_OPENCLAW_MODEL_KEY"},
        "models": [{"id": item, "name": item, "input": ["text"]} for item in choices],
    }
    config = {
        "gateway": {"mode": "local", "bind": "loopback", "auth": {"mode": "token"}, "controlUi": {"enabled": False}},
        "agents": {"defaults": {"workspace": str(workspace.resolve()), "model": {"primary": "claude-service/" + model},
                               "heartbeat": {"every": "0m"}}},
        "models": {"mode": "replace", "providers": {"claude-service": provider}},
        "tools": {"profile": "minimal"}, "plugins": {"enabled": False}, "browser": {"enabled": False}, "cron": {"enabled": False},
        "discovery": {"mdns": {"mode": "off"}}, "update": {"checkOnStart": False},
    }
    return config, {"NEWMA_DESK_OPENCLAW_MODEL_KEY": token}
