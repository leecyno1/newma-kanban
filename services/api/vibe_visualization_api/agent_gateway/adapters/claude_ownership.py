"""Positive ownership checks for Claude's shared transcript, which has no native writer lease."""
import json
from pathlib import Path
import shlex
import subprocess


class ClaudeOwnershipError(ValueError):
    pass


class ClaudeSessionBusy(ClaudeOwnershipError):
    pass


def assert_session_available(session_id, config_dir, *, exclude_pid=None):
    """Check live CLI identities; never retain command text or read process environments/TTYs.

    This detects known owners, not a cross-IDE atomic lease. An unregistered
    interactive CLI can still change sessions after this check.
    """
    try:
        output = subprocess.run(["ps", "-axo", "pid=,command="], capture_output=True, text=True, timeout=3, check=True)
    except (OSError, subprocess.SubprocessError):
        raise ClaudeOwnershipError("暂时无法核验 Claude 会话占用，本次未发送；请稍后手动重试") from None
    processes = {}
    for line in output.stdout.splitlines():
        parts = line.strip().split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit() or int(parts[0]) == exclude_pid:
            continue
        if "claude" not in parts[1].lower():
            continue
        try:
            args = shlex.split(parts[1])
        except ValueError:
            continue
        if not args:
            continue
        executable = Path(args[0]).name
        if executable != "claude" and not (executable == "node" and len(args) > 1 and "@anthropic-ai/claude-code" in args[1]):
            continue
        identities = set()
        for index, arg in enumerate(args[1:], 1):
            if arg in {"--resume", "-r", "--session-id"} and index + 1 < len(args):
                identities.add(args[index + 1])
            elif arg.startswith(("--resume=", "--session-id=")):
                identities.add(arg.split("=", 1)[1])
        processes[int(parts[0])] = identities
    # Interactive session switches do not update argv; prefer their current registry.
    for path in (Path(config_dir) / "sessions").glob("*.json"):
        try:
            record = json.loads(path.read_text())
            if (isinstance(record, dict) and type(record.get("pid")) is int
                    and record["pid"] in processes and isinstance(record.get("sessionId"), str) and record["sessionId"]):
                processes[record["pid"]] = {record["sessionId"]}
        except (OSError, ValueError):
            continue
    if any(session_id in identities for identities in processes.values()):
        raise ClaudeSessionBusy("此 Claude 会话仍由其他窗口或连接占用。请先在原窗口结束并释放该会话，再手动重试；本次需求未发送，不会自动重发。")
