"""Clean-shutdown checkpoints for Desk-owned Hermes sessions."""


class HermesRecoveryStore:
    def __init__(self, native_store):
        self.native = native_store
        with self.native.connect() as db:
            db.execute('''CREATE TABLE IF NOT EXISTS agent_hermes_recovery (
                user_id TEXT NOT NULL, agent_id TEXT NOT NULL, module_id TEXT NOT NULL,
                scope_id TEXT NOT NULL, thread_id TEXT NOT NULL, profile_id TEXT NOT NULL,
                editing INTEGER NOT NULL, PRIMARY KEY(user_id, agent_id, module_id, scope_id))''')

    def save_if_idle(self, key, thread_id, profile_id, editing):
        with self.native.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('''SELECT state, thread_id FROM agent_native_conversations
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=?''', key).fetchone()
            if not row or row['state'] != 'idle' or row['thread_id'] != thread_id:
                return False
            db.execute('''INSERT INTO agent_hermes_recovery VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(user_id,agent_id,module_id,scope_id) DO UPDATE SET
                thread_id=excluded.thread_id, profile_id=excluded.profile_id, editing=excluded.editing''',
                (*key, thread_id, profile_id, int(editing)))
            return True

    def get_claimed(self, key, task_id, thread_id):
        with self.native.connect() as db:
            row = db.execute('''SELECT r.* FROM agent_hermes_recovery r JOIN agent_native_conversations n
                ON r.user_id=n.user_id AND r.agent_id=n.agent_id AND r.module_id=n.module_id AND r.scope_id=n.scope_id
                WHERE r.user_id=? AND r.agent_id=? AND r.module_id=? AND r.scope_id=?
                AND r.thread_id=? AND n.thread_id=r.thread_id AND n.owner_task_id=? AND n.state='busy' ''',
                (*key, thread_id, task_id)).fetchone()
            return dict(row) if row else None

    def consume_claimed(self, key, task_id, thread_id, profile_id):
        with self.native.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            cursor = db.execute('''DELETE FROM agent_hermes_recovery
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND thread_id=? AND profile_id=?
                AND EXISTS (SELECT 1 FROM agent_native_conversations n WHERE n.user_id=? AND n.agent_id=?
                    AND n.module_id=? AND n.scope_id=? AND n.thread_id=? AND n.owner_task_id=? AND n.state='busy')''',
                (*key, thread_id, profile_id, *key, thread_id, task_id))
            if cursor.rowcount != 1:
                raise ValueError('Hermes 恢复归属已变化；未发送')
