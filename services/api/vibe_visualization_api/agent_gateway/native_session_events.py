"""Observe provider hooks/routes; never infer session identity from TUI text.

SessionStart fork can describe a background copy, not the foreground session.
This metadata is an observation, not authority to rebind a card or grant access.
Reference: https://code.claude.com/docs/en/hooks (PostModelSwitch: >=2.1.251).
"""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
import time


def claude_event_command(path):
    return shlex.join([sys.executable, "-I", str(Path(__file__).resolve()), str(path)])


def claude_event_args(command, path):
    hook = {"type": "command", "command": claude_event_command(path), "timeout": 2}
    settings = {"hooks": {
        "SessionStart": [{"matcher": "startup|resume|clear|compact", "hooks": [hook]}],
        "PostModelSwitch": [{"hooks": [hook]}],
    }}
    return [*command, "--settings", json.dumps(settings, separators=(",", ":"))]


def opencode_event_environment(binary, path, environment):
    """Add a process-local TUI plugin for the explicitly verified npm version.

    OPENCODE_TUI_CONFIG is additive to normal global/project plugin discovery.
    Never replace an existing explicit override or alter user config files.
    Source: anomalyco/opencode v1.19.4, packages/opencode/src/config/tui.ts
    and packages/plugin/src/tui.ts (public route/lifecycle API).
    """
    if environment.get("OPENCODE_TUI_CONFIG") or environment.get("OPENCODE_PURE", "").lower() not in {"", "0", "false"}:
        return None
    try:
        supported = False
        for parent in Path(binary).resolve().parents:
            manifest = parent / "package.json"
            if not manifest.is_file():
                continue
            package = json.loads(manifest.read_text())
            if not isinstance(package, dict):
                return None
            if package.get("name") in {"opencode-ai", "opencode-darwin-arm64", "opencode-darwin-x64",
                    "opencode-linux-arm64", "opencode-linux-x64"}:
                supported = package.get("version") == "1.19.4"
            break
        if not supported:
            return None
        path = Path(path)
        # Freeze the observer alongside the worker, including across Gateway
        # restarts; no import from a mutable business project or user config.
        plugin = path.with_suffix(".observer.mjs")
        plugin.write_bytes(Path(__file__).with_name("opencode_session_observer.mjs").read_bytes())
        plugin.chmod(0o600)
        config = path.with_suffix(".tui.json")
        config.write_text(json.dumps({"plugin": [[plugin.as_uri(), {"eventPath": str(path)}]]}))
        config.chmod(0o600)
        return {"OPENCODE_TUI_CONFIG": str(config)}
    except (OSError, ValueError, TypeError):
        return None


class NativeSessionEvents:
    def __init__(self, path):
        self.path = Path(path)
        self.checked, self.signature, self.value = 0, None, None
        self.inactive_at = None

    def read(self, *, force=False):
        now = time.monotonic()
        if not force and now - self.checked < .5:
            return self.value
        self.checked = now
        try:
            stat = self.path.stat()
            signature = (stat.st_ino, stat.st_mtime_ns, stat.st_size)
            if signature != self.signature:
                with self.path.open() as stream:
                    value = json.loads(stream.read(4096))
                if (isinstance(value, dict) and value.get("inactive") is True
                        and set(value) == {"inactive", "observedAt"} and type(value["observedAt"]) is int):
                    self.signature, self.value = signature, None
                    self.inactive_at = value["observedAt"]
                    return None
                if not _valid(value):
                    return self.value
                self.signature, self.value = signature, value
                self.inactive_at = None
        except (OSError, ValueError, TypeError):
            pass  # Missing/disabled hooks are not evidence of a session change.
        return self.value


def _valid(value):
    return (isinstance(value, dict) and isinstance(value.get("nativeId"), str)
            and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}", value["nativeId"])
            and isinstance(value.get("cwd"), str) and value["cwd"].startswith("/")
            and len(value["cwd"]) <= 2000 and type(value.get("observedAt")) is int
            and ("model" not in value or isinstance(value["model"], str) and len(value["model"]) <= 250))


def record_event(path, event):
    if not isinstance(event, dict) or event.get("agent_id"):
        return
    kind = event.get("hook_event_name")
    if kind not in {"SessionStart", "PostModelSwitch"}:
        return
    if kind == "SessionStart" and event.get("source") not in {"startup", "resume", "clear", "compact"}:
        return
    value = {"nativeId": event.get("session_id"), "cwd": event.get("cwd"), "observedAt": time.time_ns() // 1_000_000}
    if not _valid(value):
        return
    value["cwd"] = str(Path(value["cwd"]).resolve())
    # Serialize short metadata writes only; no transcript, prompt, provider
    # credential, output, hook stdout, approval or model call is captured.
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        previous = NativeSessionEvents(path).read(force=True)
        same = previous and previous["nativeId"] == value["nativeId"]
        if kind == "PostModelSwitch" and not same:
            return
        if previous:
            # HTTP and socket observations use this clock to reject late state.
            value["observedAt"] = max(value["observedAt"], previous["observedAt"] + 1)
        model = event.get("to_model") if kind == "PostModelSwitch" else event.get("model")
        if isinstance(model, str) and 0 < len(model) <= 250:
            value["model"] = model
        elif same and previous.get("model"):
            value["model"] = previous["model"]
        descriptor, temporary = tempfile.mkstemp(prefix=".event-", dir=path.parent)
        try:
            with os.fdopen(descriptor, "w") as stream:
                json.dump(value, stream, ensure_ascii=False)
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)


if __name__ == "__main__":
    try:
        record_event(Path(sys.argv[1]), json.loads(sys.stdin.read(65536)))
    except (OSError, ValueError, TypeError, IndexError):
        pass  # Observability must not block the CLI or inject model context.
