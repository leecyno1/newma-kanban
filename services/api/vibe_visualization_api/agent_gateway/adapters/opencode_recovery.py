"""Read-only continuity after missing SSE events, on the same owned server.

OpenCode has no durable SSE replay cursor. Do not mix recovered full text with
buffered deltas: reconnected notifications wake native snapshots, never append
possibly overlapping text. Timed polling remains the fallback for lost hints.
"""
from __future__ import annotations

import asyncio
from collections import deque
from pathlib import Path

from .opencode_transport import OpenCodeRequestError


class OpenCodeRecovery:
    interval = 1.0
    audit_interval = 15.0
    notification_interval = .1
    reconnect_interval = 3.0

    @classmethod
    async def audit(cls, connection, turn):
        """Check small status/decision indexes without blocking the live stream.

        A healthy heartbeat is not proof that every logical event arrived. Do
        not read message history unless these indexes disagree with this turn.
        """
        while True:
            await asyncio.sleep(cls.audit_interval)
            try:
                async with asyncio.timeout(5):
                    statuses = await connection.request("GET", "/session/status")
                    if not isinstance(statuses, dict):
                        continue
                    status = statuses.get(turn.thread_id, {"type": "idle"})
                    if not isinstance(status, dict) or status.get("type") not in {"idle", "busy", "retry"}:
                        continue
                    changed = status["type"] == "idle"
                    if not changed:
                        for endpoint, known in (("/permission", turn.approvals), ("/question", turn.questions)):
                            items = await connection.request("GET", endpoint)
                            if not isinstance(items, list) or any(not isinstance(item, dict) for item in items):
                                continue
                            pending = {item.get("id") for item in items if item.get("sessionID") == turn.thread_id}
                            expected = {item.native_id for item in known.values() if item.status in {"pending", "unconfirmed"}}
                            if pending != expected:
                                changed = True
                                break
            except (ConnectionError, OpenCodeRequestError, TimeoutError):
                # This auxiliary check must not interrupt a working SSE stream
                # or extend the model's progress timeout on repeated failure.
                continue
            if changed:
                connection.events.put_nowait({"type": "_desk/reconcile", "properties": {"sessionID": turn.thread_id}})
                return

    def __init__(self, connection, session_id, workspace):
        self.connection, self.session_id = connection, session_id
        self.workspace = Path(workspace).resolve()
        self.buffer, self.seen = deque(), {}
        self.next_poll, self.failures = 0, 0
        self.last_poll, self.next_reconnect = 0, 0

    async def next_event(self, message_id, *, stopping=False, decision_stopped=False):
        while True:
            if self.buffer:
                return self.buffer.popleft()
            now = asyncio.get_running_loop().time()
            if now >= self.next_reconnect:
                self.connection.resume_events()
                self.next_reconnect = now + self.reconnect_interval
            # Local approval/question receipts and cancellation remain responsive.
            try:
                event = self._local_event(self.connection.events.get_nowait())
                if event is not None:
                    return event
            except asyncio.QueueEmpty:
                pass
            delay = self.next_poll - asyncio.get_running_loop().time()
            if delay > 0:
                try:
                    event = self._local_event(await asyncio.wait_for(self.connection.events.get(), delay))
                    if event is not None:
                        return event
                    continue
                except TimeoutError:
                    pass
            try:
                await self._snapshot(message_id, stopping=stopping, decision_stopped=decision_stopped)
                self.failures = 0
            except (ConnectionError, OpenCodeRequestError, TimeoutError):
                self.failures += 1
                if self.failures >= 3:
                    raise ConnectionError("OpenCode 原端状态连续不可读取，结果待核验；没有重发任务") from None
            self.last_poll = asyncio.get_running_loop().time()
            self.next_poll = self.last_poll + self.interval

    def _local_event(self, event):
        if event is None:
            return None  # A failed reconnect cannot end a readable native turn.
        kind, data = event.get("type", ""), event.get("properties", {})
        # A decision or abort can immediately unblock native execution. Do not
        # make the user wait for the remainder of the fallback poll interval.
        if kind in {"_desk/approvalResolved", "_desk/questionResolved", "_desk/interruptReady"}:
            self.next_poll = 0
        if kind.startswith("_desk/"):
            return event
        source = data.get("part") or data.get("info") or data
        if source.get("sessionID") != self.session_id:
            return None
        if kind in {"permission.replied", "question.replied", "question.rejected"}:
            self.next_poll = 0
            return event
        if kind in {"message.updated", "message.part.updated", "message.part.delta", "permission.asked",
                    "question.asked", "todo.updated", "session.status", "session.error"}:
            # Coalesce token bursts, and ignore heartbeats/other sessions.
            self.next_poll = min(self.next_poll, max(self.last_poll + self.notification_interval,
                                                    asyncio.get_running_loop().time()))
        return None

    def _event(self, kind, data, key=None):
        if key is not None:
            if self.seen.get(key) == data:
                return
            self.seen[key] = data
        self.buffer.append({"type": kind, "properties": {"sessionID": self.session_id, **data}})

    async def _snapshot(self, message_id, *, stopping, decision_stopped):
        read, session_id = self.connection.request, self.session_id
        session = await read("GET", f"/session/{session_id}")
        if (not isinstance(session, dict) or session.get("id") != session_id
                or session.get("revert") or not isinstance(session.get("directory"), str)
                or not Path(session["directory"]).is_absolute() or Path(session["directory"]).resolve() != self.workspace):
            raise ValueError("OpenCode 原会话或工程发生变化，不能恢复此轮")
        # Read status BEFORE messages: a busy->idle transition during the read
        # cannot finish on an earlier, incomplete message snapshot.
        statuses = await read("GET", "/session/status")
        if not isinstance(statuses, dict):
            raise ValueError("OpenCode 运行状态无法核验")
        status = statuses.get(session_id, {"type": "idle"})
        if not isinstance(status, dict) or status.get("type") not in {"idle", "busy", "retry"}:
            raise ValueError("OpenCode 运行状态无法核验")
        rows, cursor, cursors = [], None, set()
        found = False
        while True:
            page, headers = await read("GET", f"/session/{session_id}/message",
                query={"limit": 100, **({"before": cursor} if cursor else {})}, include_headers=True)
            if not isinstance(page, list) or len(page) > 100:
                raise ValueError("OpenCode 恢复消息窗口无效")
            for row in page:
                info = row.get("info") if isinstance(row, dict) else None
                if not isinstance(info, dict) or info.get("sessionID") != session_id or not isinstance(row.get("parts"), list):
                    raise ValueError("OpenCode 恢复消息身份不匹配")
                if info.get("id") == message_id and info.get("role") == "user":
                    found = True
            rows = page + rows
            cursor = headers.get("x-next-cursor")
            if found or not cursor:
                break
            if cursor in cursors:
                raise ValueError("OpenCode 恢复消息位置未前进")
            cursors.add(cursor)
        if not found:
            raise ConnectionError("OpenCode 尚未确认本轮消息")
        rows = [r for r in rows if r["info"]["id"] == message_id or
                r["info"].get("role") == "assistant" and r["info"].get("parentID") == message_id]
        permissions, questions, todos = await asyncio.gather(
            read("GET", "/permission"), read("GET", "/question"), read("GET", f"/session/{session_id}/todo"))
        if any(not isinstance(items, list) or any(not isinstance(item, dict) for item in items)
               for items in (permissions, questions, todos)):
            raise ValueError("OpenCode 待处理状态无法核验")
        owned = {r["info"]["id"] for r in rows if r["info"].get("role") == "assistant"}
        permissions = [p for p in permissions if p.get("sessionID") == session_id]
        questions = [q for q in questions if q.get("sessionID") == session_id]
        # Publish only after every required read succeeded. No partial poll can
        # clear decisions or claim completion. Only changed parts reach the UI.
        for row in rows:
            info = row["info"]
            self._event("message.updated", {"info": info}, ("message", info["id"]))
            for part in row["parts"]:
                if (not isinstance(part, dict) or part.get("sessionID") != session_id
                        or part.get("messageID") != info["id"]):
                    raise ValueError("OpenCode 恢复内容身份不匹配")
                if info["id"] in owned and part.get("type") in {"text", "tool"}:
                    self._event("message.part.updated", {"part": part,
                        "snapshotSettled": bool((info.get("time") or {}).get("completed"))}, ("part", part["id"]))
        for kind, items in (("permission.asked", permissions), ("question.asked", questions)):
            for item in items:
                if (item.get("tool") or {}).get("messageID") in owned:
                    self._event(kind, item, (kind, item["id"]))
        self._event("_desk/decisionsSnapshot", {"permissions": [p["id"] for p in permissions],
            "questions": [q["id"] for q in questions]})
        self._event("todo.updated", {"todos": todos}, "todos")
        replies = [r for r in rows if r["info"]["id"] in owned]
        final = replies[-1]["info"] if replies else {}
        complete = bool((final.get("time") or {}).get("completed") and
            (final.get("finish") in {"stop", "length", "content-filter"} or final.get("error")
             or decision_stopped and final.get("finish") == "tool-calls"))
        active_tools = any(p.get("type") == "tool" and (p.get("state") or {}).get("status") in {"pending", "running"}
                           for r in replies for p in r["parts"])
        if status["type"] != "idle" or stopping or complete and not active_tools and not permissions and not questions:
            self._event("session.status", {"status": status, "recoveredComplete": complete})
