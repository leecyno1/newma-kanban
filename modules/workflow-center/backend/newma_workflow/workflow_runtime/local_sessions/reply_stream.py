"""Visible reply text from native stdout, never reasoning or tool payloads."""
from __future__ import annotations

REPLY_CHARACTER_LIMIT = 1_000_000


class ReplyStream:
    def __init__(self, card):
        self.session = card["nativeId"]
        self.tool = card["tool"]
        self.identified = False
        self.invalid = False
        self.failed = False
        self.finished = False
        self.message = None
        self.block_types = {}
        self.parts = {}
        self.part_truncated = {}
        self.result = None
        self.result_truncated = False

    def _set_part(self, key, value):
        self.parts[key] = value[-REPLY_CHARACTER_LIMIT:]
        self.part_truncated[key] = len(value) > REPLY_CHARACTER_LIMIT

    def _append_part(self, key, value):
        combined = self.parts.get(key, '') + value
        self.part_truncated[key] = self.part_truncated.get(key, False) or len(combined) > REPLY_CHARACTER_LIMIT
        self.parts[key] = combined[-REPLY_CHARACTER_LIMIT:]

    def _set_result(self, value):
        self.result = value[-REPLY_CHARACTER_LIMIT:]
        self.result_truncated = len(value) > REPLY_CHARACTER_LIMIT

    @property
    def truncated(self):
        if self.result is not None:
            return self.result_truncated
        return any(self.part_truncated.values()) or sum(map(len, self.parts.values())) + max(0, len(self.parts) - 1) * 2 > REPLY_CHARACTER_LIMIT

    @property
    def text(self):
        if not self.identified or self.invalid:
            return ""
        return (self.result if self.result is not None else "\n\n".join(self.parts.values()))[-REPLY_CHARACTER_LIMIT:]

    def observe(self, row):
        if not isinstance(row, dict) or row.get("parent_tool_use_id"):
            return
        kind = row.get("type")
        identity = row.get("session_id") or row.get("sessionId") or row.get("thread_id")
        if self.tool in ("hermes", "qoder"):
            if kind == "system" and row.get("subtype") == "init":
                if identity != self.session:
                    self.invalid = True
                else:
                    self.identified = True
            elif (kind == "result" and identity != self.session) or (identity and identity != self.session):
                self.invalid = True
        elif identity:
            if identity != self.session:
                self.invalid = True
            else:
                self.identified = True
        if not self.identified or self.invalid:
            return
        if self.tool == "qoder":
            self._qoder(row, kind, identity)
            return
        if row.get("is_error") or kind in ("turn.failed", "error"):
            self.failed = True
        if self.tool == "codex":
            item = row.get("item") or {}
            if kind in ("item.updated", "item.completed") and item.get("type") == "agent_message" and isinstance(item.get("text"), str):
                self._set_part(str(item.get("id", "answer")), item["text"])
            if kind == "turn.completed":
                self.finished = True
        elif self.tool == "claude":
            if kind == "stream_event":
                event = row.get("event") or {}
                if event.get("type") == "message_start":
                    self.message = (event.get("message") or {}).get("id")
                index = event.get("index")
                if self.message and isinstance(index, int):
                    key = f"{self.message}:{index}"
                    block = event.get("content_block") or {}
                    delta = event.get("delta") or {}
                    if event.get("type") == "content_block_start" and block.get("type") == "text":
                        self._set_part(key, str(block.get("text", "")))
                    if event.get("type") == "content_block_delta" and delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                        self._append_part(key, delta["text"])
            elif kind == "assistant":
                message = row.get("message") or {}
                mid = message.get("id")
                if mid:
                    for index, block in enumerate(message.get("content") or []):
                        if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                            self._set_part(f"{mid}:{index}", block["text"])
            elif kind == "result":
                self.finished = True
                if isinstance(row.get("result"), str):
                    self._set_result(row["result"])
        elif self.tool == "hermes":
            if kind == "text" and isinstance(row.get("text"), str) and not self.finished:
                self._append_part("answer", row["text"])
            elif kind == "result":
                self.finished = True
                if type(row.get("exit_code")) is not int or row["exit_code"] != 0 or row.get("error"):
                    self.failed = True
                self._set_result(row["text"] if isinstance(row.get("text"), str) else "")

    def _qoder(self, row, kind, identity):
        if self.finished:
            return
        if kind == "error" or row.get("is_error"):
            self.failed = True
        if kind == "result":
            self.finished = True
            self.failed = self.failed or identity != self.session or row.get("subtype") != "success" or row.get("is_error") is not False
            self._set_result(row["result"] if isinstance(row.get("result"), str) else "")
        elif kind == "stream_event" and isinstance(row.get("event"), dict):
            event = row["event"]
            if event.get("type") == "message_start":
                message = event.get("message")
                self.message = message.get("id") if isinstance(message, dict) else None
                self.block_types = {}
            elif event.get("type") == "content_block_start" and isinstance(event.get("index"), int):
                block = event.get("content_block")
                if isinstance(block, dict): self.block_types[event["index"]] = block.get("type")
            elif event.get("type") == "content_block_delta":
                index, delta = event.get("index"), event.get("delta")
                if isinstance(self.message, str) and self.block_types.get(index) == "text" and isinstance(delta, dict) and delta.get("type") == "text_delta" and isinstance(delta.get("text"), str):
                    key = f"{self.message}:{index}"
                    self._append_part(key, delta["text"])
        elif kind == "assistant" and isinstance(row.get("message"), dict):
            message = row["message"]
            mid, content = message.get("id"), message.get("content")
            if not isinstance(mid, str) or not isinstance(content, list): return
            for index, block in enumerate(content):
                if not isinstance(block, dict) or block.get("type") != "text" or not isinstance(block.get("text"), str): continue
                value, key = block["text"][-REPLY_CHARACTER_LIMIT:], f"{mid}:{index}"
                if mid == self.message:
                    matches = [f"{mid}:{i}" for i, typ in self.block_types.items() if typ == "text" and self.parts.get(f"{mid}:{i}") and value.startswith(self.parts[f"{mid}:{i}"])]
                    exact = [candidate for candidate in matches if self.parts[candidate] == value]
                    if exact or len(matches) == 1: key = exact[-1] if exact else matches[0]
                self._set_part(key, block["text"])

    def finish(self):
        if not self.identified or self.invalid:
            raise ValueError("工具未确认原会话身份，结果未确认；请检查原工具，勿自动重发")
        if self.failed or not self.finished or not self.text:
            raise ValueError("工具未返回成功结论；请检查原会话，勿自动重发")
        return self.text
