"""Task ownership of Gateway-created or explicitly adopted native conversations."""
import sqlite3


class NativeConversationStore:
    def __init__(self, path):
        self.path = path
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS agent_native_conversations (
                user_id TEXT NOT NULL, agent_id TEXT NOT NULL, module_id TEXT NOT NULL,
                scope_id TEXT NOT NULL, workspace TEXT NOT NULL,
                thread_id TEXT, provider TEXT, owner_task_id TEXT NOT NULL,
                state TEXT NOT NULL, turn_id TEXT,
                PRIMARY KEY(user_id, agent_id, module_id, scope_id),
                UNIQUE(agent_id, thread_id)
            )""")

    def connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    def claim(self, key, workspace, task_id, *, source_thread=None, source_provider=None, family=None, expected_owner=None):
        # Sources come only from the local server's confirmation/idle resolver,
        # never directly from an Agent request or browser-supplied native ID.
        if source_thread is not None and (not isinstance(source_thread, str) or not source_thread.strip() or len(source_thread) > 256):
            raise ValueError("原线程身份无效")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if family:
                prefix = family + "#profile-"
                if key[1] != family and not key[1].startswith(prefix):
                    raise ValueError("原生会话配置身份无效")
                other = db.execute("""SELECT 1 FROM agent_native_conversations
                    WHERE user_id=? AND module_id=? AND scope_id=? AND agent_id!=?
                    AND (agent_id=? OR substr(agent_id,1,?)=?) LIMIT 1""",
                    (key[0], key[2], key[3], key[1], family, len(prefix), prefix)).fetchone()
                if other:
                    raise ValueError("本卡原生线程属于其他 Codex 配置；请切回原配置或新建任务")
            row = db.execute("""SELECT * FROM agent_native_conversations
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=?""", key).fetchone()
            if expected_owner is not None and (not row or row["owner_task_id"] != expected_owner):
                raise ValueError("原生线程已有后续轮次，请重新核对最新执行记录")
            if row and (row["workspace"] != str(workspace) or row["state"] != "idle"):
                raise ValueError("原生线程仍在执行或上次结果待核验；不会重新提交")
            if source_thread and row and row["thread_id"] and row["thread_id"] != source_thread:
                raise ValueError("本卡已绑定其他原线程，不能覆盖")
            if source_provider and row and row["provider"] and row["provider"] != source_provider:
                raise ValueError("原线程模型服务已变化，请核验")
            try:
                db.execute("""INSERT INTO agent_native_conversations
                    (user_id,agent_id,module_id,scope_id,workspace,owner_task_id,state,thread_id,provider)
                    VALUES (?,?,?,?,?,?,'busy',?,?) ON CONFLICT(user_id,agent_id,module_id,scope_id)
                    DO UPDATE SET owner_task_id=excluded.owner_task_id,state='busy',
                        turn_id=CASE WHEN ? THEN agent_native_conversations.turn_id ELSE NULL END,
                        thread_id=COALESCE(agent_native_conversations.thread_id,excluded.thread_id),
                        provider=COALESCE(agent_native_conversations.provider,excluded.provider)""",
                    (*key, str(workspace), task_id, source_thread, source_provider,
                     expected_owner is not None and expected_owner == task_id))
            except sqlite3.IntegrityError:
                raise ValueError("该原线程已绑定另一张看板卡片，不能重复接管") from None
            if source_thread:
                current = db.execute("""SELECT * FROM agent_native_conversations
                    WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=?""", key).fetchone()
                return dict(current)
            return dict(row) if row else None

    def update(self, key, task_id, **changes):
        if not changes or not set(changes) <= {"thread_id", "provider", "state", "turn_id"}:
            raise ValueError("Invalid native conversation update")
        with self.connect() as db:
            db.execute("UPDATE agent_native_conversations SET " + ",".join(k + "=?" for k in changes)
                + " WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND owner_task_id=?",
                (*changes.values(), *key, task_id))

    def read_owned(self, key, task_id):
        with self.connect() as db:
            row = db.execute("""SELECT * FROM agent_native_conversations
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND owner_task_id=?""",
                (*key, task_id)).fetchone()
            return dict(row) if row else None

    def read_scope(self, key):
        """Read a card's native binding without claiming or changing it."""
        with self.connect() as db:
            row = db.execute("""SELECT * FROM agent_native_conversations
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=?""", key).fetchone()
            return dict(row) if row else None
