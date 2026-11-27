"""Keep only board-owned Codex connections that still own background commands."""
from __future__ import annotations

import asyncio
import json
from collections import OrderedDict
from dataclasses import dataclass, field
from pathlib import Path


class CommandOutputTails:
    """Small connection-local tails, including notifications after turn completion."""
    def __init__(self):
        self.records = OrderedDict()

    def observe(self, method, params):
        if method == "item/commandExecution/outputDelta":
            self.append(params)
        elif method in {"item/started", "item/completed"} and isinstance(params, dict):
            item = params.get("item")
            if isinstance(item, dict) and item.get("type") == "commandExecution":
                self.append({"threadId": params.get("threadId"), "itemId": item.get("id"),
                             "delta": item.get("aggregatedOutput")}, replace=True)

    def append(self, params, *, replace=False):
        if not isinstance(params, dict) or any(not isinstance(params.get(key), str) for key in ("threadId", "itemId", "delta")):
            return
        key = (params["threadId"], params["itemId"])
        if any(not value or len(value) > 512 for value in key):
            return
        old = self.records.pop(key, {"text": "", "truncated": False})
        delta = params["delta"]
        prefix = "" if replace else old["text"]
        self.records[key] = {"text": (prefix + delta[-48000:])[-48000:],
                             "truncated": old["truncated"] or len(prefix) + len(delta) > 48000,
                             "aggregate": replace or old.get("aggregate", False)}
        while len(self.records) > 16:
            self.records.popitem(last=False)

    def needs_initial(self, thread_id, item_id):
        record = self.records.get((thread_id, item_id), {})
        return not record.get("aggregate") and not record.get("truncated")

    def read(self, thread_id, item_id, initial=None):
        record = self.records.get((thread_id, item_id), {"text": None, "truncated": False})
        if initial is not None and self.needs_initial(thread_id, item_id):
            text = initial["text"] + (record["text"] or "")
            return {"text": text[-48000:], "truncated": initial["truncated"] or len(text) > 48000}
        return {key: record[key] for key in ("text", "truncated")}


def read_initial_command_output(path, thread_id, item_id, process_id, command, workspace):
    """Read only a matched exec_command result from the native-owned rollout."""
    limit = 2 * 1024 * 1024
    try:
        source = Path(path)
        if not source.is_absolute() or source.suffix != ".jsonl":
            return None
        with source.open("rb") as stream:
            header = stream.readline(limit + 1)
            if len(header) > limit:
                return None
            meta = json.loads(header)
            payload = meta.get("payload", {})
            if (meta.get("type") != "session_meta" or payload.get("id") != thread_id
                    or not isinstance(payload.get("cwd"), str) or not Path(payload["cwd"]).is_absolute()
                    or Path(payload["cwd"]).resolve() != Path(workspace).resolve()):
                return None
            header_end = stream.tell()
            end = stream.seek(0, 2)
            start = max(header_end, end - limit)
            stream.seek(start)
            if start > header_end:
                stream.readline(limit)  # The first tail line may be partial.
            lines = stream.read(limit).splitlines()
        calls, outputs = [], []
        for line in lines:
            try:
                record = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if not isinstance(record, dict) or record.get("type") != "response_item":
                continue
            item = record.get("payload")
            if not isinstance(item, dict) or item.get("call_id") != item_id:
                continue
            if item.get("type") == "function_call":
                try:
                    arguments = json.loads(item.get("arguments", ""))
                    calls.append(item.get("name") == "exec_command" and isinstance(arguments, dict) and arguments.get("cmd") == command)
                except (ValueError, TypeError):
                    calls.append(False)
            elif item.get("type") == "function_call_output":
                outputs.append(item.get("output"))
        if calls != [True] or len(outputs) != 1 or not isinstance(outputs[0], str):
            return None
        metadata, separator, text = outputs[0].partition("\nOutput:\n")
        if not separator or f"Process running with session ID {process_id}" not in metadata.splitlines():
            return None
        return {"text": text[-48000:], "truncated": len(text) > 48000 or "Warning: truncated output" in metadata}
    except (OSError, ValueError, TypeError, AttributeError):
        return None


def background_page(page):
    if (not isinstance(page, dict) or not isinstance(page.get("data"), list) or len(page["data"]) > 50
            or page.get("nextCursor") is not None and not isinstance(page["nextCursor"], str)):
        raise ValueError("原生后台命令列表暂不可读")
    rows = []
    for item in page["data"]:
        if (not isinstance(item, dict) or any(not isinstance(item.get(key), str) or not item[key]
                for key in ("itemId", "processId", "command", "cwd"))):
            raise ValueError("原生后台命令身份不完整，请重新读取")
        row = {key: item[key] for key in ("itemId", "processId", "command", "cwd")}
        for key in ("cpuPercent", "rssKb"):
            value = item.get(key)
            if type(value) in (int, float) and 0 <= value < float("inf"):
                row[key] = value
        rows.append(row)
    return {"data": rows, "nextCursor": page.get("nextCursor")}


@dataclass
class BackgroundSession:
    task_id: str
    key: tuple
    workspace: Path
    connection: object
    thread_id: str
    background_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    mcp_servers: tuple[str, ...] = ()


class CodexBackgroundSessions:
    def __init__(self):
        self.sessions = {}

    def get(self, task_id):
        item = self.sessions.get(task_id)
        process = getattr(item.connection, "process", None) if item else None
        return item if item and (process is None or process.returncode is None) else None

    async def keep(self, task_id, key, workspace, turn, *, mcp_servers=()):
        page = background_page(await turn.connection.request("thread/backgroundTerminals/list", {"threadId": turn.thread_id, "limit": 50}))
        if not page["data"] and not page["nextCursor"]:
            return False
        await turn.connection.suspend_events()
        self.sessions[task_id] = BackgroundSession(task_id, key, Path(workspace).resolve(), turn.connection, turn.thread_id,
            turn.background_lock, tuple(mcp_servers))
        return True

    async def restore(self, item):
        # A rejected/pre-submission next turn must not kill the old commands or
        # transfer their controls to a turn that never started.
        await item.connection.suspend_events()
        self.sessions[item.task_id] = item

    async def take(self, key, workspace, thread_id, *, disable_hooks, operation=None):
        item = next((item for item in self.sessions.values() if item.key == key), None)
        if not item:
            return None
        async with item.background_lock:
            if self.sessions.get(item.task_id) is not item:
                return None
            if item.thread_id != thread_id or item.workspace != Path(workspace).resolve():
                raise ValueError("保留的后台连接与当前会话或工程不一致，尚未发送需求")
            if operation:
                raise ValueError("本卡仍有后台命令，请先停止后台命令再整理上下文或审查")
            if bool(getattr(item.connection, "disable_hooks", False)) != disable_hooks:
                raise ValueError("本卡后台命令仍由原连接管理，请先停止后台命令再切换审查或连接模式")
            self.sessions.pop(item.task_id)
            process = getattr(item.connection, "process", None)
            if process is not None and process.returncode is not None:
                await item.connection.close()
                return None
            item.connection.resume_events()
            return item

    async def release_empty(self, item, page):
        if isinstance(item, BackgroundSession) and not page["data"] and not page["nextCursor"] and self.sessions.get(item.task_id) is item:
            self.sessions.pop(item.task_id)
            await item.connection.close()

    def cards(self):
        return {item.key[-1] for item in list(self.sessions.values()) if self.get(item.task_id)}

    async def close(self):
        items, self.sessions = list(self.sessions.values()), {}
        await asyncio.gather(*(item.connection.close() for item in items))
