"""Short, tool-free CLI probes using existing credentials, never production context."""
import asyncio
import json
from pathlib import Path

from .codex_transport import disabled_mcp_overrides
from .claude_transport import ClaudeStream


async def probe_command(adapter, executable, workspace, prompt, output_path, model):
    env = {}
    if adapter.kind == "codex":
        inventory = await asyncio.create_subprocess_exec(
            executable, "mcp", "list", "--json", cwd=workspace,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            stdout, _ = await asyncio.wait_for(inventory.communicate(), 10)
            if inventory.returncode:
                raise RuntimeError("Codex 工具配置不可读，未发送测试")
            overrides = disabled_mcp_overrides(json.loads(stdout))
        finally:
            if inventory.returncode is None:
                inventory.kill()
                await inventory.wait()
        command = [executable, "exec", "--ephemeral", "--skip-git-repo-check",
                   "--sandbox", "read-only", "--color", "never", *overrides,
                   "--disable", "hooks", "--disable", "shell_tool",
                   "--disable", "unified_exec", "--disable", "image_generation",
                   "-c", 'model_reasoning_effort="low"',
                   "-c", "project_doc_max_bytes=0", "-c", 'web_search="disabled"',
                   "--output-last-message", str(output_path)]
        if model:
            command.extend(["--model", model])
        command.append("-")
    elif adapter.kind == "claude":
        env, configured_model = ClaudeStream._provider_config()
        command = [executable, "-p", "--output-format", "json", "--tools", "",
                   "--safe-mode",
                   "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
                   "--disable-slash-commands", "--no-session-persistence",
                   "--settings", '{"disableAllHooks":true}', "--permission-mode", "plan"]
        if model or configured_model:
            command.extend(["--model", model or configured_model])
    elif adapter.kind == "qoder":
        command = [executable, "--print", "--output-format", "text",
                   "--no-session-persistence", "--permission-mode", "default",
                   "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
                   "--setting-sources", "user", "--settings", '{"disableAllHooks":true,"hooks":{}}']
        if model:
            command.extend(["--model", model])
        command.extend(["--", prompt])
    elif adapter.kind == "gemini":
        # Override tools only in the disposable probe workspace, not user settings.
        directory = Path(workspace) / ".gemini"
        directory.mkdir()
        (directory / "settings.json").write_text(json.dumps({
            "tools": {"core": []}, "mcp": {"enabled": False},
            "hooksConfig": {"enabled": False},
        }))
        command = [executable, "--prompt", prompt, "--output-format", "json", "--extensions", "none"]
        if model:
            command.extend(["--model", model])
    else:
        command = [executable, "--base-url", adapter._minimax_base_url(), "--output", "json",
                   "--non-interactive", "text", "chat", "--message", prompt, "--max-tokens", "128"]
        if model:
            command.extend(["--model", model])
    return command, env


def probe_error(stdout, stderr):
    for raw in (stderr, stdout):
        try:
            data = json.loads(raw)
        except ValueError:
            continue
        error = data.get("error")
        if isinstance(error, dict) and isinstance(error.get("message"), str):
            if error.get("code") == 41:
                return "未配置 Gemini 登录方式或 API 凭据；程序已安装，但尚不能调用模型。未自动打开登录页。"
            return error["message"][:240]
        if data.get("is_error") and isinstance(data.get("result"), str):
            return data["result"][:240]
    lines = [line.strip() for line in stderr.splitlines() if line.strip() not in {"", "{", "}", "[", "]"}]
    return lines[-1][:240] if lines else "CLI 调用失败，未返回错误详情"


def probe_answer(kind, answer):
    """Read the CLI's response envelope, not log text or model self-identification."""
    if kind not in {"claude", "gemini", "minimax"}:
        return answer, None
    try:
        data = json.loads(answer)
    except ValueError:
        raise RuntimeError("CLI 未返回可识别的测试回执") from None
    if kind == "claude":
        if data.get("is_error"):
            raise RuntimeError(str(data.get("result") or "Claude 上游请求失败")[:240])
        models = list(data.get("modelUsage", {}))
        return str(data.get("result") or ""), models[0] if len(models) == 1 else None
    if kind == "gemini":
        if data.get("error"):
            raise RuntimeError("Gemini 上游请求失败")
        models = list(data.get("stats", {}).get("models", {}))
        return str(data.get("response") or ""), models[0] if len(models) == 1 else None
    if data.get("base_resp", {}).get("status_code", 0):
        raise RuntimeError("MiniMax：" + str(data["base_resp"].get("status_msg", "上游请求失败"))[:200])
    content = data.get("content", [])
    return "".join(item.get("text", "") for item in content if item.get("type") == "text"), data.get("model")
