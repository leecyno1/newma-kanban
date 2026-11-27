"""Read-only, backwards pages of visible native conversation records."""
from __future__ import annotations

import base64
import hashlib
import json
import sqlite3
from datetime import datetime
from pathlib import Path

from .catalog import iso, query, text_content
from .transcript_tools import CODEX_ITEMS, HistoryTools, database_call, file_calls, file_results, hermes_calls, hermes_has_tools, hermes_outcomes, public_message

READ_BYTES = 2 * 1024 * 1024
MAX_RECORD_BYTES = 8 * 1024 * 1024


def long_record_start(stream, end):
    """Find the preceding line boundary without skipping a large record."""
    lower = max(0, end - MAX_RECORD_BYTES)
    stream.seek(end - 1)
    position = end - 1 if stream.read(1) == b'\n' else end
    while position > lower:
        begin = max(lower, position - 65536)
        stream.seek(begin)
        index = stream.read(position - begin).rfind(b'\n')
        if index >= 0:
            return begin + index + 1
        position = begin
    if lower == 0:
        return 0
    stream.seek(lower - 1)
    if stream.read(1) == b'\n':
        return lower
    raise ValueError("单条历史记录超过读取上限，暂不能展开此页")


class HistoryChanged(ValueError):
    pass


def encode(value):
    return base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode()).decode()


def decode(cursor, key):
    try:
        value = json.loads(base64.urlsafe_b64decode(cursor))
        if not isinstance(value, dict) or value.get("key") != key or value.get("v") != 1:
            raise ValueError()
        return value
    except (ValueError, TypeError, UnicodeError):
        raise ValueError("历史页位置无效，请重新打开对话") from None


def signature(stream, end):
    stream.seek(max(0, end - 128))
    return hashlib.blake2s(stream.read(min(end, 128)), digest_size=12).hexdigest()


def codex_item_ref(turn, item):
    if isinstance(turn, str) and turn and isinstance(item, str) and item:
        return {"turnId": turn, "itemId": item}
    return None


def codex_response_ref(row):
    payload = row.get("payload")
    if row.get("type") != "response_item" or not isinstance(payload, dict):
        return None
    metadata = payload.get("internal_chat_message_metadata_passthrough")
    if payload.get("type") != "message" or payload.get("role") != "assistant" or not isinstance(metadata, dict):
        return None
    return codex_item_ref(metadata.get("turn_id"), payload.get("id"))


def codex_event_ref(row, following):
    stamp = row.get("timestamp")
    later = following.get("timestamp")
    if not isinstance(stamp, str) or not isinstance(later, str):
        return None
    try:
        first, second = datetime.fromisoformat(stamp), datetime.fromisoformat(later)
        if first.utcoffset() is None or second.utcoffset() is None or not 0 <= (second - first).total_seconds() <= 5:
            return None
    except ValueError:
        return None
    ref = codex_response_ref(following)
    if not ref or text_content(row["payload"].get("message")) != text_content(following["payload"].get("content")):
        return None
    return ref


class TranscriptReader:
    def __init__(self):
        self.files = {}
        self.tools = HistoryTools()

    def page(self, record, *, before=None, limit=60, capture=False, tool_boundary=None):
        if not 1 <= limit <= 100:
            raise ValueError("每页消息数量须在1至100之间")
        card = record["card"]
        key, tool, sid = card["id"], card["tool"], card["nativeId"]
        cursor = decode(before, key) if before else None
        source = cursor.get("kind") if cursor else None
        if source is None:
            source = "jsonl"
            if tool == "codex" and record.get("history") and query(record["history"],
                    f"SELECT 1 FROM thread_items WHERE thread_id=? AND item_type IN ({CODEX_ITEMS}) LIMIT 1", (sid,)):
                source = "codex"
            elif tool in ("hermes", "opencode"):
                source = tool
        if source not in ("jsonl", tool) or source not in ("jsonl", "codex", "hermes", "opencode"):
            raise ValueError("历史来源无效")
        path = record.get("history") if source == "codex" else record.get("db") if source != "jsonl" else record.get("path")
        if not path or not path.is_file():
            if capture:
                raise ValueError("原历史暂不可读，不能固定接入边界")
            if cursor:
                raise HistoryChanged("原记录已变更，请重新载入最近对话")
            return {"session": card, "messages": [], "nextCursor": None, "sourceId": "unavailable",
                    "historyNote": "原会话没有可读取的记录。"}
        stat = path.stat()
        identity = f"{source}:{stat.st_dev}:{stat.st_ino}"
        if source == "jsonl":
            previous = self.files.get(str(path))
            generation = previous[2] if previous else 0
            if previous and (stat.st_size < previous[0] or stat.st_size == previous[0] and stat.st_mtime_ns != previous[1]):
                generation += 1
            self.files[str(path)] = (stat.st_size, stat.st_mtime_ns, generation)
            # Durable adoption boundaries cannot depend on this process's
            # in-memory cache generation. File identity + position/signature
            # still reject replacement, truncation or a changed page boundary.
            if not capture and not (cursor and cursor.get("frozen")):
                identity += f":{generation}"
        if cursor and cursor.get("source") != identity:
            raise HistoryChanged("原记录已变更，请重新载入最近对话")
        base = {"v": 1, "key": key, "kind": source, "source": identity}
        if capture or cursor and cursor.get("frozen"):
            base["frozen"] = True
        start_value = None
        if cursor and cursor.get("empty"):
            return {"session": card, "messages": [], "sourceId": identity, "nextCursor": None,
                    "historyNote": "接入看板前没有可见历史。"}
        if source == "jsonl":
            messages, next_value, projection = self._file(path, tool, cursor, limit, stat.st_size, record, tool_boundary)
            if capture:
                with path.open("rb") as stream:
                    start_value = {"position": stat.st_size, "projection": projection, "size": stat.st_size,
                                   "boundary": signature(stream, stat.st_size)}
            identity += ":" + projection + ":tools-v2"
            if tool in ("claude", "openclaw"):
                # Invalidate cached public messages, not durable adoption cursors.
                identity += ":public-v2"
        else:
            messages, next_value, start_value = self._database(path, source, sid, cursor, limit, record, tool_boundary)
            identity += ':tools-v2'
        return {"session": card, "messages": messages, "sourceId": identity, "toolHistory": True,
                "nextCursor": encode({**base, **next_value}) if next_value else None,
                **({"startCursor": encode({**base, **start_value})} if capture else {}),
                "historyNote": "按需读取本机可见对话和可识别的工具步骤；工具详情点击后读取，不包含思考链和合成上下文。"}

    def _database(self, path, source, sid, cursor, limit, record, tool_boundary):
        position = cursor.get("position") if cursor else None
        if position is not None and (not isinstance(position, list) or len(position) != 2
                or not all(type(value) is int for value in position)):
            raise ValueError("历史页位置无效")
        # rowid breaks timestamp ties; native databases are only opened mode=ro.
        if source == "codex":
            table, order = "thread_items", "rollout_ordinal"
            fields = "CASE WHEN item_type='fileChange' THEN json_remove(item_json,'$.changes') ELSE json_remove(item_json,'$.aggregatedOutput') END AS item_json,item_type,created_at_ms"
            where = f"thread_id=? AND item_type IN ({CODEX_ITEMS})"
        elif source == "hermes":
            table, order = "messages", "id"
            fields = "role,content,timestamp," + ("tool_calls" if hermes_has_tools(path) else "NULL AS tool_calls")
            where = "session_id=? AND active=1 AND role IN ('user','assistant')"
        else:
            table, order = "part p JOIN message m ON m.id=p.message_id", "p.time_created"
            fields = "m.data AS message,json_remove(p.data,'$.state.output','$.state.error','$.state.metadata') AS part,p.time_created"
            where = "p.session_id=? AND (json_extract(p.data,'$.type')='text' OR (json_extract(p.data,'$.type')='tool' AND json_extract(m.data,'$.role')='assistant')) AND COALESCE(json_extract(p.data,'$.synthetic'),0)=0 AND COALESCE(json_extract(p.data,'$.ignored'),0)=0 AND json_extract(m.data,'$.role') IN ('user','assistant')"
        rowid = "p.rowid" if source == "opencode" else "rowid"
        params = [sid]
        if position is not None:
            where += f" AND ({order},{rowid}) < (?,?)"
            params.extend(position)
        def fetch(extra=''):
            return query(path, f"SELECT {rowid} AS identity,{order} AS ordinal,{fields}{extra} FROM {table} WHERE {where} ORDER BY {order} DESC,{rowid} DESC LIMIT ?", (*params, limit + 1))
        try:
            rows = fetch(',turn_id AS native_turn_id,item_id AS native_item_id' if source == 'codex' else '')
        except sqlite3.OperationalError as error:
            if source != 'codex' or str(error) not in ('no such column: turn_id', 'no such column: item_id'):
                raise
            rows = fetch()  # Older Codex history schemas did not include native IDs.
        page = rows[:limit]
        fixed = decode(tool_boundary, record['card']['id']) if tool_boundary else None
        tool_end = fixed.get('position') if fixed else cursor.get('position') if cursor and cursor.get('frozen') else None
        outcomes = hermes_outcomes(path, sid, [page[-1]['ordinal'], page[-1]['identity']], tool_end) if source == 'hermes' and any(row['tool_calls'] for row in page) else {}
        messages = []
        for row in reversed(page):
            tools, values, codex_ref = [], [], None
            if source == "codex":
                item = json.loads(row["item_json"])
                role = "user" if row['item_type'] == 'userMessage' else "assistant"
                value = database_call(source, item)
                values = [(0, value)] if value else []
                text = (item.get("text", "") if role == "assistant" else text_content(item.get("content"))) if not value else ''
                stamp = row["created_at_ms"]
                if row['item_type'] == 'agentMessage' and not value:
                    codex_ref = codex_item_ref(row.get('native_turn_id'), row.get('native_item_id'))
                    if item.get('id') and codex_ref and item['id'] != codex_ref['itemId']:
                        codex_ref = None
            elif source == "hermes":
                role, text, stamp = row["role"], text_content(row["content"]), row["timestamp"]
                values = hermes_calls(row['tool_calls']) if role == 'assistant' else []
            else:
                role = json.loads(row["message"])["role"]
                item = json.loads(row["part"])
                value = database_call(source, item)
                values = [(0, value)] if value else []
                text, stamp = item.get("text", "") if item.get('type') == 'text' else '', row["time_created"]
            if values:
                tools = [self.tools.summary(record, source, f"{source}:{row['identity']}", index, value, row['identity'], boundary=tool_boundary or '', end=tool_end,
                    result=('', False) if (row['identity'], value['callId']) in outcomes else None) for index, value in values[-30:]]
            if text or tools:
                messages.append({"id": f"{source}:{row['identity']}", "order": [row["ordinal"], row["identity"]],
                                 "role": role, "text": text, "timestamp": iso(stamp),
                                 **({'codexItem': codex_ref} if codex_ref else {}),
                                 **({'tools': tools, **({'toolsTruncated': True} if len(values) > 30 else {})} if tools else {})})
        next_value = {"position": [page[-1]["ordinal"], page[-1]["identity"]]} if len(rows) > limit else None
        start_value = {"position": [rows[0]["ordinal"], rows[0]["identity"] + 1]} if rows else {"empty": True}
        if source == 'hermes':
            # Results may be the newest public rows even when no answer follows.
            latest = query(path, "SELECT id,rowid AS identity FROM messages WHERE session_id=? AND active=1 AND role IN ('user','assistant','tool') ORDER BY id DESC,rowid DESC LIMIT 1", (sid,))
            start_value = {'position': [latest[0]['id'], latest[0]['identity'] + 1]} if latest else {'empty': True}
        return messages, next_value, start_value

    def _file(self, path, tool, cursor, limit, size, record, tool_boundary):
        end = cursor.get("position") if cursor else size
        if cursor and (type(cursor.get("size")) is not int or not isinstance(cursor.get("boundary"), str)):
            raise ValueError("历史页位置无效")
        if type(end) is not int or not 0 <= end <= size:
            raise HistoryChanged("原记录已缩短，请重新载入最近对话")
        with path.open("rb") as stream:
            if cursor and (size < cursor.get("size", size) or signature(stream, end) != cursor.get("boundary")):
                raise HistoryChanged("原记录已变更，请重新载入最近对话")
            start = max(0, end - READ_BYTES)
            stream.seek(start)
            if start:
                # Drop only a partial line; its complete record is read on the next page.
                stream.seek(start - 1)
                if stream.read(1) != b"\n":
                    stream.readline(READ_BYTES)
                start = stream.tell()
            if start >= end and end:
                start = long_record_start(stream, end)
                stream.seek(start)
            data = stream.read(end - start)
            rows, offset = [], start
            for line in data.splitlines(keepends=True):
                try:
                    value = json.loads(line)
                    if isinstance(value, dict):
                        rows.append((offset, value))
                except (ValueError, UnicodeError):
                    pass
                offset += len(line)
            projection = cursor.get("projection") if cursor else "visible"
            if tool == "codex" and not cursor:
                has_events = any(row.get("type") == "event_msg" and row.get("payload", {}).get("type") in ("user_message", "agent_message") for _, row in rows)
                # A bounded complete legacy file can expose final assistant answers.
                # Never infer legacy mode from one old page or expose model-facing users.
                projection = "legacy-final" if start == 0 and not has_events else "events"
            if projection not in ("visible", "events", "legacy-final") or (tool == "codex") != (projection != "visible"):
                raise ValueError("历史投影无效")
            messages, position = [], start
            # Pair only public tool records already in this bounded page. Details
            # can read forward across message pages, but never past adoption.
            outcomes, pending = {}, {}
            for offset, row in rows:
                for _, value in file_calls(row, tool, record['card']['nativeId']):
                    pending[value['callId']] = offset
                for call_id, outcome in file_results(row, tool, record['card']['nativeId']).items():
                    if call_id in pending:
                        outcomes[(pending.pop(call_id), call_id)] = outcome
            fixed = decode(tool_boundary, record['card']['id']) if tool_boundary else None
            tool_end = fixed['position'] if fixed else cursor.get('size', end) if cursor and cursor.get('frozen') else size
            for index in range(len(rows) - 1, -1, -1):
                offset, row = rows[index]
                position = offset
                codex_ref = None
                calls = file_calls(row, tool, record['card']['nativeId'])
                tools = [self.tools.summary(record, 'jsonl', f'line:{offset}', index, value, offset,
                    boundary=tool_boundary or '', end=tool_end, result=outcomes.get((offset, value['callId']))) for index, value in calls[-30:]]
                if tool == "codex":
                    payload = row.get("payload", {})
                    if projection == "events":
                        if row.get("type") != "event_msg" or payload.get("type") not in ("user_message", "agent_message"):
                            if not tools: continue
                            role, text = 'assistant', ''
                        else:
                            role = "user" if payload["type"] == "user_message" else "assistant"
                            text = text_content(payload.get("message"))
                            if role == 'assistant' and index + 1 < len(rows):
                                next_offset, following = rows[index + 1]
                                line_end = data.find(b'\n', offset - start)
                                if line_end >= 0 and next_offset == start + line_end + 1:
                                    codex_ref = codex_event_ref(row, following)
                    else:
                        if row.get("type") != "response_item" or payload.get("type") != "message" or payload.get("role") != "assistant" or payload.get("channel") != "final":
                            if not tools: continue
                            role, text = 'assistant', ''
                        else:
                            role, text = "assistant", text_content(payload.get("content"))
                            codex_ref = codex_response_ref(row)
                else:
                    msg = public_message(row, tool, record['card']['nativeId'])
                    if msg is None:
                        continue
                    role, text = msg.get("role"), text_content(msg.get("content"))
                    if role not in ("user", "assistant"):
                        continue
                if text or tools:
                    messages.append({"id": f"line:{offset}", "order": [offset, 0], "role": role,
                                     "text": text, "timestamp": row.get("timestamp"),
                                     **({'codexItem': codex_ref} if codex_ref else {}),
                                     **({'tools': tools, **({'toolsTruncated': True} if len(calls) > 30 else {})} if tools else {})})
                    if len(messages) == limit:
                        break
            else:
                position = start
            next_value = {"position": position, "projection": projection, "size": size,
                          "boundary": signature(stream, position)} if position > 0 else None
        return messages[::-1], next_value, projection
