"""Received native results, never inferred from partial transcript text."""
from contextlib import asynccontextmanager
import asyncio
import json


_TABLES = {'claude-native': 'agent_claude_completions', 'opencode-native': 'agent_opencode_completions'}


def read_completion(db, binding):
    table = _TABLES[binding['agent_id']]
    row = db.execute(f'SELECT binding_json,outcome_json FROM {table} WHERE task_id=?',
                     (binding['owner_task_id'],)).fetchone()
    if row and json.loads(row['binding_json']) == binding:
        return json.loads(row['outcome_json'])
    return None


class NativeCompletionStore:
    def __init__(self, native, agent='claude'):
        self.native, self.agent_id = native, agent + '-native'
        self.table = _TABLES[self.agent_id]
        with native.connect() as db:
            db.execute(f'''CREATE TABLE IF NOT EXISTS {self.table} (
                task_id TEXT PRIMARY KEY, binding_json TEXT NOT NULL, outcome_json TEXT NOT NULL
            )''')

    def finish(self, key, task_id, event):
        # Called only after the owned CLI connection closes successfully.
        with self.native.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('''SELECT * FROM agent_native_conversations
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND owner_task_id=?''',
                (*key, task_id)).fetchone()
            if (not row or row['agent_id'] != self.agent_id or row['state'] != 'busy'
                    or not row['thread_id'] or not row['turn_id']):
                raise ValueError('原生结束回执归属已变化，未释放会话')
            binding = {**dict(row), 'state': 'idle'}
            outcome = {'status': event.type, 'answer': event.data.get('answer', ''), 'error': event.data.get('error', '')}
            db.execute(f'INSERT INTO {self.table} VALUES (?,?,?)',
                (task_id, json.dumps(binding), json.dumps(outcome, ensure_ascii=False)))
            db.execute('''UPDATE agent_native_conversations SET state='idle'
                WHERE user_id=? AND agent_id=? AND module_id=? AND scope_id=? AND owner_task_id=?''', (*key, task_id))

    def read(self, binding):
        with self.native.connect() as db:
            return read_completion(db, binding)


@asynccontextmanager
async def verify_received_completion(adapter, task_id, request):
    scope = request.input.get('conversationId')
    operation = request.input.get('operation')
    if (not isinstance(scope, str) or not scope or not request.module_id
            or operation and not (adapter.id == 'opencode-native' and operation == 'compact')):
        raise ValueError('当前执行不支持恢复已保存的结束回执')
    key = (request.user_id, adapter.id, request.module_id, scope)
    workspace = await adapter._workspace_for(request.module_id)
    row = await asyncio.to_thread(adapter.native_store.read_owned, key, task_id)
    if (not row or row['state'] != 'idle' or row['workspace'] != str(workspace) or task_id in adapter.turns):
        raise ValueError('尚无已结束且释放连接的原生结束回执；执行仍待核验')
    outcome = await asyncio.to_thread(adapter.completions.read, row)
    if not outcome:
        raise ValueError('未找到匹配的原生结束回执；不会根据部分回复恢复续聊')
    # Gateway rechecks binding and saved result in its commit transaction.
    yield row, outcome
