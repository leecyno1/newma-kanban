"""Durable, conservative receipts for explicitly adopted OpenCode sessions.

The caller must supply a trusted, stable service identity and authorize the session.
This layer never starts a server, retries an operation, or owns the native session.
"""
from __future__ import annotations

import hashlib
import asyncio
import json
import re
import sqlite3
import secrets
from collections import OrderedDict, deque
from contextlib import closing
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from .opencode_live import OpenCodePreflightError, permission_review, question_review
from .opencode_native import _diff_hunk_context, opencode_file_change

_KNOWN_TOOLS = frozenset({"bash", "read", "edit", "write", "glob", "grep", "webfetch", "websearch", "codesearch", "task", "todowrite", "question", "skill", "apply_patch", "list"})
_OUTPUT_TOOLS = frozenset({"bash", "read", "grep", "glob", "list", "webfetch", "websearch", "codesearch"})
_CONTENT_TOOLS = _OUTPUT_TOOLS | {"edit"}


def _valid_tool_name(name):
    return isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_.-]{0,159}", name) is not None


def _digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _visible_part(part, session_id, message_id):
    return (isinstance(part, dict) and part.get("type") == "text" and not part.get("synthetic")
            and not part.get("ignored") and part.get("sessionID", session_id) == session_id
            and part.get("messageID", message_id) == message_id and isinstance(part.get("text"), str))


def _tool_file_path(part, workspace):
    name = part.get("tool")
    if not isinstance(name, str) or name not in {"read", "edit", "write"}:
        return None
    arguments = part["state"].get("input")
    raw = arguments.get("filePath") if isinstance(arguments, dict) else None
    if (not isinstance(raw, str) or not raw or len(raw) > 1024 or any(ord(char) < 32 for char in raw)
            or any(char in raw for char in ("\\", "?", "#", ":"))):
        return None
    path = Path(raw)
    if ".." in path.parts:
        return None
    try:
        root = Path(workspace).resolve()
        relative = (path if path.is_absolute() else root / path).resolve().relative_to(root)
    except (OSError, RuntimeError, ValueError):
        return None
    excluded = {"node_modules", "dist", "build", "vendor", "runtime", "__pycache__", "coverage"}
    suffixes = {".txt", ".md", ".csv", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".xml", ".html", ".css", ".js", ".jsx", ".ts", ".tsx", ".py", ".sh", ".sql", ".rs", ".go", ".java", ".c", ".h", ".cpp", ".log"}
    sensitive = r"(?:^|[._-])(?:secrets?|credentials?|passwords?|tokens?|api[-_]?keys?|private[-_]?keys?)(?:$|[._-])"
    if (not relative.parts or any(part.startswith(".") or part in excluded or re.search(sensitive, part, re.IGNORECASE) for part in relative.parts)
            or relative.suffix.lower() not in suffixes):
        return None
    return relative.as_posix()


def _visible_messages(rows, session_id, workspace):
    messages = []
    statuses = {"pending", "running", "completed", "error"}
    for row in rows:
        info, parts = row.get("info"), row.get("parts")
        if (not isinstance(info, dict) or info.get("role") not in {"user", "assistant"}
                or info.get("sessionID", session_id) != session_id or not isinstance(info.get("id"), str)
                or not re.fullmatch(r"msg_[A-Za-z0-9_-]{1,250}", info["id"]) or not isinstance(parts, list)):
            continue
        texts = [part["text"] for part in parts if _visible_part(part, session_id, info["id"]) and part["text"]]
        tools, seen, truncated_tools = deque(maxlen=30), set(), False
        if info["role"] == "assistant":
            for part in parts:
                if (not isinstance(part, dict) or part.get("type") != "tool" or part.get("synthetic") or part.get("ignored")
                        or part.get("sessionID", session_id) != session_id or part.get("messageID", info["id"]) != info["id"]
                        or not isinstance(part.get("id"), str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", part["id"])
                        or not isinstance(part.get("state"), dict) or part["id"] in seen):
                    continue
                if len(tools) == 30:
                    truncated_tools = True
                seen.add(part["id"])
                tools.append(part)
        if texts or tools:
            projected_tools = []
            for part in tools:
                name = part.get("tool")
                status = part["state"].get("status")
                path = _tool_file_path(part, workspace)
                projected_tools.append({"id": part["id"], "name": name if isinstance(name, str) and name in _KNOWN_TOOLS else "other",
                                        "status": status if isinstance(status, str) and status in statuses else "unknown",
                                        **({"label": name} if _valid_tool_name(name) and name not in _KNOWN_TOOLS else {}),
                                        **({"detailAvailable": True} if _valid_tool_name(name) and name not in _CONTENT_TOOLS
                                           and status in ("completed", "error") else {}),
                                        **({"path": path} if path else {})})
            text = "\n".join(texts)
            messages.append({"id": info["id"], "role": info["role"], "text": text[:16000],
                             **({"truncated": True, "textDetailAvailable": True} if len(text) > 16000 else {}),
                             **({"tools": projected_tools} if tools else {}),
                             **({"toolsTruncated": True} if truncated_tools else {})})
    return messages


class ReliableOpenCodeLive:
    def __init__(self, live, path, *, service_id):
        if not isinstance(service_id, str) or not 1 <= len(service_id) <= 200:
            raise ValueError("原服务身份无效")
        self.live, self.path, self.service_id = live, Path(path), service_id
        self._history_tokens = OrderedDict()
        self._tool_output_tokens = OrderedDict()
        self._message_text_tokens = OrderedDict()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS opencode_live_receipts (
                request_id TEXT PRIMARY KEY, service_id TEXT NOT NULL, session_id TEXT NOT NULL,
                workspace TEXT NOT NULL, operation TEXT NOT NULL, target_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL, text_digest TEXT NOT NULL,
                status TEXT NOT NULL, result TEXT NOT NULL
            )""")
        self.path.chmod(0o600)

    def _connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    async def close(self):
        await self.live.client.aclose()

    async def models(self, session_id, workspace):
        return await self.live.models(session_id, workspace)

    def changes(self, session_id, workspace):
        return self.live.changes(session_id, workspace)

    def _history_token(self, session_id, workspace, cursor):
        if not cursor:
            return None
        scope = (session_id, workspace, cursor)
        for token, saved in self._history_tokens.items():
            if saved == scope:
                self._history_tokens.move_to_end(token)
                return token
        token = secrets.token_urlsafe(24)
        self._history_tokens[token] = scope
        if len(self._history_tokens) > 1024:
            self._history_tokens.popitem(last=False)
        return token

    async def history(self, session_id, workspace, token):
        workspace = str(Path(workspace).resolve())
        scope = self._history_tokens.get(token) if isinstance(token, str) else None
        if not scope or scope[:2] != (session_id, workspace):
            raise ValueError("历史位置已失效或不属于当前会话，请刷新")
        self._history_tokens.move_to_end(token)
        messages, cursor = await self.live.history_page(session_id, workspace, scope[2])
        return {"messages": _visible_messages(messages, session_id, workspace),
                "nextCursor": self._history_token(session_id, workspace, cursor)}

    async def message_text(self, session_id, workspace, message_id, *, text_cursor=None):
        workspace = str(Path(workspace).resolve())
        scope = (session_id, workspace, message_id)
        saved = self._message_text_tokens.get(text_cursor) if isinstance(text_cursor, str) else None
        if text_cursor is not None and (not saved or saved[:3] != scope):
            raise ValueError("正文位置已失效或不属于当前消息，请重新读取")
        row = await self.live.message(session_id, workspace, message_id)
        info = row.get("info", {})
        role = info.get("role")
        if info.get("id") != message_id or info.get("sessionID") != session_id or role not in {"user", "assistant"}:
            raise ValueError("原消息身份无法核验")
        text = "\n".join(part["text"] for part in row["parts"] if _visible_part(part, session_id, message_id) and part["text"])
        digest = _digest(text)
        if saved and saved[3:5] != (role, digest):
            raise ValueError("正文已变化，请收起后重新读取")
        start = saved[5] if saved else 0
        end = min(start + 32768, len(text))
        token = None
        if end < len(text):
            next_scope = (*scope, role, digest, end)
            token = next((key for key, value in self._message_text_tokens.items() if value == next_scope), None)
            if token is None:
                token = secrets.token_urlsafe(24)
                self._message_text_tokens[token] = next_scope
                if len(self._message_text_tokens) > 1024:
                    self._message_text_tokens.popitem(last=False)
            self._message_text_tokens.move_to_end(token)
        return {"messageId": message_id, "role": role, "text": text[start:end], "end": end,
                "totalCharacters": len(text), "nextCursor": token}

    async def tool_detail(self, session_id, workspace, message_id, part_id, *, output_window="tail", output_cursor=None):
        """Read selected text output or error only; never invoke tools or expose raw metadata."""
        if output_window not in ("head", "tail"):
            raise ValueError("工具输出窗口无效")
        if not isinstance(part_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", part_id):
            raise ValueError("工具步骤身份无效")
        if not Path(workspace).is_absolute():
            raise ValueError("原工程路径无效")
        scope = (session_id, str(Path(workspace).resolve()), message_id, part_id)
        saved = self._tool_output_tokens.get(output_cursor) if isinstance(output_cursor, str) else None
        if output_cursor is not None and (not saved or saved[:4] != scope):
            raise ValueError("工具输出位置已失效或不属于当前步骤，请刷新")
        row = await self.live.message(session_id, workspace, message_id)
        if row["info"].get("role") != "assistant":
            raise ValueError("工具步骤不可用")
        matches = [part for part in row["parts"] if isinstance(part, dict) and part.get("id") == part_id]
        if len(matches) != 1:
            raise ValueError("工具步骤不可用")
        part = matches[0]
        state = part.get("state")
        tool_name = part.get("tool")
        if (part.get("type") != "tool" or not _valid_tool_name(tool_name) or part.get("synthetic") or part.get("ignored")
                or part.get("sessionID") != session_id or part.get("messageID") != message_id
                or not isinstance(state, dict) or not isinstance(state.get("status"), str)
                or state["status"] not in {"pending", "running", "completed", "error"}
                or (tool_name != "bash" and state["status"] not in {"completed", "error"})
                or (tool_name != "bash" and state["status"] != "completed" and output_cursor is not None)):
            raise ValueError("工具步骤不可用")
        result = {"name": tool_name if tool_name in _KNOWN_TOOLS else "other", "status": state["status"]}
        if tool_name not in _KNOWN_TOOLS:
            result["label"] = tool_name
        arguments = state.get("input")
        command = arguments.get("command") if isinstance(arguments, dict) else None
        output = state.get("output")
        if tool_name == "edit" and state["status"] == "completed":
            output_path = _tool_file_path(part, workspace)
            if not output_path or not opencode_file_change(part, workspace):
                raise ValueError("原端未提供可核验的工程内修改差异")
            output = state["metadata"]["filediff"]["patch"]
            result["outputKind"] = "diff"
            result["outputPath"] = output_path
        if saved and (len(saved) != 9 or saved[7] != tool_name or saved[8] != result.get("outputPath", "")):
            raise ValueError("工具输出位置已失效或不属于当前步骤，请刷新")
        error = state.get("error") if state["status"] == "error" else None
        if isinstance(error, str):
            result["error"] = error[:8000]
            if len(error) > 8000:
                result["errorTruncated"] = True
        if tool_name != "bash" and state["status"] != "completed":
            return result
        if tool_name == "bash" and isinstance(command, str):
            result["command"] = command[:4000]
            if len(command) > 4000:
                result["commandTruncated"] = True
        if isinstance(output, str):
            snapshot_length = saved[6] if saved else len(output)
            if saved and len(output) < snapshot_length:
                raise ValueError("工具输出已变化，请刷新后重新查看")
            digest = _digest(output[:snapshot_length]) if snapshot_length > 16000 or saved else None
            if saved and digest != saved[4]:
                raise ValueError("工具输出已变化，请刷新后重新查看")
            end = saved[5] if saved else (len(output) if output_window == "tail" else min(16000, len(output)))
            if tool_name == "edit" and not saved and output_window == "head" and end < snapshot_length:
                newline = output.rfind("\n", 0, end)
                if newline >= 0:
                    end = newline + 1
            start = max(0, end - 16000)
            if tool_name == "edit" and start and output[start - 1] != "\n":
                newline = output.find("\n", start, end)
                if newline >= 0 and newline + 1 < end:
                    start = newline + 1
            result["output"] = output[start:end]
            if tool_name == "edit":
                starts_mid_line = start > 0 and output[start - 1] != "\n"
                result.update(outputStart=start, startsMidLine=starts_mid_line,
                              endsMidLine=end < snapshot_length and output[end - 1] != "\n",
                              hunkContext=await asyncio.to_thread(_diff_hunk_context, output, start) if start and not starts_mid_line else None)
            if len(output) > 16000:
                result["outputTruncated"] = True
                result["outputWindow"] = "page" if saved else output_window
                result["previousCursor"] = None
                if start:
                    token_scope = (*scope, digest, start, snapshot_length, tool_name, result.get("outputPath", ""))
                    token = next((key for key, value in self._tool_output_tokens.items() if value == token_scope), None)
                    if not token:
                        token = secrets.token_urlsafe(24)
                        self._tool_output_tokens[token] = token_scope
                        if len(self._tool_output_tokens) > 1024:
                            self._tool_output_tokens.popitem(last=False)
                    else:
                        self._tool_output_tokens.move_to_end(token)
                    result["previousCursor"] = token
        elif saved:
            raise ValueError("工具输出已变化，请刷新后重新查看")
        elif tool_name not in _CONTENT_TOOLS:
            result["note"] = "原端没有可读取的文本输出；附件或结构化结果请在原端查看。"
        return result

    def _scope(self, session_id, workspace, request_id):
        if (not isinstance(session_id, str) or not re.fullmatch(r"ses_[A-Za-z0-9_-]{1,250}", session_id)
                or not isinstance(request_id, str) or not 1 <= len(request_id) <= 200
                or not Path(workspace).is_absolute()):
            raise ValueError("原会话或请求身份无效")
        return str(Path(workspace).resolve())

    def _reserve(self, request_id, session_id, workspace, operation, target_id, fingerprint, text_digest):
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM opencode_live_receipts WHERE request_id=?", (request_id,)).fetchone()
            if row:
                if (row["service_id"], row["session_id"], row["workspace"], row["operation"],
                    row["target_id"], row["fingerprint"]) != (
                        self.service_id, session_id, workspace, operation, target_id, fingerprint):
                    raise ValueError("请求身份已用于其他操作，请核验")
                return json.loads(row["result"]), False
            if operation == "send":
                conflict = db.execute("""SELECT 1 FROM opencode_live_receipts WHERE service_id=? AND
                    session_id=? AND workspace=? AND ((operation='send' AND status IN ('unconfirmed','delivered'))
                    OR (operation IN ('permission','question') AND status='unconfirmed')) LIMIT 1""",
                    (self.service_id, session_id, workspace)).fetchone()
            else:
                conflict = db.execute("""SELECT 1 FROM opencode_live_receipts WHERE service_id=? AND
                    session_id=? AND workspace=? AND operation=? AND target_id=? LIMIT 1""",
                    (self.service_id, session_id, workspace, operation, target_id)).fetchone()
            if conflict:
                raise ValueError("原会话有待核验操作，请先核验，不要重复提交")
            result = {"status": "unconfirmed", "sessionId": session_id,
                      ({"send": "messageId", "permission": "permissionId", "question": "questionId"}[operation]): target_id}
            db.execute("INSERT INTO opencode_live_receipts VALUES (?,?,?,?,?,?,?,?,?,?)",
                (request_id, self.service_id, session_id, workspace, operation, target_id,
                 fingerprint, text_digest, "unconfirmed", json.dumps(result)))
            return result, True

    def _delivered(self, request_id, result):
        with closing(self._connect()) as db, db:
            db.execute("UPDATE opencode_live_receipts SET status='delivered', result=? WHERE request_id=?",
                       (json.dumps(result), request_id))
        return result

    def _discard_preflight(self, request_id):
        # Only the adapter can certify that no modifying POST was attempted.
        with closing(self._connect()) as db, db:
            db.execute("DELETE FROM opencode_live_receipts WHERE request_id=? AND status='unconfirmed'", (request_id,))

    async def view(self, session_id, workspace):
        workspace = str(Path(workspace).resolve())
        # While the source is active, a bounded view is enough: it cannot prove
        # completion. Once idle, older pending turns may require a full read.
        with closing(self._connect()) as db:
            pending_send = db.execute("""SELECT target_id,status FROM opencode_live_receipts WHERE service_id=? AND session_id=?
                AND workspace=? AND operation='send' AND status IN ('unconfirmed','delivered')""",
                (self.service_id, session_id, workspace)).fetchall()
        recent = getattr(self.live, "recent_snapshot", None)
        snapshot = await (recent(session_id, workspace) if callable(recent)
                          else self.live.snapshot(session_id, workspace))
        permissions_available = snapshot.get("permissionsAvailable", True) is True
        if (permissions_available and callable(recent) and snapshot.get("messagesTruncated") and snapshot["status"] == "idle"
                and not snapshot["permissions"] and not snapshot["questions"]):
            visible_ids = {item.get("info", {}).get("id") for item in snapshot["messages"]
                           if isinstance(item.get("info"), dict) and item["info"].get("role") == "user"}
            if any(row["status"] == "delivered" and row["target_id"] not in visible_ids for row in pending_send):
                snapshot = await self.live.snapshot(session_id, workspace)
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            pending = db.execute("""SELECT * FROM opencode_live_receipts WHERE service_id=? AND session_id=?
                AND workspace=? AND operation='send' AND status IN ('unconfirmed','delivered')""",
                (self.service_id, session_id, workspace)).fetchall()
            if permissions_available and snapshot["status"] == "idle" and not snapshot["permissions"] and not snapshot["questions"]:
                for row in pending:
                    if row["status"] != "delivered":
                        continue
                    users = [i for i, message in enumerate(snapshot["messages"]) if isinstance(message.get("info"), dict)
                             and message["info"].get("id") == row["target_id"] and message["info"].get("role") == "user"
                             and message["info"].get("sessionID", session_id) == session_id]
                    if len(users) != 1:
                        continue
                    user = snapshot["messages"][users[0]]
                    parts = user.get("parts")
                    texts = [part["text"] for part in parts if _visible_part(part, session_id, row["target_id"])] if isinstance(parts, list) else []
                    if len(texts) != 1 or _digest(texts[0]) != row["text_digest"]:
                        continue
                    answers = [message["info"] for message in snapshot["messages"][users[0] + 1:]
                               if isinstance(message.get("info"), dict) and message["info"].get("role") == "assistant"
                               and message["info"].get("parentID") == row["target_id"]
                               and message["info"].get("sessionID", session_id) == session_id]
                    if answers and answers[-1].get("finish") == "stop" and isinstance(answers[-1].get("time"), dict) and answers[-1]["time"].get("completed"):
                        db.execute("UPDATE opencode_live_receipts SET status='completed' WHERE request_id=? AND status='delivered'", (row["request_id"],))
            has_pending = bool(db.execute("""SELECT 1 FROM opencode_live_receipts WHERE service_id=? AND session_id=?
                AND workspace=? AND operation='send' AND status IN ('unconfirmed','delivered') LIMIT 1""",
                (self.service_id, session_id, workspace)).fetchone())
            approval_receipts = db.execute("""SELECT target_id,status FROM opencode_live_receipts WHERE service_id=?
                AND session_id=? AND workspace=? AND operation='permission' AND status IN ('unconfirmed','delivered','acknowledged')""",
                (self.service_id, session_id, workspace)).fetchall()
            question_receipts = db.execute("""SELECT target_id,status FROM opencode_live_receipts WHERE service_id=?
                AND session_id=? AND workspace=? AND operation='question' AND status IN ('unconfirmed','delivered','acknowledged')""",
                (self.service_id, session_id, workspace)).fetchall()
        messages = _visible_messages(snapshot["messages"], session_id, workspace)
        receipt_status = {row["target_id"]: row["status"] for row in approval_receipts}
        permissions = [{**permission_review(item), **({"deliveryStatus": receipt_status[item["id"]]} if item["id"] in receipt_status else {})}
            for item in snapshot["permissions"] if isinstance(item.get("id"), str)
            and re.fullmatch(r"per_[A-Za-z0-9_-]{1,250}", item["id"])
            and isinstance(item.get("permission"), str)]
        question_status = {row["target_id"]: row["status"] for row in question_receipts}
        questions = [{**question_review(item), **({"deliveryStatus": question_status[item["id"]]} if item["id"] in question_status else {})}
            for item in snapshot["questions"] if isinstance(item.get("id"), str)
            and re.fullmatch(r"que_[A-Za-z0-9_-]{1,250}", item["id"])]
        return {"status": snapshot["status"] if permissions_available else "unverified", "permissionsAvailable": permissions_available, "messages": messages[-100:],
                "historyCursor": self._history_token(session_id, workspace, snapshot.get("historyCursor")),
                "messagesTruncated": len(messages) > 100 or bool(snapshot.get("messagesTruncated")), "permissions": permissions,
                "pendingQuestions": len(snapshot["questions"]), "questions": questions, "pendingDelivery": has_pending,
                "unconfirmedQuestions": [row["target_id"] for row in question_receipts if row["status"] == "unconfirmed"],
                "unconfirmedApprovals": [row["target_id"] for row in approval_receipts if row["status"] == "unconfirmed"]}

    async def send(self, session_id, workspace, *, request_id, text, model="", confirm=False):
        workspace = self._scope(session_id, workspace, request_id)
        if (confirm is not True or not isinstance(text, str) or not text.strip() or len(text) > 16000
                or not isinstance(model, str) or len(model) > 200
                or (model and not re.fullmatch(r"[^\s/]+/[^\s]+", model))):
            raise ValueError("请确认有效的原会话消息")
        message_id = "msg_" + uuid5(NAMESPACE_URL, session_id + ":" + request_id).hex
        fingerprint = _digest(json.dumps([text, model], ensure_ascii=False))
        receipt, created = self._reserve(request_id, session_id, workspace, "send", message_id,
                                         fingerprint, _digest(text))
        if not created:
            return receipt
        try:
            result = await self.live.send(session_id, workspace, request_id=request_id, text=text, model=model, confirm=True)
        except OpenCodePreflightError:
            self._discard_preflight(request_id)
            raise
        except Exception:
            return receipt
        if result != {"status": "delivered", "sessionId": session_id, "messageId": message_id}:
            return receipt
        return self._delivered(request_id, result)

    async def respond_permission(self, session_id, workspace, permission_id, decision, *, request_id, review_token=None, confirm=False):
        workspace = self._scope(session_id, workspace, request_id)
        if (confirm is not True or decision not in {"once", "reject"} or not isinstance(permission_id, str)
                or not re.fullmatch(r"per_[A-Za-z0-9_-]{1,250}", permission_id)
                or not isinstance(review_token, str) or not re.fullmatch(r"[a-f0-9]{64}", review_token)):
            raise ValueError("请明确确认本次审批")
        receipt, created = self._reserve(request_id, session_id, workspace, "permission", permission_id,
                                         _digest(json.dumps([decision, review_token])), "")
        if not created:
            return receipt
        try:
            result = await self.live.respond_permission(session_id, workspace, permission_id, decision, review_token=review_token, confirm=True)
        except OpenCodePreflightError:
            self._discard_preflight(request_id)
            raise
        except Exception:
            return receipt
        if result != {"status": "delivered", "sessionId": session_id, "permissionId": permission_id}:
            return receipt
        return self._delivered(request_id, result)

    async def respond_question(self, session_id, workspace, question_id, answers, *, reject=False, request_id, review_token=None, confirm=False):
        workspace = self._scope(session_id, workspace, request_id)
        if (confirm is not True or not isinstance(reject, bool) or not isinstance(answers, list)
                or not isinstance(question_id, str) or not re.fullmatch(r"que_[A-Za-z0-9_-]{1,250}", question_id)
                or not isinstance(review_token, str) or not re.fullmatch(r"[a-f0-9]{64}", review_token)):
            raise ValueError("请明确确认问题操作")
        fingerprint = _digest(json.dumps([reject, answers, review_token], ensure_ascii=False))
        receipt, created = self._reserve(request_id, session_id, workspace, "question", question_id, fingerprint, "")
        if not created:
            return receipt
        try:
            result = await self.live.respond_question(session_id, workspace, question_id, answers, reject=reject, review_token=review_token, confirm=True)
        except OpenCodePreflightError:
            self._discard_preflight(request_id)
            raise
        except Exception:
            return receipt
        if result != {"status": "delivered", "sessionId": session_id, "questionId": question_id}:
            return receipt
        return self._delivered(request_id, result)

    async def acknowledge_unknown(self, session_id, workspace, operation, target_id, *, confirm=False):
        workspace = self._scope(session_id, workspace, target_id)
        pattern = {"permission": r"per_[A-Za-z0-9_-]{1,250}", "question": r"que_[A-Za-z0-9_-]{1,250}"}.get(operation)
        if confirm is not True or not pattern or not re.fullmatch(pattern, target_id):
            raise ValueError("请明确确认已在原端核验并理解结果仍不确定")
        identity = (self.service_id, session_id, workspace, operation, target_id)
        query = """SELECT request_id,status FROM opencode_live_receipts WHERE service_id=? AND session_id=?
                   AND workspace=? AND operation=? AND target_id=?"""
        result = {"status": "acknowledged", "operation": operation, "targetId": target_id, "sessionId": session_id}
        with closing(self._connect()) as db:
            row = db.execute(query, identity).fetchone()
        if not row or row["status"] not in {"unconfirmed", "acknowledged"}:
            raise ValueError("没有可解除的待核验记录")
        if row["status"] == "acknowledged":
            return result
        snapshot = await self.live.snapshot(session_id, workspace)
        if snapshot["status"] != "idle" or snapshot["permissions"] or snapshot["questions"]:
            raise ValueError("原端仍在运行或有待处理事项，请先在原端核验")
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(query, identity).fetchone()
            if not row or row["status"] not in {"unconfirmed", "acknowledged"}:
                raise ValueError("回执已变化，请重新读取")
            if row["status"] == "unconfirmed":
                db.execute("UPDATE opencode_live_receipts SET status='acknowledged' WHERE request_id=? AND status='unconfirmed'", (row["request_id"],))
        return result

    async def reconcile_send(self, session_id, workspace, *, request_id):
        workspace = self._scope(session_id, workspace, request_id)
        with closing(self._connect()) as db:
            row = db.execute("SELECT * FROM opencode_live_receipts WHERE request_id=?", (request_id,)).fetchone()
        if (not row or row["service_id"] != self.service_id or row["session_id"] != session_id
                or row["workspace"] != workspace or row["operation"] != "send"):
            raise ValueError("原会话回执身份不匹配")
        receipt = json.loads(row["result"])
        if row["status"] in {"delivered", "completed"}:
            return receipt
        snapshot = await self.live.snapshot(session_id, workspace)
        for message in snapshot["messages"]:
            info, parts = message.get("info"), message.get("parts")
            if (not isinstance(info, dict) or info.get("id") != row["target_id"] or info.get("role") != "user"
                    or info.get("sessionID", session_id) != session_id or not isinstance(parts, list)):
                continue
            texts = [p["text"] for p in parts if _visible_part(p, session_id, row["target_id"])]
            if len(texts) == 1 and isinstance(texts[0], str) and _digest(texts[0]) == row["text_digest"]:
                return self._delivered(request_id, {**receipt, "status": "delivered"})
        return receipt
