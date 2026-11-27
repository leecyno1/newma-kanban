"""Resolve visible source-history IDs to native fork boundaries, without running a CLI."""
import json
import os
import sqlite3
from contextlib import closing
from uuid import UUID

from .catalog import text_content
from .transcripts import READ_BYTES, HistoryChanged, decode, signature


def checkpoint(reader, record, boundary, message_id, position):
    if position not in {"before", "after"}:
        raise ValueError("历史分支位置无效")
    card = record["card"]
    if card["tool"] not in {"codex", "claude"}:
        raise ValueError("当前仅支持 Codex / Claude 原历史分支")
    cursor = decode(boundary, card["id"])
    if not cursor.get("frozen") or cursor.get("empty"):
        raise ValueError("原历史未固定或没有可定位消息")
    # Reuse the same source identity and fixed-history validation as the visible page.
    reader.page(record, before=boundary, limit=1)
    if cursor["kind"] == "codex":
        anchor, role, text = _codex_database(record, cursor, message_id, position)
    elif cursor["kind"] == "jsonl":
        anchor, role, text = _jsonl(record, cursor, message_id, position)
    else:
        raise ValueError("此历史来源不支持精确分支")
    expected = "user" if position == "before" else "assistant"
    if role != expected or not text:
        raise ValueError("只能修改用户需求，或从已结束的回复建立分支")
    if position == "before" and len(text) > 16000:
        raise ValueError("原需求超过草稿长度限制，不能静默截断；可从此前回复建立分支")
    field = ("beforeMessageId" if position == "before" else "lastMessageId") if card["tool"] == "claude" else (
        "beforeTurnId" if position == "before" else "lastTurnId")
    return {"threadId": card["nativeId"], field: anchor, "text": text if position == "before" else ""}


def _message_number(message_id, prefix):
    try:
        number = int(message_id.removeprefix(prefix + ":"))
    except (TypeError, ValueError, AttributeError):
        raise ValueError("原历史消息位置无效") from None
    if number < 0 or message_id != f"{prefix}:{number}":
        raise ValueError("原历史消息位置无效")
    return number


def _codex_database(record, cursor, message_id, position):
    identity = _message_number(message_id, "codex")
    with closing(sqlite3.connect(record["history"].resolve().as_uri() + "?mode=ro", uri=True)) as db:
        db.row_factory = sqlite3.Row
        row = db.execute("""SELECT i.rowid AS identity,i.rollout_ordinal,i.item_id,i.item_type,i.item_json,i.turn_id,
            t.status,t.first_user_item_id,t.final_agent_item_id FROM thread_items i
            JOIN thread_turns t ON t.thread_id=i.thread_id AND t.turn_id=i.turn_id
            WHERE i.thread_id=? AND i.rowid=?""", (record["card"]["nativeId"], identity)).fetchone()
        if not row or [row["rollout_ordinal"], row["identity"]] >= cursor["position"]:
            raise ValueError("消息不属于接入前的原历史")
        if row["status"] != "completed":
            raise ValueError("来源轮次未正常结束，不能确定历史边界")
        expected = row["first_user_item_id" if position == "before" else "final_agent_item_id"]
        if not expected or row["item_id"] != expected:
            raise ValueError("Codex仅支持轮次首条需求或最终回复；轮中消息不能单独截断")
        item = json.loads(row["item_json"])
        role = "user" if row["item_type"] == "userMessage" else "assistant" if row["item_type"] == "agentMessage" else ""
        text = text_content(item.get("content")) if role == "user" else item.get("text", "")
        return row["turn_id"], role, text


def _jsonl(record, cursor, message_id, position):
    offset = _message_number(message_id, "line")
    end = cursor["position"]
    if not 0 <= offset < end:
        raise ValueError("消息不属于接入前的原历史")
    with record["path"].open("rb") as stream:
        stat = os.fstat(stream.fileno())
        if (f"jsonl:{stat.st_dev}:{stat.st_ino}" != cursor["source"] or stat.st_size < end
                or signature(stream, end) != cursor["boundary"]):
            raise HistoryChanged("原历史已变化，请重新核验")
        if offset:
            stream.seek(offset - 1)
            if stream.read(1) != b"\n":
                raise ValueError("消息位置不是完整历史记录")
        stream.seek(offset)
        line = stream.readline(READ_BYTES + 1)
        if len(line) > READ_BYTES or stream.tell() > end:
            raise ValueError("原消息超过读取范围")
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            raise ValueError("原消息不可解析") from None
        if not isinstance(row, dict):
            raise ValueError("原消息不是可定位记录")
        if record["card"]["tool"] == "claude":
            message = row.get("message") or {}
            role = message.get("role")
            if (row.get("isMeta") or row.get("isSidechain") or row.get("sessionId") != record["card"]["nativeId"]
                    or row.get("type") != role or role not in {"user", "assistant"}):
                raise ValueError("该记录不是原会话的可见主对话")
            blocks = message.get("content", [])
            if role == "user" and isinstance(blocks, list) and any(block.get("type") == "tool_result" for block in blocks if isinstance(block, dict)):
                raise ValueError("工具返回不能作为新的用户需求")
            if role == "assistant" and (message.get("stop_reason") != "end_turn"
                    or not isinstance(blocks, list) or any(block.get("type") == "tool_use" for block in blocks if isinstance(block, dict))):
                raise ValueError("只能从 Claude 已结束的最终回复建立分支")
            try:
                anchor = str(UUID(row["uuid"]))
            except (KeyError, TypeError, ValueError, AttributeError):
                raise ValueError("原消息没有可靠的原生位置") from None
            return anchor, role, text_content(blocks)
        if cursor.get("projection") != "events":
            raise ValueError("旧版 Codex 历史没有可靠的轮次位置")
        return _codex_file(stream, end, offset, position)


def _codex_file(stream, end, selected, position):
    stream.seek(0)
    current, first, last, chosen = None, None, None, None
    while stream.tell() < end:
        offset = stream.tell()
        line = stream.readline(min(READ_BYTES + 1, end - offset))
        if len(line) > READ_BYTES:
            raise ValueError("历史记录过大，不能核验轮次边界")
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(row, dict) or row.get("type") != "event_msg":
            continue
        payload = row.get("payload") or {}
        kind = payload.get("type")
        if kind == "task_started":
            if chosen:
                raise ValueError("所选轮次缺少结束记录")
            current, first, last = payload.get("turn_id"), None, None
        elif kind in {"user_message", "agent_message"} and current:
            role = "user" if kind == "user_message" else "assistant"
            if role == "user" and first is None: first = offset
            if role == "assistant": last = offset
            if offset == selected:
                chosen = (current, role, text_content(payload.get("message")))
        elif kind == "task_complete":
            if chosen:
                if payload.get("turn_id") != current or selected != (first if position == "before" else last):
                    raise ValueError("Codex仅支持轮次首条需求或最终回复；轮中消息不能单独截断")
                return chosen
            current, first, last = None, None, None
    raise ValueError("原消息没有可确认的已结束轮次；不会改用最新历史")
