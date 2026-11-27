"""Persist observed child identity, not transcripts or a second task scheduler."""
import json
from contextlib import closing


class ClaudeSubtaskStore:
    def __init__(self, native_store):
        self.native = native_store
        with closing(self.native.connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS agent_claude_subtasks (
                user_id TEXT NOT NULL, agent_id TEXT NOT NULL, module_id TEXT NOT NULL,
                scope_id TEXT NOT NULL, thread_id TEXT NOT NULL, child_id TEXT NOT NULL,
                state_json TEXT NOT NULL,
                PRIMARY KEY(user_id, agent_id, module_id, scope_id, thread_id, child_id)
            )""")

    @staticmethod
    def _owned(db, key, owner, thread):
        return db.execute("""SELECT 1 FROM agent_native_conversations WHERE
            user_id=? AND agent_id=? AND module_id=? AND scope_id=?
            AND owner_task_id=? AND thread_id=? AND state='busy'""",
            (*key, owner, thread)).fetchone() is not None

    def read(self, key, owner, thread):
        with closing(self.native.connect()) as db, db:
            if not self._owned(db, key, owner, thread):
                raise ValueError("子任务原会话归属已变化")
            rows = db.execute("""SELECT child_id,state_json FROM agent_claude_subtasks WHERE
                user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND thread_id=?""",
                (*key, thread)).fetchall()
            return {row["child_id"]: json.loads(row["state_json"]) for row in rows}

    def record(self, key, owner, thread, child_id, task):
        # Only public lifecycle identity/state. Never persist outputs, messages,
        # prompts, paths, approvals or inherited permission decisions here.
        state = {field: task[field] for field in ("tool", "run", "type", "status", "name")}
        with closing(self.native.connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            if not self._owned(db, key, owner, thread):
                raise ValueError("子任务原会话归属已变化")
            db.execute("""INSERT INTO agent_claude_subtasks VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(user_id,agent_id,module_id,scope_id,thread_id,child_id)
                DO UPDATE SET state_json=excluded.state_json""",
                (*key, thread, child_id, json.dumps(state, ensure_ascii=False)))
