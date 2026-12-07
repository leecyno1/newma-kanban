from __future__ import annotations

import json
import hashlib
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from .session_titles import display_title, task_preview


TOOLS = {"codex": "Codex", "claude": "Claude Code", "qoder": "Qoder",
         "hermes": "Hermes", "opencode": "OpenCode", "openclaw": "OpenClaw"}
BINARIES = {"qoder": "qodercli"}
QODER_ACTIVITY_WINDOW_SECONDS = 120
QODER_INTERRUPTION_TEXT = {"[Request interrupted by user]", "[Request interrupted by user for tool use]"}
QODER_RECORD_ID = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
QODER_MESSAGE_ID = re.compile(r"[A-Za-z0-9_-]{8,256}")


def codex_source_root(home, environment):
    value = environment.get("CODEX_HOME", "")
    root = Path(value) if value else Path(home) / ".codex"
    if not root.is_absolute():
        raise ValueError("CODEX_HOME 必须使用绝对路径")
    return root


def opencode_database(root):
    return next((root / name for name in ("opencode.db", "opencode-local.db") if (root / name).is_file()), None)


def opencode_store_scope(db):
    return hashlib.sha256(os.fsencode(Path(db).resolve())).hexdigest()


def iso(value):
    if isinstance(value, (float, int)):
        return datetime.fromtimestamp(value / 1000 if value > 10**11 else value, timezone.utc).isoformat()
    return value if isinstance(value, str) else None


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def json_lines(path: Path, *, tail=False, budget=262144):
    """Bounded reads; never load multi-megabyte transcripts just to draw a card."""
    with path.open("rb") as stream:
        offset = max(0, path.stat().st_size - budget) if tail else 0
        stream.seek(offset)
        if offset:
            stream.readline()
        data = stream.read(budget)
    rows = []
    for line in data.splitlines():
        try:
            item = json.loads(line)
            if isinstance(item, dict):
                rows.append(item)
        except (ValueError, UnicodeError):
            continue
    return rows


def text_content(value):
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        return "\n".join(str(p.get("text", "")) for p in value
                         if isinstance(p, dict) and p.get("type") in ("text", "input_text", "output_text"))
    return ""


def qoder_tail_state(rows, session_id):
    """Return the latest main state, activity timestamp and verified result ID."""
    state = ("unknown", None, None)
    seen_results = set()
    for row in rows:
        role = row.get("type")
        if (role not in ("user", "assistant") or row.get("sessionId", session_id) != session_id
                or any(row.get(flag) for flag in ("isMeta", "isSidechain", "agentId", "isCompactSummary", "isCompactionPrefix"))):
            continue
        message = row.get("message")
        if not isinstance(message, dict):
            continue
        if row.get("isApiErrorMessage") or message.get("model") == "<synthetic>":
            state = ("unknown", None, None)
            continue
        content = message.get("content")
        stop = message.get("stop_reason")
        if role == "assistant" and stop in ("end_turn", "stop_sequence"):
            record_id = row.get("uuid")
            message_id = message.get("id")
            identified = (row.get("sessionId") == session_id and isinstance(record_id, str)
                          and QODER_RECORD_ID.fullmatch(record_id) and isinstance(message_id, str)
                          and QODER_MESSAGE_ID.fullmatch(message_id))
            if not identified:
                state = ("idle", None, None)
            elif message_id not in seen_results:
                seen_results.add(message_id)
                state = ("idle", None, message_id)
            continue
        if role == "user" and text_content(content).strip() in QODER_INTERRUPTION_TEXT:
            state = ("interrupted", None, None)
            continue
        blocks = set()
        if isinstance(content, list):
            blocks = {part["type"] for part in content if isinstance(part, dict) and isinstance(part.get("type"), str)}
        if isinstance(content, str) and content.strip():
            blocks.add("text")
        if role == "user":
            active = bool(blocks & {"text", "image", "tool_result"})
        else:
            active = (stop is None and bool(blocks & {"text", "thinking", "tool_use"})) or (
                stop == "tool_use" and "tool_use" in blocks)
        if active and row.get("sessionId") == session_id:
            state = ("inProgress", row.get("timestamp"), None)
        else:
            state = ("unknown", None, None)
    return state


def qoder_event_age(value):
    if not isinstance(value, str):
        return None
    try:
        event = datetime.fromisoformat(value.replace("Z", "+00:00"))
        age = time.time() - event.timestamp() if event.tzinfo is not None else None
        return age if age is not None and age >= -5 else None
    except (ValueError, OverflowError, OSError):
        return None


def query(path: Path, sql: str, params=()):
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute(sql, params)]


def executable(tool, home):
    name = BINARIES.get(tool, tool)
    # Desktop and standalone shells may have different PATHs (Homebrew can hold
    # a much older CLI). Prefer the user's explicit installations consistently.
    for path in [home / ".local/bin" / name, home / ".npm-global/bin" / name,
                 home / ".opencode/bin" / name]:
        if path and Path(path).is_file() and os.access(path, os.X_OK):
            return str(path)
    return shutil.which(name)


def _direct_tool(name):
    return next((tool for tool in TOOLS if name == BINARIES.get(tool, tool)
                 or (tool == "hermes" and name == "hermes-acp")
                 or (tool == "qoder" and name.startswith("qodercli-"))), None)


def processes():
    """Use OS executable names; a displayed command line can contain unquoted path spaces."""
    if os.name == "nt":
        raise OSError("Windows 原生进程归属尚不可核验")
    listing = subprocess.run(["ps", "-axo", "pid=,comm="], capture_output=True, text=True, timeout=3, check=True)
    candidates = {}
    for line in listing.stdout.splitlines():
        fields = line.strip().split(None, 1)
        if len(fields) != 2 or not fields[0].isdigit():
            continue
        executable = fields[1]
        name = Path(executable).name
        tool = _direct_tool(name)
        if tool or name == "node" or name.lower().startswith("python"):
            candidates[int(fields[0])] = (executable, tool)
    if not candidates:
        return []
    pids = ",".join(map(str, candidates))
    commands = subprocess.run(["ps", "-p", pids, "-o", "pid=,command="], capture_output=True, text=True, timeout=3, check=True)
    found = []
    for line in commands.stdout.splitlines():
        fields = line.strip().split(None, 1)
        if len(fields) != 2 or not fields[0].isdigit():
            continue
        pid = int(fields[0])
        if pid not in candidates:
            continue
        executable, tool = candidates[pid]
        command = fields[1]
        if tool:
            server = tool == "codex" and "app-server" in command.split()
        else:
            try:
                args = shlex.split(command.removeprefix(executable + " "))
            except ValueError:
                continue
            script = " ".join(args[:20])
            # Some interpreter launchers set argv[0] to their CLI name.
            tool = _direct_tool(Path(args[0]).name) if args and not command.startswith(executable + " ") else None
            if not tool:
                tool = next((key for key, marker in [("claude", "@anthropic-ai/claude-code"),
                            ("hermes", "/bin/hermes"), ("hermes", "/hermes-agent"), ("openclaw", "/openclaw/"), ("opencode", "/opencode/")]
                            if marker in script), None)
            server = tool == "codex" and "app-server" in args
        if tool:
            found.append({"pid": pid, "tool": tool, "cwd": "", "server": server})
    if found:
        result = subprocess.run(["lsof", "-a", "-p", ",".join(str(p["pid"]) for p in found),
                                 "-d", "cwd", "-Fn"], capture_output=True, text=True, timeout=4)
        by_pid = {p["pid"]: p for p in found}
        current = None
        for line in result.stdout.splitlines():
            if line.startswith("p") and line[1:].isdigit():
                current = by_pid.get(int(line[1:]))
            elif line.startswith("n") and current is not None:
                current["cwd"] = line[1:]
    return found


class Catalog:
    def __init__(self, home: Path | None = None, process_reader=processes, *, codex_live=None, opencode_root=None, codex_root=None):
        self.home = home or Path.home()
        self.codex_root = Path(codex_root) if codex_root is not None else codex_source_root(self.home, os.environ if home is None else {})
        # This setting is only for the read-only status bar route. Main board
        # task and reply identities cannot be moved to another Claude store.
        claude_config = os.environ.get("CLAUDE_CONFIG_DIR") if home is None else None
        self._statusline_claude_root = Path(claude_config) if claude_config else self.home / ".claude"
        if not self.codex_root.is_absolute():
            raise ValueError("Codex 数据目录必须使用绝对路径")
        root = self.codex_root.resolve()
        default_root = (self.home / ".codex").resolve()
        self.codex_profile = hashlib.blake2s(os.fsencode(str(root)), digest_size=12).hexdigest() if root != default_root else None
        data_home = Path(os.environ.get("XDG_DATA_HOME", "")) if home is None else Path()
        self.opencode_root = Path(opencode_root) if opencode_root is not None else (
            data_home / "opencode" if data_home.is_absolute() else self.home / ".local/share/opencode")
        self.codex_scope = hashlib.sha256(os.fsencode(root)).hexdigest() if self.codex_profile else None
        self.process_reader = process_reader
        self.records = {}
        self._jsonl_summaries = {}
        self.processes = []
        self.process_error = False
        self.codex_live = codex_live

    def card(self, tool, native_id, title, cwd, updated, *, path=None, db=None, model="", pinned=False, native_source="", preview="", store_scope=None):
        key = f"{tool}:profile-{self.codex_profile}:{native_id}" if tool == "codex" and self.codex_profile else f"{tool}:{native_id}"
        profile_scoped = tool == "codex" and bool(self.codex_profile)
        resume = shlex.join([BINARIES.get(tool, tool), "resume" if tool == "codex" else "--resume", str(native_id)]) if tool in ("codex", "claude", "qoder", "hermes") else ""
        if tool == "opencode":
            if db:
                store_scope = store_scope or opencode_store_scope(db)
                key = f"opencode:store-{store_scope}:{native_id}"
            default_data = Path(self.home) / ".local/share"
            profile_scoped = self.opencode_root.resolve() != (default_data / "opencode").resolve()
            configured_data = os.environ.get("XDG_DATA_HOME")
            if (not profile_scoped and re.fullmatch(r"ses_[A-Za-z0-9_-]{1,250}", str(native_id))
                    and (not configured_data or Path(configured_data).is_absolute() and Path(configured_data).resolve() == default_data.resolve())):
                binary = executable("opencode", self.home)
                if binary and Path(binary).is_absolute():
                    resume = shlex.join([binary, "--session", str(native_id)])
        row = {"id": key, "nativeId": str(native_id), "tool": tool, "toolName": TOOLS[tool],
               "title": str(title or native_id)[:180], "preview": task_preview(preview), "cwd": str(cwd or ""),
               "projectName": Path(cwd).name if cwd else "未提供项目", "model": str(model or ""),
               "updatedAt": iso(updated), "status": "unknown", "statusReason": "历史记录；未取得实时状态",
               "active": False, "pinned": bool(pinned), "url": f"codex://threads/{native_id}" if tool == "codex" else "",
               "replySupported": False, "replyReason": "该工具暂未接通可靠的原地回复接口",
               "resumeCommand": resume}
        if store_scope:
            row["storeScope"] = store_scope
        if profile_scoped:
            row["profileScoped"] = True
            if tool == "codex":
                row["handoffScope"] = self.codex_scope
                row["url"] = ""  # The desktop deep link cannot select a Codex profile.
                row["resumeCommand"] = shlex.join(["env", f"CODEX_HOME={self.codex_root.resolve()}", "codex", "resume", str(native_id)])
            elif db and Path(db).resolve() == self.opencode_root.resolve() / Path(db).name:
                row["handoffScope"] = store_scope
        self.records[key] = {"card": row, "path": path, "db": db, "source": native_source}
        return row

    def _codex(self, native_id=None):
        databases = sorted(self.codex_root.glob("state_*.sqlite"),
                           key=lambda p: int(p.stem.split("_")[-1]), reverse=True)
        if not databases:
            return
        columns = {column["name"] for column in query(databases[0], "PRAGMA table_info(threads)")}
        model_column = "model" if "model" in columns else "NULL AS model"
        name_column = "name AS native_title" if "name" in columns else "NULL AS native_title"
        # Desktop names and CLI /rename labels are separate from the first prompt.
        index_titles = {}
        try:
            for item in json_lines(self.codex_root / 'session_index.jsonl', tail=True, budget=1048576):
                if isinstance(item.get('thread_name'), str) and item['thread_name'].strip():
                    index_titles[item.get('id')] = item['thread_name']
        except OSError:
            pass  # Optional on older Codex profiles.
        cards = []
        previous = self._jsonl_summaries.get("codex", {})
        summaries = dict(previous) if native_id is not None else {}
        allowed = (self.codex_root / "sessions").resolve()
        # Codex already indexes its history in SQLite; truncating it at the
        # file-scan limit makes older tasks disappear from the board.
        sql = f"SELECT id,title,cwd,updated_at,source,{model_column},{name_column},rollout_path FROM threads WHERE archived=0 AND source NOT LIKE '{{%'"
        rows = query(databases[0], sql + " AND id=?", (native_id,)) if native_id is not None else query(databases[0], sql + " ORDER BY updated_at DESC")
        for row in rows:
            path = Path(row["rollout_path"])
            if not path.resolve().is_relative_to(allowed):
                path = None
            name = row.get('native_title')
            native_title = name if isinstance(name, str) and name.strip() else index_titles.get(row['id'])
            title = display_title(row['title'], native=native_title,
                                  fallback=f"{Path(row['cwd']).name or 'Codex'} · 未命名任务")
            card = self.card("codex", row["id"], title, row["cwd"], row["updated_at"],
                      path=path, model=row["model"], native_source=row["source"], preview=row["title"])
            if path and row["source"] in {"cli", "exec"}:
                self._codex_rollout_status(card, path, previous, summaries)
            cards.append(card)
        self._jsonl_summaries["codex"] = summaries
        history = self.codex_root / "thread_history_1.sqlite"
        if not cards or not history.is_file():
            return
        # One fresh read-only connection per scan, rather than reopening the
        # history database twice for every card. Never cache execution status.
        with closing(sqlite3.connect(history.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            db.row_factory = sqlite3.Row
            # One short read snapshot avoids per-card locks and mixed turn/activity versions.
            db.execute("BEGIN")
            for card in cards:
                self.records[card["id"]]["history"] = history
                turn = db.execute("SELECT turn_id,status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1", (card["nativeId"],)).fetchone()
                if not turn:
                    continue
                card["lastTurnId"] = turn["turn_id"]
                card["lastTurnStatus"] = turn["status"]
                # Desktop history is the primary source; don't retain a conflicting
                # fallback liveness flag when both stores exist.
                card.update(status="unknown", active=False, statusReason="历史记录；未取得实时状态")
                recent = None
                if turn["status"] == "inProgress":
                    recent = db.execute("SELECT MAX(created_at_ms) AS latest FROM thread_items WHERE thread_id=? AND turn_id=?", (card["nativeId"], turn["turn_id"])).fetchone()["latest"]
                if turn["status"] == "inProgress" and recent and time.time() - recent / 1000 < 120:
                    card.update(status="running", active=True, statusReason="Codex 原生轮次进行中，最近2分钟有事件")
                elif turn["status"] == "completed":
                    card.update(status="idle", statusReason="Codex 上一轮已结束；不代表整个任务完成")
                elif turn["status"] == "failed":
                    card.update(status="attention", statusReason="Codex 上一轮失败，请查看原会话")
                elif turn["status"] == "interrupted":
                    card.update(status="idle", statusReason="Codex 上一轮已中断")
                else:
                    card["statusReason"] = "Codex 记录仍在进行，但缺少近期事件，实时状态待核验"

    def _codex_rollout_status(self, card, path, previous, summaries):
        # CLI 0.147.0 writes these structured lifecycle markers without the
        # desktop thread-history database. Never infer status from answer text.
        try:
            stat = path.stat()
            stamp = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            cached = previous.get(path)
            if cached and cached[0] == stamp:
                summary = cached[1]
            else:
                head = json_lines(path, budget=32768)
                tail = json_lines(path, tail=True, budget=65536)
                identity = next((r.get("payload", {}).get("id") for r in head
                                 if r.get("type") == "session_meta" and isinstance(r.get("payload"), dict)), None)
                marker = next((r["payload"] for r in reversed(tail) if r.get("type") == "event_msg"
                               and isinstance(r.get("payload"), dict)
                               and r["payload"].get("type") in {"task_started", "task_complete", "turn_aborted"}), {})
                summary = {"identity": identity, "turn": marker.get("turn_id"), "kind": marker.get("type"),
                           "activity": next((r["timestamp"] for r in reversed(tail) if isinstance(r.get("timestamp"), str)), None)}
            summaries[path] = (stamp, summary)
        except OSError:
            return
        if summary["identity"] != card["nativeId"] or not isinstance(summary["turn"], str) or not summary["turn"]:
            return
        status = {"task_started": "inProgress", "task_complete": "completed", "turn_aborted": "interrupted"}.get(summary["kind"])
        if not status:
            return
        card.update(lastTurnId=summary["turn"], lastTurnStatus=status)
        if status == "completed":
            card.update(status="idle", statusReason="Codex 原生轮次已结束；不代表整个任务完成")
        elif status == "interrupted":
            card.update(status="idle", statusReason="Codex 原生轮次已中断")
        else:
            try:
                stamp = datetime.fromisoformat(summary["activity"].replace("Z", "+00:00"))
                if stamp.tzinfo and -5 <= time.time() - stamp.timestamp() < 120:
                    card.update(status="running", active=True, statusReason="Codex 原生轮次进行中，最近2分钟有日志事件")
                else:
                    card["statusReason"] = "Codex 轮次尚无结束记录，实时状态待核验"
            except (AttributeError, ValueError, OverflowError):
                pass

    def _jsonl(self, tool, *, path=None, native_id=None):
        root = self.home / f".{tool}/projects"
        paths = [path] if path is not None else sorted(root.glob("*/*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)
        previous = self._jsonl_summaries.get(tool, {})
        summaries = dict(previous) if path is not None else {}
        for path in paths:
            if path.is_symlink() or not path.is_file():
                continue
            stat = path.stat()
            stamp = (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
            cached = previous.get(path)
            if cached and cached[0] == stamp:
                summary = cached[1]
            else:
                head = json_lines(path, budget=32768)
                tail = json_lines(path, tail=True, budget=262144 if tool == "qoder" else 32768)
                meta = next((r for r in head if r.get("cwd") and r.get("sessionId")), {})
                sid = meta.get("sessionId", path.stem)
                if not re.fullmatch(r"[\w-]+", sid):
                    continue
                metadata = [r for r in head + tail if r.get('sessionId', sid) == sid]
                native_title = next((r['customTitle'] for r in reversed(metadata)
                                     if isinstance(r.get('customTitle'), str) and r['customTitle'].strip()), None)
                if not native_title and tool == 'qoder':
                    native_title = next((r['aiTitle'] for r in reversed(metadata) if r.get('type') == 'ai-title'
                                         and isinstance(r.get('aiTitle'), str) and r['aiTitle'].strip()), None)
                prompt = next((text_content(r.get("message", {}).get("content")) for r in head
                               if r.get("type") == "user" and not r.get("isMeta")), '')
                title = display_title(prompt, native=native_title,
                                      fallback=f"{Path(meta.get('cwd') or '').name or TOOLS[tool]} · 未命名任务")
                model = next((r.get("model") or r.get("message", {}).get("model") for r in reversed(tail)
                              if r.get("model") or r.get("message", {}).get("model")), "")
                summary = {"sid": sid, "title": str(title)[:180] if title else None, "preview": task_preview(prompt), "cwd": meta.get("cwd"),
                           "model": model, "source": meta.get("entrypoint", ""), "activity": None}
                if tool == "qoder":
                    summary["state"], summary["activity"], summary["resultId"] = qoder_tail_state(tail, sid)
                else:
                    last = next((r for r in reversed(tail) if r.get("type") in ("user", "assistant") and not r.get("isMeta")), {})
                    ended = last.get("type") == "assistant" and last.get("message", {}).get("stop_reason") in ("end_turn", "stop_sequence")
                    summary["state"] = "idle" if ended else "unknown"
            # Cache bounded metadata and request preview, not full dialogs or live ownership.
            summaries[path] = (stamp, summary)
            if native_id is not None and summary["sid"] != native_id:
                continue
            card = self.card(tool, summary["sid"], summary["title"], summary["cwd"], stat.st_mtime,
                             path=path, model=summary["model"], native_source=summary["source"], preview=summary["preview"])
            state = summary["state"]
            if state == "idle":
                card.update(status="idle", statusReason="上次对话轮次已结束（历史记录，不代表实时在线）")
                if tool == "qoder":
                    card["lastTurnStatus"] = "completed"
                    if summary.get("resultId"):
                        card["lastTurnId"] = summary["resultId"]
            elif state == "inProgress":
                age = qoder_event_age(summary["activity"])
                if age is not None and age < QODER_ACTIVITY_WINDOW_SECONDS:
                    card.update(status="running", active=True, statusReason="Qoder 原生轮次进行中，最近2分钟有会话事件")
                elif age is not None:
                    card.update(lastActivityAt=summary["activity"], statusReason="Qoder 轮次尚无结束记录，运行状态待核验")
            elif state == "interrupted":
                card.update(status="idle", lastTurnStatus="interrupted", statusReason="Qoder 原生轮次已中断")
        self._jsonl_summaries[tool] = summaries

    def _hermes(self, native_id=None):
        db = self.home / ".hermes/state.db"
        if not db.is_file():
            return
        sql = "SELECT id,title,cwd,model,source,pinned,COALESCE(last_activity_at,started_at) AS updated FROM sessions WHERE archived=0 AND hidden=0 AND source IN ('cli','desktop','api_server','acp')"
        rows = query(db, sql + " AND id=?", (native_id,)) if native_id is not None else query(db, sql + " ORDER BY updated DESC")
        for row in rows:
            self.card("hermes", row["id"], row["title"], row["cwd"], row["updated"], db=db,
                      model=row["model"], pinned=row["pinned"], native_source=row["source"])

    def _opencode(self, native_id=None):
        root = self.opencode_root
        db = opencode_database(root)
        if db is None:
            return
        scope = opencode_store_scope(db)
        sql = "SELECT id,title,directory,time_updated FROM session WHERE time_archived IS NULL AND parent_id IS NULL"
        rows = query(db, sql + " AND id=?", (native_id,)) if native_id is not None else query(db, sql + " ORDER BY time_updated DESC")
        for row in rows:
            self.card("opencode", row["id"], row["title"], row["directory"], row["time_updated"], db=db, store_scope=scope)

    def _openclaw(self, native_id=None, *, index=None):
        indexes = [index] if index is not None else (self.home / ".openclaw/agents").glob("*/sessions/sessions.json")
        for index in indexes:
            if not index.is_file():
                continue
            values = read_json(index)
            if not isinstance(values, dict):
                continue
            for session in values.values():
                if not isinstance(session, dict) or not session.get("sessionId"):
                    continue
                sid = session["sessionId"]
                if native_id is not None and sid != native_id:
                    continue
                if not isinstance(sid, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}", sid):
                    continue
                base = index.parent.resolve()
                candidate = session.get("sessionFile")
                path = None
                for name in (candidate, f"{sid}.jsonl"):
                    if not isinstance(name, str) or not name.strip() or "\0" in name:
                        continue
                    try:
                        resolved = (base / name.strip()).resolve()
                    except (OSError, RuntimeError):
                        continue
                    if resolved.parent == base and resolved.suffix == ".jsonl" and resolved.is_file():
                        path = resolved
                        break
                card = self.card("openclaw", sid, session.get("displayName") or session.get("label"),
                          session.get("cwd"), session.get("updatedAt"), path=path, model=session.get("model"))
                self.records[card["id"]]["index"] = index

    def refresh_session(self, key):
        """Re-read one known source; discovery still belongs to the board scan."""
        record = self.records.get(key)
        if record is None:
            return next((row for row in self.refresh()["sessions"] if row["id"] == key), None)
        tool, native_id = record["card"]["tool"], record["card"]["nativeId"]
        self.process_error = False
        try:
            self.processes = self.process_reader()
        except (OSError, subprocess.SubprocessError):
            self.processes = []
            self.process_error = True
        self.records.pop(key)
        if tool in {"claude", "qoder"}:
            self._jsonl(tool, path=record["path"], native_id=native_id)
        elif tool == "openclaw":
            self._openclaw(native_id, index=record.get("index"))
        else:
            getattr(self, "_" + tool)(native_id)
        selected = {key: self.records[key]} if key in self.records else {}
        self._live_status({tool: executable(tool, self.home)}, records=selected)
        row = selected.get(key, {}).get("card")
        if row and self.codex_live and tool == "codex":
            self.codex_live.enrich([row])
        return row

    def refresh(self):
        self.records = {}
        self.process_error = False
        # Process discovery and history discovery are independent. Wait for
        # both before reporting ownership or enabling any source reply.
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="session-process-scan") as executor:
            process_scan = executor.submit(self.process_reader)
            providers = []
            binaries = {tool: executable(tool, self.home) for tool in TOOLS}
            for tool in TOOLS:
                error = ""
                try:
                    self._jsonl(tool) if tool in ("claude", "qoder") else getattr(self, "_" + tool)()
                except (OSError, ValueError, sqlite3.Error):
                    error = "会话存储暂不可读或版本格式不兼容"
                providers.append({"id": tool, "name": TOOLS[tool], "installed": bool(binaries[tool]),
                                  "count": sum(r["card"]["tool"] == tool for r in self.records.values()),
                                  "processCount": 0, "error": error})
            try:
                self.processes = process_scan.result()
            except (OSError, subprocess.SubprocessError):
                self.processes = []
                self.process_error = True
        for provider in providers:
            provider["processCount"] = sum(p["tool"] == provider["id"] for p in self.processes)
        self._live_status(binaries)
        live = self.codex_live.enrich([r["card"] for r in self.records.values()]) if self.codex_live else {
            "connected": False, "reason": "未配置 Codex 原运行端接口；当前仅可查看或跳转原应用"}
        return {"source": "local-cli", "fetchedAt": iso(time.time()), "providers": providers,
                "sessions": sorted((r["card"] for r in self.records.values()), key=lambda r: r["updatedAt"] or "", reverse=True),
                "limitPerProvider": None, "processError": self.process_error, "codexLive": live}

    def _live_status(self, binaries=None, *, records=None):
        # Share discovery within this scan only. A later scan must observe CLI
        # installation changes, just as it observes fresh process ownership.
        if binaries is None:
            binaries = {tool: executable(tool, self.home) for tool in TOOLS}
        records = self.records if records is None else records
        selected_tools = {record["card"]["tool"] for record in records.values()}
        for path in (self.home / ".claude/sessions").glob("*.json") if "claude" in selected_tools else ():
            try:
                item = read_json(path)
                if not any(p["pid"] == item.get("pid") and p["tool"] == "claude" for p in self.processes):
                    continue
                record = records.get("claude:" + str(item.get("sessionId")))
                if record:
                    native_status = item.get("status")
                    waiting = {"waiting_for_permission": "approval", "waiting_for_input": "input"}.get(native_status)
                    status = "attention" if waiting else {"idle": "idle", "working": "running", "running": "running"}.get(native_status, "unknown")
                    card = record["card"]
                    card.update(active=True, status=status, statusReason="Claude 原生进程登记状态")
                    if waiting:
                        card["waitingFor"] = [waiting]
                    else:
                        card.pop("waitingFor", None)
            except (OSError, ValueError):
                continue
        registry = self.home / ".hermes/runtime/active_sessions.json"
        if "hermes" in selected_tools and registry.is_file():
            try:
                for owner in read_json(registry).get("entries", []):
                    record = records.get("hermes:" + str(owner.get("session_id")))
                    if record and any(p["pid"] == owner.get("pid") and p["tool"] == "hermes" for p in self.processes):
                        record["card"].update(active=True, statusReason="Hermes 有会话所有者；未提供任务运行状态")
            except (OSError, ValueError):
                pass
        codex_server = any(p["tool"] == "codex" and p.get("server") for p in self.processes)
        unknown_project = {p.get("pid") for p in self.processes if p.get("server") or not p.get("cwd")}
        resolved_paths = {}
        for record in records.values():
            row = record["card"]
            busy = self.conflict(row, resolved_paths)
            row["ownerDetected"] = bool(busy)
            if row["tool"] == "hermes":
                row["replyReason"] = "当前 Hermes 运行端未提供原会话投递接口，请在原窗口回复；看板不会绕过审批"
            unverified_codex = row["tool"] == "codex" and codex_server and not row["active"]
            if unverified_codex and not self.conflict(row, resolved_paths, ignored_pids=unknown_project):
                row["ownerUnverified"] = True
            else:
                row.pop("ownerUnverified", None)
            if busy and not row["active"] and row["status"] == "unknown":
                row["statusReason"] = ("检测到 Codex 后台服务，此会话的占用情况待核验" if unverified_codex
                                       else "同项目有工具进程；尚不能精确对应此会话")
            if row["tool"] in ("codex", "claude", "qoder"):
                row["replyReason"] = ("进程状态不可读，暂不续聊" if self.process_error else
                    "请在原 Codex 窗口核验会话，或连接该窗口的本机接口" if unverified_codex else
                    "会话/同项目仍由原工具占用，请先在原窗口处理" if busy or row["active"] else
                    "CLI 未安装" if not binaries[row["tool"]] else
                    "原项目目录不存在" if not Path(row["cwd"]).is_dir() or not row["cwd"] else
                    "Codex IDE 会话请在原应用续聊" if row["tool"] == "codex" and record["source"] not in ("cli", "exec") else "")
                row["replySupported"] = not row["replyReason"]

    def conflict(self, row, resolved_paths=None, *, ignored_pids=()):
        paths = {} if resolved_paths is None else resolved_paths
        def resolve(path):
            if path not in paths:
                paths[path] = Path(path).resolve()
            return paths[path]
        return any(p.get("pid") not in ignored_pids and p["tool"] == row["tool"] and (p.get("server") or not p["cwd"]
                   or resolve(p["cwd"]) == resolve(row["cwd"]))
                   for p in self.processes)

    def messages(self, key, *, before=None, limit=60, tool_boundary=None):
        from .transcripts import TranscriptReader
        if not hasattr(self, "_transcripts"):
            self._transcripts = TranscriptReader()
        return self._transcripts.page(self.records[key], before=before, limit=limit, tool_boundary=tool_boundary)

    def statusline_history(self, tool, native_id, scope, *, before=None, limit=60):
        from .transcripts import TranscriptReader

        # A deep link never changes the connected catalog's source or records.
        source = Catalog(self.home, codex_root=self.codex_root)
        if tool == "codex":
            store = self.codex_root.resolve()
            source._codex(native_id)
        else:
            if not self._statusline_claude_root.is_absolute():
                raise ValueError("CLAUDE_CONFIG_DIR 必须使用绝对路径")
            root = (self._statusline_claude_root / "projects").resolve()
            paths = list(root.glob(f"*/{native_id}.jsonl"))
            if len(paths) != 1:
                return None
            path = paths[0]
            store = path.resolve()
            if store != path or not store.is_file():
                return None
            source._jsonl(tool, path=path, native_id=native_id)
        if len(source.records) != 1:
            return None
        record = next(iter(source.records.values()))
        card = record["card"]
        cwd = Path(card["cwd"])
        if not cwd.is_absolute():
            return None
        key = b"\0".join((tool.encode(), os.fsencode(store), os.fsencode(cwd.resolve())))
        if hashlib.sha256(key).hexdigest() != scope:
            return None

        if not hasattr(self, "_statusline_transcripts"):
            self._statusline_transcripts = TranscriptReader()
        page = self._statusline_transcripts.page(record, before=before, limit=limit)
        note = page["historyNote"] if page["sourceId"] == "unavailable" else "这一页没有可显示的对话正文。"
        return {"title": card["title"], "toolName": card["toolName"], "messages": [
            {key: row[key] for key in ("role", "text", "truncated") if key in row}
            for row in page["messages"] if row["text"]
        ], "nextCursor": page["nextCursor"], "historyNote": note}

    def tool_detail(self, key, message_id, part_id, *, boundary='', output_window='tail', output_cursor=None):
        if not hasattr(self, '_transcripts'):
            raise ValueError('请先读取原历史，再展开工具步骤')
        return self._transcripts.tools.detail(self.records[key], message_id, part_id, boundary=boundary,
            output_window=output_window, output_cursor=output_cursor)

    def history_boundary(self, key):
        from .transcripts import TranscriptReader
        if not hasattr(self, "_transcripts"):
            self._transcripts = TranscriptReader()
        return self._transcripts.page(self.records[key], limit=1, capture=True)["startCursor"]

    def history_checkpoint(self, key, boundary, message_id, position):
        from .transcripts import TranscriptReader
        from .source_checkpoints import checkpoint
        if not hasattr(self, "_transcripts"):
            self._transcripts = TranscriptReader()
        return checkpoint(self._transcripts, self.records[key], boundary, message_id, position)
