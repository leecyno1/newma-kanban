"""Read one native session as OpenCode's import format; never opens its live runtime."""
from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from pathlib import Path


class OpenCodeHistory:
    def __init__(self, databases=None):
        root = Path.home() / ".local/share/opencode"
        self.databases = tuple(Path(p) for p in databases) if databases is not None else (root / "opencode.db", root / "opencode-local.db")

    def read_prompt_reply(self, session_id, workspace, prompt_id):
        """Read bounded visible text for one exact prompt, without opening a runtime."""
        for path in self.databases:
            if not path.is_file():
                continue
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
                db.row_factory = sqlite3.Row
                db.execute("BEGIN")
                source = db.execute("SELECT * FROM session WHERE id=?", (session_id,)).fetchone()
                if not source:
                    break
                row = dict(source)
                if (Path(row["directory"]).resolve() != Path(workspace).resolve() or row.get("time_archived")
                        or row.get("revert") or not row["version"].startswith("1.")):
                    raise ValueError("OpenCode 原会话工程或历史状态不可核验")
                prompt = db.execute("SELECT data FROM message WHERE session_id=? AND id=?", (session_id, prompt_id)).fetchone()
                if not prompt or json.loads(prompt["data"]).get("role") != "user":
                    return None
                # Filter in SQLite: do not materialize tool output, reasoning or the whole conversation.
                parts = db.execute("""SELECT substr(json_extract(p.data,'$.text'),1,20000) AS text
                    FROM message m JOIN part p ON p.message_id=m.id AND p.session_id=m.session_id
                    WHERE m.session_id=? AND json_extract(m.data,'$.role')='assistant'
                      AND json_extract(m.data,'$.parentID')=? AND NOT COALESCE(json_extract(m.data,'$.summary'),0)
                      AND json_extract(p.data,'$.type')='text' AND json_type(p.data,'$.text')='text'
                      AND NOT COALESCE(json_extract(p.data,'$.synthetic'),0)
                      AND NOT COALESCE(json_extract(p.data,'$.ignored'),0)
                    ORDER BY m.time_created,m.id,p.time_created,p.id""", (session_id, prompt_id))
                candidate = ""
                for part in parts:
                    if part["text"]:
                        candidate = (candidate + ("\n\n" if candidate else "") + part["text"])[:20000]
                    if len(candidate) == 20000:
                        break
                return candidate or None
        raise ValueError("OpenCode 原会话记录不可读")

    @staticmethod
    def checkpoint_boundary(snapshot, message_id, position):
        """Return OpenCode's exclusive fork cursor within one immutable snapshot.

        None means the validated last completed turn, not a missing cursor.
        The caller must import this same snapshot before using the result.
        """
        if position not in {"before", "after"} or not isinstance(message_id, str) or not message_id:
            raise ValueError("OpenCode 历史分支位置无效")
        messages = snapshot.get("messages") if isinstance(snapshot, dict) else None
        if not isinstance(messages, list) or any(not isinstance(row, dict) or not isinstance(row.get("info"), dict) for row in messages):
            raise ValueError("OpenCode 历史快照不可核验")
        infos = [row["info"] for row in messages]
        ids = [info.get("id") for info in infos]
        if any(not isinstance(identity, str) or not identity for identity in ids) or len(set(ids)) != len(ids):
            raise ValueError("OpenCode 历史消息身份不唯一")
        try:
            start = ids.index(message_id)
        except ValueError:
            raise ValueError("OpenCode 历史消息不存在，未建立分支") from None
        if infos[start].get("role") != "user":
            raise ValueError("OpenCode 轮次起点不是用户消息")
        if position == "before":
            return message_id
        end = next((i for i in range(start + 1, len(infos)) if infos[i].get("role") == "user"), len(infos))
        replies = infos[start + 1:end]
        if (not replies or any(info.get("role") != "assistant" or info.get("parentID") != message_id
                               or not (info.get("time") or {}).get("completed") or info.get("error") for info in replies)
                or replies[-1].get("finish") != "stop"):
            raise ValueError("OpenCode 轮次未完整结束或消息交错，不能确定分支边界")
        return ids[end] if end < len(ids) else None

    @classmethod
    def checkpoint_sequence_boundary(cls, snapshot, message_ids):
        if (not isinstance(message_ids, list) or not message_ids
                or any(not isinstance(item, str) or not item for item in message_ids)
                or len(set(message_ids)) != len(message_ids)):
            raise ValueError("OpenCode 轮次消息身份无效")
        for index, identity in enumerate(message_ids):
            boundary = cls.checkpoint_boundary(snapshot, identity, "after")
            if index + 1 < len(message_ids) and boundary != message_ids[index + 1]:
                raise ValueError("OpenCode 补充消息顺序不一致，不能确定分支边界")
        return boundary

    def read(self, session_id, workspace):
        for path in self.databases:
            if not path.is_file():
                continue
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)) as db:
                db.row_factory = sqlite3.Row
                db.execute("BEGIN")  # One consistent native snapshot, including concurrent WAL updates.
                source = db.execute("SELECT * FROM session WHERE id=?", (session_id,)).fetchone()
                if not source:
                    # Match the catalog's first-existing-database selection.
                    # Never resolve an ID against a different profile's store.
                    break
                row = dict(source)
                if Path(row["directory"]).resolve() != Path(workspace).resolve() or row.get("time_archived"):
                    raise ValueError("OpenCode 来源工程不一致或已归档，未建立分支")
                if not row["version"].startswith("1."):
                    raise ValueError("此 OpenCode 历史版本尚不支持原生导入")
                info = {k: row[k] for k in ("id", "slug", "directory", "title", "version")}
                for column, key in {"project_id": "projectID", "workspace_id": "workspaceID", "parent_id": "parentID", "path": "path", "agent": "agent", "cost": "cost"}.items():
                    if row.get(column) is not None:
                        info[key] = row[column]
                for key in ("model", "metadata", "revert"):
                    if row.get(key):
                        info[key] = json.loads(row[key])
                info["time"] = {key: row["time_" + key] for key in ("created", "updated", "compacting") if row.get("time_" + key) is not None}
                # Do not inherit the original tool approvals or external sharing.
                info["permission"] = [{"permission": "*", "pattern": "*", "action": "deny"}]
                messages = []
                for message in db.execute("SELECT id,data FROM message WHERE session_id=? ORDER BY time_created,id", (session_id,)):
                    value = json.loads(message["data"])
                    value.update(id=message["id"], sessionID=session_id)
                    parts = []
                    for part in db.execute("SELECT id,data FROM part WHERE session_id=? AND message_id=? ORDER BY time_created,id", (session_id, message["id"])):
                        body = json.loads(part["data"])
                        body.update(id=part["id"], messageID=message["id"], sessionID=session_id)
                        parts.append(body)
                    messages.append({"info": value, "parts": parts})
                return {"info": info, "messages": messages}
        raise ValueError("OpenCode 来源记录不可读，未建立分支")
