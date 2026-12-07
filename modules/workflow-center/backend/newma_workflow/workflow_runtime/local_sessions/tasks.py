"""Board-owned tasks. Native CLI records are never changed by this store."""
from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path

from .session_titles import display_title

LANES = {"todo", "incomplete", "running", "review", "done"}
ACTIONS = {"archive", "trash", "restore", "todo", "incomplete", "review", "done"}
ACTIVE_RUNS = {"submitting", "queued", "running"}
BLOCKED_RUNS = ACTIVE_RUNS | {"unconfirmed"}
TERMINAL_TURNS = {"completed", "failed", "interrupted"}
CONFIRMED_REPLIES = {"completed", "delivered", "cancelled"}
_WORK_UNSPECIFIED = object()


def file_restore_blocked(run):
    return any(((run or {}).get(field) or {}).get("status") in {"submitting", "unconfirmed"}
               for field in ("fileRestore", "nativeRevert"))


def opencode_checkpoint_has_ambiguous_inputs(run, accepted=()):
    inputs = run.get("inputs", {})
    return (any(item.get("status") not in {"delivered", "rejected", "cancelled"} for item in inputs.values())
            or {key for key, item in inputs.items() if item.get("status") == "delivered"} != set(accepted))


def now():
    return datetime.now(timezone.utc).isoformat()


def project_path_key(value):
    drive = len(value) >= 3 and value[0].isascii() and value[0].isalpha() and value[1] == ":" and value[2] in "/\\"
    if drive or value.startswith("\\\\"):
        trimmed = value.rstrip("/\\")
        return value[:3] if drive and len(trimmed) == 2 else trimmed
    return (value.rstrip("/") or "/") if value.startswith("/") else value


def running(session):
    return bool(session and (session.get("status") == "running"
                             or (session.get("lastReply") or {}).get("status") == "running"))


def reply_turn_settled(session, reply):
    return bool(reply.get("turnId") and reply["turnId"] == session.get("lastTurnId")
                and session.get("lastTurnStatus") in TERMINAL_TURNS)


def source_completion_block(task, session):
    if not session:
        return ""
    if session.get("waitingFor"):
        return "原会话仍在等待审批或回答"
    reply = session.get("lastReply") or {}
    if reply.get("status") == "unconfirmed":
        return "投递结果待核验"
    if (session.get("status") == "queued" or session.get("lastTurnStatus") == "inProgress"
            or (session.get("status") == "unknown" and session.get("lastActivityAt")
                and (task.get("lane") == "running" or session.get("tool") == "qoder" and (task.get("qoderRunObserved") or reply.get("id"))))
            or (session.get("status") == "unknown" and any(session.get(key)
                for key in ("active", "ownerDetected", "ownerUnverified")))):
        return "原会话执行状态待核验"
    if (reply.get("status") == "delivered" and not (reply.get("id") and task.get("settledReplyId") == reply["id"])
            and not reply_turn_settled(session, reply)):
        return "已投递，尚未核验本轮结束"
    return ""


def managed(task):
    return bool(task and (task.get("source") == "manual" or task.get("nativeSource")))


def initial_lane(session):
    if running(session):
        return "running"
    if (session.get("lastReply") or {}).get("status") == "cancelled" or session.get("lastTurnStatus") == "interrupted":
        return "incomplete"
    return "review" if (session.get("waitingFor") or session.get("status") == "attention"
                         or (session.get("lastTurnStatus") in ("completed", "failed") and session.get("tool") != "qoder")
                         or (session.get("lastReply") or {}).get("status") in ("completed", "unconfirmed", "delivered")) else "incomplete"


class TaskStore:
    def __init__(self, path: Path | str = ":memory:"):
        if str(path) != ":memory:":
            Path(path).parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        with self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS board_tasks (
                id TEXT PRIMARY KEY, session_id TEXT UNIQUE, payload TEXT NOT NULL
            )""")
            self.db.execute("""CREATE TABLE IF NOT EXISTS board_runs (
                id TEXT PRIMARY KEY, task_id TEXT NOT NULL, payload TEXT NOT NULL
            )""")
            self.db.execute("CREATE INDEX IF NOT EXISTS board_runs_task ON board_runs(task_id)")
            self.db.execute("CREATE TABLE IF NOT EXISTS board_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
            self.db.execute("""CREATE TABLE IF NOT EXISTS codex_watch_receipts (
                request_key TEXT PRIMARY KEY, task_id TEXT NOT NULL, session_id TEXT NOT NULL,
                review_token TEXT NOT NULL, decision TEXT NOT NULL, status TEXT NOT NULL
            )""")
            self.db.execute("INSERT OR IGNORE INTO board_metadata VALUES ('draft_scope', ?)", (str(uuid.uuid4()),))
            self.draft_scope = self.db.execute("SELECT value FROM board_metadata WHERE key='draft_scope'").fetchone()[0]

    def close(self):
        self.db.close()

    def codex_watch_receipt(self, request_key):
        with self.lock:
            row = self.db.execute("SELECT status FROM codex_watch_receipts WHERE request_key=?", (request_key,)).fetchone()
            return row['status'] if row else None

    def reserve_codex_watch_decision(self, request_key, task_id, session_id, review_token, decision):
        with self.lock, self.db:
            inserted = self.db.execute("INSERT OR IGNORE INTO codex_watch_receipts VALUES (?,?,?,?,?,?)",
                (request_key, task_id, session_id, review_token, decision, 'unconfirmed')).rowcount == 1
            return inserted, self.codex_watch_receipt(request_key)

    def mark_codex_watch_decision_sent(self, request_key):
        with self.lock, self.db:
            self.db.execute("UPDATE codex_watch_receipts SET status='sent' WHERE request_key=? AND status='unconfirmed'", (request_key,))

    def set_native_terminal_access(self, task_id, revision, access):
        """Persist an explicit card permission, without changing native history."""
        with self.lock, self.db:
            task = self.get(task_id)
            if not task or task["revision"] != revision:
                raise ValueError("卡片已变化，请读取状态后重新确认")
            if access is None:
                task.pop("nativeTerminalAccess", None)
            else:
                task["nativeTerminalAccess"] = access
            task.update(revision=revision + 1, updatedAt=now())
            self._save(task)
            return task

    def _all(self):
        return [json.loads(r["payload"]) for r in self.db.execute("SELECT payload FROM board_tasks")]

    def _save(self, task):
        self.db.execute("INSERT INTO board_tasks VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
                        (task["id"], task.get("sessionId"), json.dumps(task, ensure_ascii=False)))

    def sync(self, sessions):
        """Keep disposition/manual decisions across scans; never re-import tombstones."""
        if not sessions:
            return
        with self.lock, self.db:
            if len(sessions) == 1:
                row = self.db.execute("SELECT payload FROM board_tasks WHERE session_id=?", (sessions[0]["id"],)).fetchone()
                existing = {sessions[0]["id"]: json.loads(row["payload"])} if row else {}
            else:
                existing = {t.get("sessionId"): t for t in self._all() if t.get("sessionId")}
            for session in sessions:
                sid = session["id"]
                task = existing.get(sid)
                if task and task.get("nativeSource"):
                    # After explicit adoption the native history remains readable,
                    # but board runs, not later scans, own progress and model state.
                    continue
                old = dict(task) if task else None
                stamp = now()
                reply = session.get("lastReply") or {}
                reply_id, reply_status = reply.get("id"), reply.get("status")
                turn_id = session.get("lastTurnId")
                qoder = session["tool"] == "qoder"
                settled_reply_id = reply_id if reply_status == "delivered" and reply_turn_settled(session, reply) else None
                if not task:
                    task = dict(id=str(uuid.uuid4()), sessionId=sid, title=session["title"],
                                description="", project=session.get("projectName", ""), tool=session["tool"],
                                model=session.get("model", ""), lane=initial_lane(session), manualLane=False,
                                disposition="active", previousDisposition="active", source="session",
                                createdAt=stamp, updatedAt=stamp, revision=1, observedReplyId=reply_id, observedTurnId=turn_id)
                else:
                    task.update(title=session["title"], project=session.get("projectName", ""),
                                tool=session["tool"], model=session.get("model", ""))
                    new_reply = reply_id and "observedReplyId" in task and reply_id != task["observedReplyId"]
                    silent_qoder_turn = (qoder and task["lane"] == "running" and session.get("status") == "unknown"
                                         and session.get("lastActivityAt") and not session.get("waitingFor"))
                    if running(session):
                        # A new real execution reopens work; ordinary messages do not.
                        task.update(lane="running", manualLane=False)
                    elif (new_reply and not silent_qoder_turn and reply_status != "reviewed"
                          and (task["lane"] != "done" or reply_status in CONFIRMED_REPLIES)):
                        # A short run may finish between two scans. Its new
                        # receipt is execution evidence even if running was missed.
                        task.update(lane=initial_lane(session), manualLane=False)
                    elif ("observedTurnId" in task and turn_id and turn_id != task["observedTurnId"]
                          and (not qoder or task.get("qoderResultBaseline"))
                          and (session.get("lastTurnStatus") in TERMINAL_TURNS or session.get("waitingFor"))):
                        # A new native turn can finish or start waiting for input between scans.
                        task.update(lane="review" if qoder and session.get("lastTurnStatus") == "completed"
                                    else initial_lane(session), manualLane=False)
                    elif (not task["manualLane"] and task["lane"] == "review" and session.get("status") == "idle"
                          and turn_id and turn_id == task.get("observedTurnId")
                          and session.get("lastTurnStatus") == "interrupted"):
                        # An approval-waiting turn can be interrupted without
                        # ever returning to the running lane first.
                        task["lane"] = "incomplete"
                    elif (not task["manualLane"] and task["lane"] == "incomplete"
                          and session.get("lastTurnStatus") in ("completed", "failed") and not qoder):
                        task["lane"] = initial_lane(session)
                    elif (not task["manualLane"] and task["lane"] == "review" and session.get("status") == "unknown"
                          and not (task.get("observedRunReturn") or task.get("observedTurnId") or task.get("observedReplyId") or task.get("currentRun"))
                          and initial_lane(session) == "incomplete"):
                        # Older imports put unidentified history in review automatically.
                        task["lane"] = "incomplete"
                    elif not task["manualLane"] and (session.get("waitingFor") or session.get("status") == "attention"
                                                     or task["lane"] == "running"):
                        lane = initial_lane(session)
                        interrupted = reply_status == "cancelled" or session.get("lastTurnStatus") == "interrupted"
                        if silent_qoder_turn:
                            # The unchanged receipt may describe the previous native turn.
                            lane = "running"
                        elif task["lane"] == "running" and session.get("status") == "idle" and not interrupted:
                            lane = "review"
                            task["observedRunReturn"] = True
                        task["lane"] = lane
                if task["lane"] != "review" or (old and old.get("observedTurnId") != turn_id and turn_id):
                    task.pop("observedRunReturn", None)
                if qoder:
                    if session.get("status") == "running":
                        task["qoderRunObserved"] = True
                    elif session.get("lastTurnStatus") in TERMINAL_TURNS:
                        task.pop("qoderRunObserved", None)
                # Keep the accepted card's baseline when an older unresolved
                # receipt takes priority or a new turn is not verified yet.
                if reply_id and (task["lane"] != "done" or reply_status in CONFIRMED_REPLIES):
                    task["observedReplyId"] = reply_id
                task.setdefault("observedReplyId", None)
                if settled_reply_id:
                    task["settledReplyId"] = settled_reply_id
                if turn_id and (task["lane"] != "done" or session.get("lastTurnStatus") in TERMINAL_TURNS):
                    task["observedTurnId"] = turn_id
                if qoder and (old is None or turn_id or task["lane"] != "done"):
                    # An old accepted card needs an identified baseline before it can reopen on a new result.
                    task["qoderResultBaseline"] = True
                if old is not None:
                    if old != task:
                        task.update(revision=task["revision"] + 1, updatedAt=stamp)
                    else:
                        continue
                self._save(task)

    def list(self, sessions=(), *, view="active", query="", tool="", project=""):
        by_id = {s["id"]: s for s in sessions}
        terms = query.lower().split()
        selected_project = project_path_key(project)
        with self.lock:
            rows = []
            for task in self._all():
                session = by_id.get(task.get("sessionId"))
                row = {**task, "session": session, "running": running(session) or
                       (task.get("currentRun") or {}).get("status") in ACTIVE_RUNS}
                if not session and row.get('source') == 'session' and not row.get('nativeSource'):
                    row['title'] = display_title(row['title'], fallback=f"{row['project']} · 未命名任务")
                if view != "all" and row["disposition"] != view:
                    continue
                source = session or {}
                cwd = source.get("cwd") or ""
                if tool and row["tool"] != tool:
                    continue
                if project and row["project"] != project and project_path_key(cwd or row["project"] or "未分组") != selected_project:
                    continue
                if terms:
                    preview = row["description"] or ((row.get("currentRun") or {}).get("request") or {}).get("text") or source.get("preview") or ""
                    text = " ".join((row["title"], row["description"], row["project"], cwd, row["tool"],
                                     preview[:400], source.get("statusReason") or "")).lower()
                    if not all(term in text for term in terms):
                        continue
                rows.append(row)
            return sorted(rows, key=lambda r: r["session"].get("updatedAt") or r["updatedAt"]
                          if r["session"] else r["updatedAt"], reverse=True)

    def get(self, task_id, sessions=()):
        with self.lock:
            row = self.db.execute("SELECT payload FROM board_tasks WHERE id=?", (task_id,)).fetchone()
            if not row:
                return None
            task = json.loads(row["payload"])
            session = next((s for s in sessions if s["id"] == task.get("sessionId")), None)
            if not session and task.get('source') == 'session' and not task.get('nativeSource'):
                task['title'] = display_title(task['title'], fallback=f"{task['project']} · 未命名任务")
            return {**task, "session": session, "running": running(session) or
                    (task.get("currentRun") or {}).get("status") in ACTIVE_RUNS}

    def create(self, data, request_id):
        # A stable creation ID avoids duplicates when the response is lost.
        with self.lock, self.db:
            row = self.db.execute("SELECT payload FROM board_tasks WHERE id=?", (request_id,)).fetchone()
            if row:
                existing = json.loads(row["payload"])
                if any(existing.get(key, "") != value.strip() for key, value in data.items()):
                    raise ValueError("此任务已保存且内容不同，请刷新后编辑已有任务")
                return existing
            stamp = now()
            task = dict(id=request_id, sessionId=None, title=data["title"].strip(),
                        description=data.get("description", "").strip(), project=data.get("project", "").strip(),
                        tool=data.get("tool", "codex"), model=data.get("model", "").strip(),
                        lane="todo", manualLane=True, disposition="active", previousDisposition="active",
                        source="manual", createdAt=stamp, updatedAt=stamp, revision=1)
            self._save(task)
            return task

    def set_priority(self, task_id, revision, priority, *, priority_revision=None, expected_work=_WORK_UNSPECIFIED):
        """Save a board assessment without touching progress or source activity."""
        with self.lock, self.db:
            row = self.db.execute("SELECT payload FROM board_tasks WHERE id=?", (task_id,)).fetchone()
            if not row:
                raise ValueError("任务已变化，请刷新后重新评估")
            task = json.loads(row["payload"])
            current_priority_revision = task.get("priorityRevision", 0)
            if priority_revision is None:
                if task["revision"] != revision:
                    raise ValueError("任务已变化，请刷新后重新评估")
            elif current_priority_revision != priority_revision:
                raise ValueError("优先级已被更新，请核对最新评估")
            run_id = (task.get("currentRun") or {}).get("id")
            turn_id = task.get("observedTurnId")
            current_work = f"run:{run_id}" if run_id else f"turn:{turn_id}" if turn_id else None
            before_first = task.get("priorityReviewedWork") == "before-first-run" and not task.get("firstStartedRunId")
            # A queued assessment submitted after the first execution started must be reconsidered.
            edit_work = f"before-first-run:{run_id}" if before_first and run_id else current_work
            if expected_work is not _WORK_UNSPECIFIED and expected_work not in (current_work, edit_work):
                raise ValueError("会话轮次已变化，请核对后重新评估")
            work = current_work if priority else None
            if (priority and (before_first or not work) and task.get("source") == "manual"
                    and not any(task.get(key) for key in ("sessionId", "nativeSource", "branchSource"))):
                work = "before-first-run"
            if task.get("priority") != priority or task.get("priorityReviewedWork") != work:
                current_priority_revision += 1
                task.update(priority=priority, priorityRevision=current_priority_revision, revision=task["revision"] + 1)
                if work:
                    task["priorityReviewedWork"] = work
                else:
                    task.pop("priorityReviewedWork", None)
                updated = self.db.execute("UPDATE board_tasks SET payload=? WHERE id=? AND payload=?",
                                          (json.dumps(task, ensure_ascii=False), task_id, row["payload"]))
                if updated.rowcount != 1:
                    raise ValueError("任务已变化，请刷新后重新评估")
            result = {"id": task_id, "revision": task["revision"], "priority": priority}
            if priority_revision is not None:
                result.update(priorityRevision=current_priority_revision, priorityReviewedWork=work)
            return result

    def apply(self, targets, action, sessions=(), *, process_error=False, completion_blocks=None):
        if action not in ACTIONS:
            raise ValueError("不支持此操作；进行中状态只能由真实执行更新")
        by_id = {s["id"]: s for s in sessions}
        changed, skipped = [], []
        with self.lock, self.db:
            all_tasks = {t["id"]: t for t in self._all()}
            seen = set()
            for target in targets:
                tid = target["id"]
                if tid in seen:
                    continue
                seen.add(tid)
                task = all_tasks.get(tid)
                reason = ""
                session = by_id.get(task.get("sessionId")) if task else None
                if not task:
                    reason = "任务不存在"
                elif target["revision"] != task["revision"]:
                    reason = "任务已变化，请刷新后重试"
                elif (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS or file_restore_blocked(task.get("currentRun")):
                    reason = "本卡执行尚未结束或结果待核验，未整理"
                elif action != "restore" and (running(session) or (task.get("sessionId") and process_error)):
                    reason = "任务仍在运行或运行状态无法核验，未整理"
                elif action in LANES and task["disposition"] != "active":
                    reason = "请先恢复任务"
                elif action == "archive" and task["disposition"] == "trash":
                    reason = "回收站任务请先恢复，再归档"
                elif action == "done":
                    reason = ("任务已确认完成" if task["lane"] == "done"
                              else source_completion_block(task, session) or (completion_blocks or {}).get(tid))
                if reason:
                    skipped.append({"id": tid, "reason": reason})
                    continue
                if action in ("archive", "trash"):
                    if task["disposition"] == action:
                        skipped.append({"id": tid, "reason": "任务已在目标分类"})
                        continue
                    task["previousDisposition"] = task["disposition"]
                    task["disposition"] = action
                elif action == "restore":
                    task["disposition"] = (task.get("previousDisposition", "active")
                                           if task["disposition"] == "trash" else "active")
                    task["previousDisposition"] = "active"
                else:
                    task.pop("observedRunReturn", None)
                    task.update(lane=action, manualLane=True)
                task.update(updatedAt=now(), revision=task["revision"] + 1)
                self._save(task)
                changed.append(task)
        return {"changed": changed, "skipped": skipped}

    def branch(self, source, session, target_id, revision):
        """Create one durable pending branch card; no CLI call or source mutation."""
        tool = session["tool"]
        branch_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"newma-kanban-{tool}-branch:" + source["id"]))
        with self.lock, self.db:
            existing = self.get(branch_id)
            if existing:
                return existing
            current = self.get(source["id"])
            if not current or current["revision"] != revision or current["disposition"] != "active":
                raise ValueError("来源任务已变化，请刷新后重新确认")
            if current.get("sessionId") != session["id"] or current["tool"] != tool or tool not in {"codex", "claude", "opencode"}:
                raise ValueError("仅支持从已识别的 Codex / Claude / OpenCode 原会话建立分支")
            stamp = now()
            task = dict(id=branch_id, sessionId=None, title=(source["title"] + " · 看板分支")[:240],
                description="", project=session.get("projectName", ""), tool=tool, model=session.get("model", ""),
                lane="todo", manualLane=True, disposition="active", previousDisposition="active", source="manual",
                createdAt=stamp, updatedAt=stamp, revision=1)
            task["branchSource"] = {"taskId": source["id"], "sessionId": session["id"],
                "threadId": session["nativeId"], "title": source["title"], "targetId": target_id, "tool": tool}
            self._save(task)
            return task

    def branch_task(self, source_id, tool="codex"):
        return self.get(str(uuid.uuid5(uuid.NAMESPACE_URL, f"newma-kanban-{tool}-branch:" + source_id)))

    def checkpoint_branch_id(self, source_id, run_id, position):
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f"newma-kanban-checkpoint:{source_id}:{run_id}:{position}"))

    def branch_checkpoint(self, source_id, run_id, position, turn_id, revision):
        """Persist the server-verified fork boundary, without invoking any CLI."""
        if position not in {"before", "after"} or not turn_id:
            raise ValueError("分支位置无效")
        branch_id = self.checkpoint_branch_id(source_id, run_id, position)
        with self.lock, self.db:
            existing = self.get(branch_id)
            if existing:
                return existing
            source, run = self.get(source_id), self.run(run_id)
            if (not source or source["revision"] != revision or source["disposition"] != "active"
                    or any(item["status"] in BLOCKED_RUNS for item in self.runs(source_id))):
                raise ValueError("来源任务已变化或仍在执行，请刷新后再建立分支")
            if (not run or run["taskId"] != source_id or run["status"] not in {"completed", "failed", "cancelled"}
                    or run["request"]["adapter"] not in {"codex-native", "claude-native", "opencode-native"} or run["request"].get("operation")
                    or not run.get("nativeThreadId")):
                raise ValueError("来源不是已结束且可定位的原生对话轮次")
            if run["request"]["adapter"] == "opencode-native" and position == "after" and run["status"] != "completed":
                raise ValueError("OpenCode 此轮未正常完成，无法确定回复后的边界")
            tool = run["request"]["adapter"].removesuffix("-native")
            stamp = now()
            task = dict(id=branch_id, sessionId=None, title=(source["title"] + (" · 修改分支" if position == "before" else " · 历史分支"))[:240],
                description=(run["request"].get("text") or (run["title"] + "\n\n" + run["description"])) if position == "before" else "", project=source.get("project", ""),
                tool=tool, model=run["request"].get("model", ""), lane="todo", manualLane=True, disposition="active",
                previousDisposition="active", source="manual", createdAt=stamp, updatedAt=stamp, revision=1)
            checkpoint = {"runId": run_id, "turnId": turn_id["turnId"] if isinstance(turn_id, dict) else turn_id, "position": position}
            if isinstance(turn_id, dict):
                checkpoint.update(messageIds=turn_id["messageIds"], receiptIds=turn_id["receiptIds"])
            task["branchSource"] = {"taskId": source_id, "sessionId": source.get("sessionId"), "threadId": run["nativeThreadId"],
                "title": source["title"], "targetId": run["request"]["targetId"], "tool": tool,
                "checkpoint": checkpoint}
            self._save(task)
            return task

    def session_task(self, session_id):
        with self.lock:
            row = self.db.execute("SELECT payload FROM board_tasks WHERE session_id=?", (session_id,)).fetchone()
            return json.loads(row["payload"]) if row else None

    def adopted_session(self, session_id):
        task = self.session_task(session_id)
        return task if task and task.get("nativeSource") else None

    def source_checkpoint_branch_id(self, source_id, message_id, position):
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f"newma-kanban-source-checkpoint:{source_id}:{message_id}:{position}"))

    def branch_history(self, source_id, message_id, position, checkpoint, revision):
        """Create an unstarted card from a server-resolved, fixed source-history message."""
        with self.lock, self.db:
            branch_id = self.source_checkpoint_branch_id(source_id, message_id, position)
            existing = self.get(branch_id)
            if existing:
                return existing
            source = self.get(source_id)
            native = source.get("nativeSource") if source else None
            if (not native or source["revision"] != revision or source["disposition"] != "active"
                    or any(run["status"] in BLOCKED_RUNS for run in self.runs(source_id))):
                raise ValueError("原会话已变化或仍在执行，请重新核验")
            if position not in {"before", "after"} or native["tool"] not in {"codex", "claude"}:
                raise ValueError("原历史分支位置无效")
            field = ("beforeMessageId" if position == "before" else "lastMessageId") if native["tool"] == "claude" else (
                "beforeTurnId" if position == "before" else "lastTurnId")
            if checkpoint.get("threadId") != native["threadId"] or not checkpoint.get(field):
                raise ValueError("原历史与分支位置不一致")
            stamp = now()
            task = dict(id=branch_id, sessionId=None, title=(source["title"] + (" · 修改分支" if position == "before" else " · 历史分支"))[:240],
                description=checkpoint.get("text", "") if position == "before" else "", project=source.get("project", ""),
                tool=native["tool"], model=source.get("model", ""), lane="todo", manualLane=True, disposition="active",
                previousDisposition="active", source="manual", createdAt=stamp, updatedAt=stamp, revision=1)
            task["branchSource"] = {"taskId": source_id, "sessionId": native["sessionId"], "threadId": native["threadId"],
                "title": source["title"], "targetId": native["targetId"], "tool": native["tool"],
                "historyCheckpoint": {"messageId": message_id, "position": position, "anchor": checkpoint[field],
                                      "boundary": native["historyBoundary"]}}
            self._save(task)
            return self.get(branch_id)

    def adopt(self, task_id, session, target_id, revision, history_boundary):
        """Bind the existing card; confirmation/source checks belong to NativeAdoptions."""
        with self.lock, self.db:
            task = self.get(task_id)
            if not task or task["disposition"] != "active" or task["source"] != "session":
                raise ValueError("仅可接入活动的原会话卡片")
            if (session["tool"] not in {"codex", "claude", "qoder"} or task.get("sessionId") != session["id"]
                    or task["tool"] != session["tool"] or not session.get("nativeId")):
                raise ValueError("原会话身份不一致，未接入")
            previous = task.get("nativeSource")
            if previous:
                if (previous["threadId"], previous["targetId"]) != (session["nativeId"], target_id):
                    raise ValueError("本卡已绑定其他原会话或工程")
                return task
            if task["revision"] != revision or self.runs(task_id):
                raise ValueError("来源任务已变化，请刷新后重新确认")
            if not history_boundary:
                raise ValueError("尚未固定原历史边界")
            stamp = now()
            task = {k: v for k, v in task.items() if k not in {"session", "running"}}
            task["nativeSource"] = {"sessionId": session["id"], "threadId": session["nativeId"],
                "tool": session["tool"], "targetId": target_id, "confirmedAt": stamp, "historyBoundary": history_boundary}
            task.update(revision=revision + 1, updatedAt=stamp)
            self._save(task)
            return task

    def branch_source(self, task_id, workspace, targets, tool="codex", *, opencode_scope=None):
        task = self.get(task_id)
        source = task.get("branchSource") if task else None
        if not source:
            return None
        target = targets.get(source["targetId"])
        if (source.get("tool", "codex") != tool or task["source"] != "manual" or task["disposition"] != "active" or not target or
                Path(target["workspace"]).resolve() != Path(workspace).resolve()):
            raise ValueError("分支任务的工程范围不一致")
        if history := source.get("historyCheckpoint"):
            original = self.get(source["taskId"])
            native = original.get("nativeSource") if original else None
            if (not native or tool not in {"codex", "claude"} or history.get("position") not in {"before", "after"}
                    or not history.get("anchor") or native["historyBoundary"] != history.get("boundary")
                    or any(native[key] != source.get(key) for key in ("sessionId", "threadId", "targetId", "tool"))):
                raise ValueError("原历史分支来源与已接入会话不一致")
            before, after = ("beforeMessageId", "lastMessageId") if tool == "claude" else ("beforeTurnId", "lastTurnId")
            return {"threadId": source["threadId"], before if history["position"] == "before" else after: history["anchor"]}
        if checkpoint := source.get("checkpoint"):
            run = self.run(checkpoint["runId"])
            if (tool not in {"codex", "claude", "opencode"} or not run or run["taskId"] != source["taskId"] or run.get("nativeThreadId") != source["threadId"]
                    or run["request"]["targetId"] != source["targetId"] or run["status"] not in {"completed", "failed", "cancelled"}
                    or run["request"]["adapter"] != tool + "-native" or run["request"].get("operation")
                    or checkpoint.get("position") not in {"before", "after"} or not checkpoint.get("turnId")):
                raise ValueError("历史分支来源与已保存轮次不一致")
            if tool == "opencode":
                receipts = checkpoint.get("receiptIds", [])
                messages = checkpoint.get("messageIds", [])
                if checkpoint["position"] == "after" and (opencode_checkpoint_has_ambiguous_inputs(run, receipts)
                    or receipts and (not isinstance(messages, list) or len(messages) != len(receipts) + 1 or messages[-1] != checkpoint["turnId"])):
                    raise ValueError("此 OpenCode 轮次含已接收或待核验的补充，暂不能确定历史分支边界")
                if checkpoint["position"] == "after" and run["status"] != "completed":
                    raise ValueError("OpenCode 此轮未正常完成，无法确定回复后的边界")
                field = "beforeMessageId" if checkpoint["position"] == "before" else "afterMessageId"
                return {"threadId": source["threadId"], "sourceTaskId": source["taskId"], field: checkpoint["turnId"],
                        **({"messageIds": messages} if receipts else {})}
            before, after = ("beforeMessageId", "lastMessageId") if tool == "claude" else ("beforeTurnId", "lastTurnId")
            return {"threadId": source["threadId"], before if checkpoint["position"] == "before" else after: checkpoint["turnId"]}
        if tool == "opencode" and (not opencode_scope or
                source.get("sessionId") != f"opencode:store-{opencode_scope}:{source['threadId']}"):
            raise ValueError("分支所属的 OpenCode 数据库未匹配，请核对来源卡片")
        return source["threadId"]

    def edit(self, task_id, revision, data):
        with self.lock, self.db:
            row = self.db.execute("SELECT payload FROM board_tasks WHERE id=?", (task_id,)).fetchone()
            if not row:
                raise ValueError("任务不存在")
            task = json.loads(row["payload"])
            if task["revision"] != revision:
                raise ValueError("任务已变化，请刷新后重新编辑")
            if task.get("sessionId") or task["disposition"] != "active":
                raise ValueError("仅可编辑当前待办；原生会话请通过对话补充需求")
            if (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS or file_restore_blocked(task.get("currentRun")):
                raise ValueError("执行尚未结束或结果待核验，不能修改需求")
            task.update({k: v.strip() for k, v in data.items()})
            task.update(revision=revision + 1, updatedAt=now())
            self._save(task)
            return task

    def runs(self, task_id=None):
        with self.lock:
            rows = self.db.execute("SELECT payload FROM board_runs" +
                                   (" WHERE task_id=?" if task_id else "") + " ORDER BY rowid DESC",
                                   (task_id,) if task_id else ())
            return [json.loads(row["payload"]) for row in rows]

    def run(self, run_id):
        with self.lock:
            row = self.db.execute("SELECT payload FROM board_runs WHERE id=?", (run_id,)).fetchone()
            return json.loads(row["payload"]) if row else None

    def run_page(self, task_id, *, before=None, limit=20, summary=True):
        """Display pages only. Recovery and execution still use the complete run store."""
        if not 1 <= limit <= 100:
            raise ValueError("每页轮次数须在1至100之间")
        with self.lock:
            params = [task_id]
            where = "task_id=?"
            if before:
                anchor = self.db.execute("SELECT rowid FROM board_runs WHERE task_id=? AND id=?", (task_id, before)).fetchone()
                if not anchor:
                    raise ValueError("该历史位置不属于本卡，请重新打开对话")
                where += " AND rowid<?"
                params.append(anchor["rowid"])
            rows = self.db.execute("SELECT id,payload FROM board_runs WHERE " + where + " ORDER BY rowid DESC LIMIT ?", (*params, limit + 1)).fetchall()
            result = {"runs": [json.loads(row["payload"]) for row in rows[:limit]],
                      "nextCursor": rows[limit - 1]["id"] if len(rows) > limit else None}
            if summary:
                result["totalRuns"] = self.db.execute("SELECT count(*) FROM board_runs WHERE task_id=?", (task_id,)).fetchone()[0]
                result["continuations"] = [dict(row) for row in self.db.execute("""SELECT DISTINCT
                    json_extract(payload,'$.request.adapter') AS adapter,
                    json_extract(payload,'$.request.targetId') AS targetId
                    FROM board_runs WHERE task_id=? AND COALESCE(json_extract(payload,'$.nativeThreadId'),'')!=''""", (task_id,))]
            return result

    def history_page(self, *, before=None, include_organized=False, limit=8):
        """A bounded cross-task page; never imports or opens native CLI records."""
        if not 1 <= limit <= 100:
            raise ValueError("每页轮次数须在1至100之间")
        where = "(json_extract(t.payload,'$.source')='manual' OR json_type(t.payload,'$.nativeSource')='object')"
        if not include_organized:
            where += " AND json_extract(t.payload,'$.disposition')='active'"
        join = " FROM board_runs r JOIN board_tasks t ON t.id=r.task_id WHERE "
        with self.lock:
            total = self.db.execute("SELECT count(*)" + join + where).fetchone()[0]
            params = []
            if before:
                anchor = self.db.execute("SELECT r.rowid" + join + where + " AND r.id=?", (before,)).fetchone()
                if not anchor:
                    raise ValueError("搜索位置已变化，请重新搜索")
                where += " AND r.rowid<?"
                params.append(anchor[0])
            rows = self.db.execute("""SELECT r.id,r.payload,
                json_extract(t.payload,'$.id') AS task_id,
                json_extract(t.payload,'$.title') AS title,
                json_extract(t.payload,'$.project') AS project,
                json_extract(t.payload,'$.tool') AS tool,
                json_extract(t.payload,'$.disposition') AS disposition""" + join + where +
                " ORDER BY r.rowid DESC LIMIT ?", (*params, limit + 1)).fetchall()
            return {"runs": [{**json.loads(row["payload"]), "task": {
                "id": row["task_id"], "title": row["title"], "project": row["project"],
                "tool": row["tool"], "disposition": row["disposition"]}} for row in rows[:limit]],
                "totalRuns": total, "nextCursor": rows[limit - 1]["id"] if len(rows) > limit else None}

    def codex_profile_mismatch(self, task_id, target_id, codex_profile):
        with self.lock:
            return self.db.execute("""SELECT 1 FROM board_runs WHERE task_id=?
                AND json_extract(payload,'$.request.adapter')='codex-native'
                AND json_extract(payload,'$.request.targetId')=?
                AND COALESCE(json_extract(payload,'$.codexProfile'),'default') != ? LIMIT 1""",
                (task_id, target_id, codex_profile)).fetchone() is not None

    def owned_native_threads(self, codex_profile="default"):
        with self.lock:
            # Adopted threads already have a unique session card. Keep their
            # catalog rows for original-history reads and occupancy checks.
            adopted = set()
            for task in self._all():
                source = task.get("nativeSource")
                if not source:
                    continue
                tool, thread = source["tool"], source["threadId"]
                expected = f"codex:{thread}" if codex_profile == "default" else f"codex:{codex_profile}:{thread}"
                if tool != "codex" or source["sessionId"] == expected:
                    adopted.add((tool, thread))
            owned = set()
            for adapter, thread, profile in self.db.execute("""SELECT DISTINCT
                json_extract(payload,'$.request.adapter'), json_extract(payload,'$.nativeThreadId'),
                json_extract(payload,'$.codexProfile')
                FROM board_runs WHERE COALESCE(json_extract(payload,'$.nativeThreadId'),'')!=''"""):
                tool = adapter.removesuffix("-native")
                # Runs predating profile support keep their original default-profile behavior.
                if tool != "codex" or (profile or "default") == codex_profile:
                    owned.add((tool, thread))
            return owned - adopted

    def reserve_run(self, task_id, request, *, codex_profile=None):
        """Reserve before calling a Gateway: a lost response must never run twice."""
        with self.lock, self.db:
            existing = self.run(request["requestId"])
            if existing:
                if existing["taskId"] != task_id or existing["request"] != request:
                    raise ValueError("此启动请求已使用，请回读原执行记录")
                return existing, False
            task = self.get(task_id)
            if not task:
                raise ValueError("任务不存在")
            if task["revision"] != request["revision"]:
                raise ValueError("需求已变化，请刷新后重新确认")
            if not managed(task) or task["disposition"] != "active":
                raise ValueError("只能启动活动的手工待办；原会话请继续使用原对话")
            source = task.get("nativeSource") or task.get("branchSource")
            if source and (request["targetId"] != source["targetId"] or request["adapter"] != source.get("tool", "codex") + "-native"):
                raise ValueError("原生分支必须使用原工程和对应的原生 Agent")
            if (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS or file_restore_blocked(task.get("currentRun")):
                raise ValueError("该任务仍在执行或结果待核验，不能重复启动")
            stamp = now()
            run = dict(id=request["requestId"], taskId=task_id, request=request,
                       title=task["title"], description=task["description"],
                       status="submitting", gatewayTaskId=None, answer="", error="",
                       startedAt=stamp, completedAt=None)
            if request["adapter"] == "codex-native" and codex_profile is not None:
                run["codexProfile"] = codex_profile
            if request.get("operation") in {"compact", "review"}:
                run["taskBaseline"] = {key: task[key] for key in ("lane", "manualLane", "tool", "model")}
            self.db.execute("INSERT INTO board_runs VALUES (?,?,?)",
                            (run["id"], task_id, json.dumps(run, ensure_ascii=False)))
            self._project_run(task, run)
            return run, True

    def reserve_file_restore(self, task_id, run_id, request):
        with self.lock, self.db:
            task, run = self.get(task_id), self.run(run_id)
            if not task or not run or run["taskId"] != task_id:
                raise ValueError("未找到本卡执行记录")
            previous = run.get("fileRestore")
            if previous and previous["requestId"] == request["requestId"]:
                if previous["previewToken"] != request["previewToken"]:
                    raise ValueError("此确认请求已使用，请回读原回执")
                return previous, False
            if previous and previous["status"] != "rejected":
                raise ValueError("此轮已有文件回退记录，请先核验；不会重复恢复")
            if (task["revision"] != request["revision"] or task["disposition"] != "active"
                    or (task.get("currentRun") or {}).get("id") != run_id or run["status"] not in {"completed", "failed", "cancelled"}):
                raise ValueError("任务状态已变化，请重新预览并确认，未恢复文件")
            receipt = {"requestId": request["requestId"], "previewToken": request["previewToken"],
                       "status": "submitting", "requestedAt": now()}
            self.update_run(run_id, fileRestore=receipt)
            return receipt, True

    def reserve_native_revert(self, task_id, run_id, request):
        with self.lock, self.db:
            task, run = self.get(task_id), self.run(run_id)
            if not task or not run or run["taskId"] != task_id:
                raise ValueError("未找到本卡执行记录")
            previous = run.get("nativeReverts", {}).get(request["requestId"])
            if previous:
                if any(previous[k] != request[k] for k in ("previewToken", "action")):
                    raise ValueError("确认请求已使用，请读取原回执")
                return previous, False
            if (task["revision"] != request["revision"] or task["disposition"] != "active"
                    or (task.get("currentRun") or {}).get("id") != run_id
                    or run["status"] not in {"completed", "failed", "cancelled"} or file_restore_blocked(run)):
                raise ValueError("任务已变化，请重新预览并确认，尚未执行")
            receipt = {k: request[k] for k in ("requestId", "previewToken", "action")}
            receipt.update(status="submitting", requestedAt=now())
            self.update_run(run_id, nativeRevert=receipt,
                nativeReverts={**run.get("nativeReverts", {}), request["requestId"]: receipt})
            return receipt, True

    def _project_run(self, task, run):
        task = {k: v for k, v in task.items() if k not in ("session", "running")}
        task["currentRun"] = {k: v for k, v in run.items() if k not in ("answer", "title", "description", "inputs", "childInputs", "taskBaseline", "nativeReverts")}
        status = run["status"]
        # Remember the first acknowledged business execution even if a later maintenance run replaces currentRun.
        if (task.get("priorityReviewedWork") == "before-first-run" and run.get("gatewayTaskId")
                and not run["request"].get("operation") and status in {"running", "completed"}):
            task.setdefault("firstStartedRunId", run["id"])
        lane = ("review" if run.get("pendingApprovals") or run.get("unconfirmedDecisions") else "running") if status in ACTIVE_RUNS else "review" if status in ("completed", "unconfirmed") else "incomplete"
        task.update(lane=lane, manualLane=False, updatedAt=now(), revision=task["revision"] + 1,
                    tool=run["request"]["adapter"].removesuffix("-cli").removesuffix("-native"), model=run["request"].get("model", ""))
        if run.get("taskBaseline") and status in {"completed", "failed", "cancelled"}:
            task.update(run["taskBaseline"])  # Context maintenance is not a business-task decision.
        self._save(task)

    def update_run(self, run_id, **changes):
        with self.lock, self.db:
            run = self.run(run_id)
            if not run or all(run.get(k) == v for k, v in changes.items()):
                return run
            if run["status"] in {"completed", "failed", "cancelled"} and changes.get("status", run["status"]) != run["status"]:
                return run  # A late poll must not undo a terminal cancellation/result.
            run.update(changes)
            self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
            task = self.get(run["taskId"])
            if task and (task.get("currentRun") or {}).get("id") == run_id:
                self._project_run(task, run)
            return run

    def reserve_child_input(self, run_id, task_id, gateway_id, parent_id, receipt):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                run = self.run(run_id)
                if (not self.get(task_id) or not run or run["taskId"] != task_id or run["status"] != "running"
                        or run["request"]["adapter"] != "codex-native" or run.get("gatewayTaskId") != gateway_id
                        or run.get("nativeThreadId") != parent_id):
                    raise ValueError("执行状态或身份已变化，请重新核验")
                previous = run.get("childInputs", {}).get(receipt["requestId"])
                if previous:
                    if any(previous.get(key) != receipt.get(key) for key in ("requestId", "expectedTurnId", "text", "itemId", "childId")):
                        raise ValueError("此补充请求已使用，请核验原回执")
                    self.db.commit()
                    return previous, False
                if any(item["status"] == "unconfirmed" for item in run.get("childInputs", {}).values()):
                    raise ValueError("上一条子会话补充仍待核验，不能重复投递")
                run["childInputs"] = {**run.get("childInputs", {}), receipt["requestId"]: receipt}
                self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
                self.db.commit()
                return receipt, True
            except BaseException:
                self.db.rollback()
                raise

    def review_missing_child_input(self, task_id, run_id, gateway_id, parent_id, receipt):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                run = self.run(run_id)
                if (not self.get(task_id) or not run or run["taskId"] != task_id or run["status"] not in {"completed", "failed", "cancelled"}
                        or run["request"]["adapter"] != "codex-native" or run.get("gatewayTaskId") != gateway_id
                        or run.get("nativeThreadId") != parent_id):
                    raise ValueError("父任务状态或身份已变化，请重新核验")
                previous = run.get("childInputs", {}).get(receipt["requestId"])
                if previous:
                    keys = ("requestId", "expectedTurnId", "text", "itemId", "childId", "reviewNote", "source")
                    if any(previous.get(key) != receipt.get(key) for key in keys):
                        raise ValueError("此请求已有不同回执，请重新核验")
                    self.db.commit()
                    return previous
                run["childInputs"] = {**run.get("childInputs", {}), receipt["requestId"]: receipt}
                self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
                self.db.commit()
                return receipt
            except BaseException:
                self.db.rollback()
                raise

    def review_child_input(self, task_id, run_id, item_id, child_id, request_id, note, gateway_id, parent_id):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                run = self.run(run_id)
                if (not self.get(task_id) or not run or run["taskId"] != task_id or run["status"] not in {"completed", "failed", "cancelled"}
                        or run["request"]["adapter"] != "codex-native" or run.get("gatewayTaskId") != gateway_id or run.get("nativeThreadId") != parent_id):
                    raise ValueError("请等待父任务结束后再人工核验")
                receipt = run.get("childInputs", {}).get(request_id)
                if not receipt or receipt.get("itemId") != item_id or receipt.get("childId") != child_id:
                    raise ValueError("未找到本子会话的回执")
                if receipt["status"] == "reviewed" and receipt.get("reviewNote") == note:
                    self.db.commit()
                    return receipt
                if receipt["status"] != "unconfirmed":
                    raise ValueError("回执状态已变化，请重新读取")
                receipt = {**receipt, "status": "reviewed", "reviewNote": note, "reviewedAt": now(),
                           "error": "用户已人工核验，系统未确认投递结果"}
                run["childInputs"][request_id] = receipt
                self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
                self.db.commit()
                return receipt
            except BaseException:
                self.db.rollback()
                raise

    def save_child_input(self, run_id, receipt):
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            try:
                run = self.run(run_id)
                previous = run.get("childInputs", {}).get(receipt["requestId"])
                if previous and previous["status"] in {"delivered", "rejected", "reviewed"}:
                    self.db.commit()
                    return previous
                run["childInputs"] = {**run.get("childInputs", {}), receipt["requestId"]: receipt}
                self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
                self.db.commit()
                return receipt
            except BaseException:
                self.db.rollback()
                raise

    def save_run_input(self, run_id, receipt):
        with self.lock, self.db:
            run = self.run(run_id)
            previous = run.get("inputs", {}).get(receipt["requestId"])
            if previous and previous["status"] in {"delivered", "rejected", "cancelled"}:
                return previous  # A late HTTP response cannot undo a native receipt.
            run["inputs"] = {**run.get("inputs", {}), receipt["requestId"]: receipt}
            self.db.execute("UPDATE board_runs SET payload=? WHERE id=?", (json.dumps(run, ensure_ascii=False), run_id))
            task = self.get(run["taskId"])
            if task and (task.get("currentRun") or {}).get("id") == run_id:
                # Receipt metadata cannot undo a result the user already confirmed.
                task = {k: v for k, v in task.items() if k not in ("session", "running")}
                task.update(revision=task["revision"] + 1, updatedAt=now())
                self._save(task)
            return receipt
