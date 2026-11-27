"""宿主侧的 Agent 调用参数读取器（架构评审 P1-5）。

值只有一份来源：创作项目 `configs/agent_policies.yaml` 的 `invocation` 段。
`newma_creator_control.py agent-policies` 已经把它解析成 JSON（hook 是绝对路径、
超时已按 `timeouts` 解析），这里只做"取一份缓存好的 JSON"，不重新解释规则，
宿主里也不保存任何副本——否则又变成两份真相，改一处漏一处。

两条通道的分工：
- 生产节点 worker（创作项目内）直接用 `agent_policies.invocation_policy()`；
- 控制台交互改稿（宿主 agent_gateway）用本模块拿同一份 JSON 拼命令行。

`interactive_edit` 的 `toolsPolicy` 是 `host_default`：宿主这条通道不裁剪工具集，
交互改稿要用宿主自己的内建工具；真正的边界是 Bash hook（只读取数放行，
凭据/发布/破坏性操作拒绝）。`timeoutSeconds` 是契约值，用来发现
`NEWMA_DESK_AGENT_TIMEOUT_SECONDS` 配小了，不是覆盖宿主的超时设置。

创作项目不可解析时返回 None，调用方按原来的行为兜底，不让改稿功能挂掉。
"""
from __future__ import annotations

import json
import logging
import shlex
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


logger = logging.getLogger(__name__)

PROFILE = "interactive_edit"
CACHE_SECONDS = 300.0
FETCH_TIMEOUT_SECONDS = 25
CONTROL_SCRIPT = ("scripts", "newma_creator_control.py")

_CACHE: dict[str, tuple[float, "AgentInvocationPolicy | None"]] = {}
_CACHE_LOCK = threading.Lock()


@dataclass(frozen=True)
class AgentInvocationPolicy:
    """一条通道的调用参数；字段名与创作项目 `to_json()` 的输出对齐。"""

    profile: str
    schema: str
    adapter: str
    output_format: str
    print_mode: bool
    session_persistence: bool
    max_output_tokens: int
    permission_write: str
    permission_read: str
    tools: tuple[str, ...]
    tools_policy: str
    hooks: tuple[dict[str, Any], ...]
    timeout_seconds: int | None
    research_scope: str
    forbidden_research_scopes: tuple[str, ...]
    prompt_header: tuple[str, ...]

    def permission_mode(self, *, allow_write: bool) -> str:
        return self.permission_write if allow_write else self.permission_read

    def hook(self, name: str) -> dict[str, Any] | None:
        return next((item for item in self.hooks if item.get("name") == name), None)

    def permission_request_matchers(
        self,
        python_executable: str,
        extra_hook_args: tuple[str, ...] = (),
    ) -> list[dict[str, Any]]:
        """拼 qodercli `--settings` 里的 PermissionRequest 段。

        hook 脚本本身只允许只读取数命令；`extra_hook_args` 用来把当前工作区
        追加进 hook 的允许根（脚本支持从 argv 追加）。脚本不存在的条目直接跳过，
        免得把一条跑不起来的 hook 写进命令行。
        """
        matchers = []
        for hook in self.hooks:
            script = str(hook.get("script") or "")
            if not script or not Path(script).is_file():
                logger.info("invocation policy hook missing, skipped: %s", script)
                continue
            matchers.append({
                "matcher": str(hook.get("matcher") or "Bash"),
                "hooks": [{
                    "type": "command",
                    "command": shlex.join([python_executable, script, *extra_hook_args]),
                    "timeout": int(hook.get("timeoutSeconds") or 10),
                }],
            })
        return matchers


def from_payload(payload: Any) -> AgentInvocationPolicy | None:
    """把 `agent-policies` 的 JSON 转成策略对象；结构不对就返回 None。"""
    if not isinstance(payload, dict):
        return None
    invocation = payload.get("invocation")
    if not isinstance(invocation, dict):
        return None
    profiles = invocation.get("profiles")
    spec = (profiles or {}).get(PROFILE) if isinstance(profiles, dict) else None
    if not isinstance(spec, dict):
        return None
    permissions = spec.get("permissionMode") if isinstance(spec.get("permissionMode"), dict) else {}
    hooks = tuple(
        dict(item) for item in (spec.get("hooks") or [])
        if isinstance(item, dict) and str(item.get("script") or "")
    )
    timeout = spec.get("timeoutSeconds")
    return AgentInvocationPolicy(
        profile=str(spec.get("profile") or PROFILE),
        schema=str(spec.get("schema") or invocation.get("schema") or ""),
        adapter=str(spec.get("adapter") or invocation.get("adapter") or "qoder-cli"),
        output_format=str(spec.get("outputFormat") or "text"),
        print_mode=bool(spec.get("printMode", True)),
        session_persistence=bool(spec.get("sessionPersistence", False)),
        max_output_tokens=int(spec.get("maxOutputTokens") or 48000),
        permission_write=str(permissions.get("write") or "accept_edits"),
        permission_read=str(permissions.get("read") or "default"),
        tools=tuple(str(item) for item in (spec.get("tools") or [])),
        tools_policy=str(spec.get("toolsPolicy") or "host_default"),
        hooks=hooks,
        timeout_seconds=int(timeout) if isinstance(timeout, (int, float)) else None,
        research_scope=str(spec.get("researchScope") or ""),
        forbidden_research_scopes=tuple(str(item) for item in (spec.get("forbiddenResearchScopes") or [])),
        prompt_header=tuple(str(item) for item in (spec.get("promptHeader") or [])),
    )


def fetch(workspace: Path) -> AgentInvocationPolicy | None:
    """向创作项目要一次已解析的策略 JSON（不走缓存，供测试与手动刷新用）。"""
    script = Path(workspace).joinpath(*CONTROL_SCRIPT)
    if not script.is_file():
        return None
    python = Path(workspace) / ".venv" / "bin" / "python"
    if not python.is_file():
        python = Path(sys.executable)
    try:
        result = subprocess.run(
            [str(python), str(script), "agent-policies"],
            cwd=str(workspace),
            capture_output=True,
            text=True,
            timeout=FETCH_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        logger.info("invocation policy fetch failed for %s: %s", workspace, error)
        return None
    if result.returncode:
        logger.info("invocation policy fetch returned %s for %s", result.returncode, workspace)
        return None
    try:
        payload = json.loads(result.stdout)
    except ValueError:
        logger.info("invocation policy fetch returned invalid JSON for %s", workspace)
        return None
    policy = from_payload(payload)
    if policy is None:
        logger.info("invocation policy payload has no %s profile for %s", PROFILE, workspace)
    return policy


def load(workspace: Path | str | None, *, force: bool = False) -> AgentInvocationPolicy | None:
    """带缓存地取交互改稿通道的策略；拿不到就返回 None（调用方兜底）。"""
    if workspace is None:
        return None
    root = Path(workspace).expanduser()
    key = str(root)
    now = time.monotonic()
    with _CACHE_LOCK:
        cached = _CACHE.get(key)
        if cached is not None and not force and now - cached[0] < CACHE_SECONDS:
            return cached[1]
    policy = fetch(root)
    with _CACHE_LOCK:
        _CACHE[key] = (now, policy)
    return policy


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()
