"""Bounded visible child messages, including overflow within a native turn page."""
import json
import hashlib
import secrets
from collections import OrderedDict


def history_cursor(value):
    if value is None:
        return None, None
    try:
        data = json.loads(value) if isinstance(value, str) and len(value) <= 4096 else None
        if not isinstance(data, dict) or set(data) != {"page", "before"}:
            raise ValueError
        page, before = data["page"], data["before"]
        if (page is not None and (not isinstance(page, str) or not 1 <= len(page) <= 2048)
                or before is not None and (not isinstance(before, str) or not 1 <= len(before) <= 2048)
                or page is None and before is None):
            raise ValueError
        return page, before
    except (ValueError, TypeError):
        raise ValueError("子会话历史位置无效，请刷新最新记录") from None


def visible_messages(turns):
    for turn in reversed(turns[:100]):
        if not isinstance(turn, dict) or not isinstance(turn.get("items"), list):
            continue
        for item in turn["items"]:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "userMessage" and isinstance(item.get("content"), list):
                text = "\n".join(part["text"] for part in item["content"]
                                 if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
                role = "user"
            elif item.get("type") == "agentMessage" and isinstance(item.get("text"), str):
                text, role = item["text"], "assistant"
            else:
                continue
            if text:
                message_id = None
                if all(isinstance(value, str) and 0 < len(value) <= 512 for value in (turn.get("id"), item.get("id"))):
                    message_id = json.dumps([turn["id"], item["id"]], ensure_ascii=False, separators=(",", ":"))
                yield message_id, role, text


def history_page(turns, next_page, page=None, before=None, text_reference=None):
    messages, long_texts = [], {}
    for message_id, role, text in visible_messages(turns):
        message = {"role": role, "text": text[:20000], "truncated": len(text) > 20000}
        if message_id:
            message["id"] = message_id
            if len(text) > 20000 and text_reference:
                long_texts[message_id] = text
        messages.append(message)
    if before is not None:
        positions = [index for index, message in enumerate(messages) if message.get("id") == before]
        if len(positions) != 1:
            raise ValueError("子会话历史已变化，请刷新最新记录后重试")
        messages = messages[:positions[0]]
    result = {"messages": messages[-100:], "hasMore": bool(next_page) or len(messages) > 100}
    if text_reference:
        for message in result["messages"]:
            text = long_texts.get(message.get("id"))
            if text is not None:
                message["textCursor"] = text_reference(message["id"], message["role"], text)
    if len(messages) > 100:
        boundary = messages[-100].get("id")
        if boundary and sum(message.get("id") == boundary for message in messages) == 1:
            result["nextCursor"] = json.dumps({"page": page, "before": boundary}, ensure_ascii=False, separators=(",", ":"))
    elif isinstance(next_page, str) and 0 < len(next_page) <= 2048 and next_page != page:
        result["nextCursor"] = json.dumps({"page": next_page, "before": None}, ensure_ascii=False, separators=(",", ":"))
    return result


class ChildTextPages:
    """Keep only scoped read positions, never a second copy of native replies."""
    def __init__(self):
        self.tokens = OrderedDict()

    def reference(self, scope, page, message_id, role, text, offset=0):
        record = (scope, page, message_id, role, hashlib.sha256(text.encode("utf-8")).digest(), offset)
        token = next((key for key, value in self.tokens.items() if value == record), None)
        if token is None:
            token = secrets.token_urlsafe(24)
            self.tokens[token] = record
        self.tokens.move_to_end(token)
        while len(self.tokens) > 1024:
            self.tokens.popitem(last=False)
        return token

    def selection(self, scope, message_id, cursor):
        saved = self.tokens.get(cursor) if isinstance(cursor, str) else None
        if not saved or saved[0] != scope or saved[2] != message_id:
            raise ValueError("正文位置已失效或不属于当前消息，请刷新子会话后重新读取")
        self.tokens.move_to_end(cursor)
        return saved

    def read(self, saved, turns):
        scope, page, message_id, role, digest, start = saved
        matches = [(current_role, text) for current_id, current_role, text in visible_messages(turns) if current_id == message_id]
        if len(matches) != 1:
            raise ValueError("原消息已不在该历史页，请刷新子会话后重新读取")
        current_role, text = matches[0]
        if current_role != role or hashlib.sha256(text.encode("utf-8")).digest() != digest:
            raise ValueError("正文已变化，请等待回复完成后刷新子会话，再重新读取")
        end = min(start + 32768, len(text))
        return {"messageId": message_id, "role": role, "text": text[start:end], "end": end,
                "totalCharacters": len(text),
                "nextCursor": self.reference(scope, page, message_id, role, text, end) if end < len(text) else None}
