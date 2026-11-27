"""Public native tool steps; keep outputs off history pages and read them on demand."""
from __future__ import annotations

import hashlib
import json
import secrets
from collections import OrderedDict

from .catalog import query, text_content

OUTPUT_CHARS = 16000
SCAN_BYTES = 2 * 1024 * 1024
RECORD_BYTES = 8 * 1024 * 1024
CODEX_ITEMS = "'userMessage','agentMessage','commandExecution','fileChange'"
NAMES = {
    'Bash': 'bash', 'Read': 'read', 'Edit': 'edit', 'Write': 'write', 'Glob': 'glob', 'Grep': 'grep',
    'WebFetch': 'webfetch', 'WebSearch': 'websearch', 'Task': 'task', 'TodoWrite': 'todowrite',
    'AskUserQuestion': 'question', 'Skill': 'skill', 'exec_command': 'bash', 'shell_command': 'bash',
    'apply_patch': 'apply_patch', 'exec': 'bash', 'terminal': 'bash', 'read_file': 'read',
    'write_file': 'write', 'web_search': 'websearch', 'web_fetch': 'webfetch', 'web_extract': 'webfetch',
}
KNOWN = {'bash', 'read', 'edit', 'write', 'glob', 'grep', 'webfetch', 'websearch', 'codesearch',
         'task', 'todowrite', 'question', 'skill', 'apply_patch', 'list'}


def digest(value):
    return hashlib.blake2s(json.dumps(value, sort_keys=True, ensure_ascii=False).encode(), digest_size=16).hexdigest()


def call_fingerprint(value):
    return digest([value['name'], value['label'], value.get('identityInput', value['input']), value.get('callId')])


def call(name, arguments, call_id='', status='unknown'):
    if not isinstance(name, str) or not name:
        return None
    short = name.removeprefix('functions.')
    return {'name': NAMES.get(short, short if short in KNOWN else 'other'), 'label': name[:100],
            'input': arguments, 'callId': call_id, 'status': status}


def public_message(row, tool, sid):
    if row.get('isMeta') or row.get('isSidechain') or row.get('parent_tool_use_id') or row.get('sessionId', sid) != sid:
        return None
    message = row.get('message')
    if not isinstance(message, dict):
        return None
    if tool in {'claude', 'qoder'}:
        if row.get('type', message.get('role')) != message.get('role'):
            return None
    elif tool != 'openclaw' or row.get('type') != 'message':
        return None
    return message


def file_calls(row, tool, sid):
    if not isinstance(row, dict):
        return []
    if tool == 'codex':
        payload = row.get('payload')
        if row.get('type') != 'response_item' or not isinstance(payload, dict):
            return []
        if payload.get('type') not in {'function_call', 'custom_tool_call'} or not isinstance(payload.get('call_id'), str) or not payload['call_id']:
            return []
        arguments = payload.get('arguments', payload.get('input', ''))
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except ValueError:
                pass
        value = call(payload.get('name'), arguments, payload['call_id'])
        return [(0, value)] if value else []
    message = public_message(row, tool, sid)
    blocks = message.get('content') if message and message.get('role') == 'assistant' else None
    if not isinstance(blocks, list):
        return []
    block_type, arguments = ('toolCall', 'arguments') if tool == 'openclaw' else ('tool_use', 'input')
    return [(index, value) for index, block in enumerate(blocks) if isinstance(block, dict)
            and block.get('type') == block_type and isinstance(block.get('id'), str) and block['id']
            and (value := call(block.get('name'), block.get(arguments), block['id']))]


def file_results(row, tool, sid):
    if tool == 'codex':
        payload = row.get('payload')
        if (row.get('type') == 'response_item' and isinstance(payload, dict)
                and payload.get('type') in {'function_call_output', 'custom_tool_call_output'}
                and isinstance(payload.get('call_id'), str)):
            return {payload['call_id']: (text_content(payload.get('output')), bool(payload.get('is_error')))}
        return {}
    message = public_message(row, tool, sid)
    if tool == 'openclaw':
        if message and message.get('role') == 'toolResult' and isinstance(message.get('toolCallId'), str):
            return {message['toolCallId']: (text_content(message.get('content')), bool(message.get('isError')))}
        return {}
    blocks = message.get('content') if message and message.get('role') == 'user' else None
    if not isinstance(blocks, list):
        return {}
    return {block['tool_use_id']: (text_content(block.get('content')), bool(block.get('is_error')))
            for block in blocks if isinstance(block, dict) and block.get('type') == 'tool_result'
            and isinstance(block.get('tool_use_id'), str)}


def hermes_has_tools(path):
    return {'tool_calls', 'tool_call_id'} <= {row['name'] for row in query(path, 'PRAGMA table_info(messages)')}


def hermes_calls(raw):
    try:
        values = json.loads(raw) if isinstance(raw, str) else raw
    except (ValueError, TypeError):
        return []
    if not isinstance(values, list):
        return []
    result = []
    for index, item in enumerate(values):
        if (not isinstance(item, dict) or item.get('type') != 'function'
                or not isinstance(item.get('id'), str) or not item['id'] or not isinstance(item.get('function'), dict)):
            continue
        function = item['function']
        arguments = function.get('arguments')
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except ValueError:
                pass
        value = call(function.get('name'), arguments, item['id'])
        if value:
            result.append((index, value))
    return result


def hermes_outcomes(path, sid, start, end=None):
    """Pair public active rows without loading result bodies or private model fields."""
    where = "session_id=? AND active=1 AND role IN ('assistant','tool') AND (id,rowid)>=(?,?)"
    params = [sid, *start]
    if end is not None:
        where += ' AND (id,rowid)<(?,?)'
        params.extend(end)
    fields = """rowid AS identity,role,tool_call_id,CASE WHEN role='assistant' THEN
        (SELECT json_group_array(CASE WHEN j.type='object' THEN json_extract(j.value,'$.id') END)
         FROM json_each(CASE WHEN json_valid(tool_calls) THEN tool_calls ELSE '[]' END) j)
        END AS call_ids"""
    rows = query(path, f'SELECT {fields} FROM messages WHERE {where} ORDER BY id,rowid LIMIT 4096', params)
    pending, outcomes = {}, {}
    for row in rows:
        if row['role'] == 'assistant':
            for call_id in json.loads(row['call_ids'] or '[]'):
                if isinstance(call_id, str):
                    pending[call_id] = row['identity']
        elif row['tool_call_id'] in pending:
            call_id = row['tool_call_id']
            outcomes[(pending.pop(call_id), call_id)] = row['identity']
    return outcomes


def database_call(source, item):
    if not isinstance(item, dict) or item.get('synthetic') or item.get('ignored'):
        return None
    if source == 'opencode':
        state = item.get('state')
        if item.get('type') != 'tool' or not isinstance(state, dict):
            return None
        value = call(item.get('tool'), state.get('input'), status=state.get('status', 'unknown'))
        return {**value, 'output': state.get('output'), 'error': state.get('error')} if value else None
    status = {'inProgress': 'running', 'completed': 'completed', 'failed': 'error', 'declined': 'error'}.get(item.get('status'), 'unknown')
    if item.get('type') == 'commandExecution':
        return {**call('bash', {'command': item.get('command'), 'cwd': item.get('cwd')}, status=status),
                'output': item.get('aggregatedOutput')}
    if item.get('type') == 'fileChange':
        return {**call('apply_patch', {'changes': item.get('changes')}, status=status), 'identityInput': item.get('id')}
    return None


def path_for(record, kind):
    return record.get('path') if kind == 'jsonl' else record.get('history') if kind == 'codex' else record.get('db')


class HistoryTools:
    def __init__(self):
        self.references, self.identities, self.output_pages = OrderedDict(), {}, OrderedDict()

    def summary(self, record, kind, message_id, index, value, locator, *, boundary='', end=None, result=None):
        path = path_for(record, kind)
        stat = path.stat()
        # A tool ID survives ordinary history refreshes but not a replaced call.
        fingerprint = call_fingerprint(value)
        identity = (record['card']['id'], kind, stat.st_dev, stat.st_ino, message_id, index, fingerprint, boundary)
        token = self.identities.get(identity)
        if token is None:
            token = 'hist_' + secrets.token_urlsafe(18)
            self.identities[identity] = token
        self.references[token] = {'identity': identity, 'locator': locator, 'end': end}
        self.references.move_to_end(token)
        while len(self.references) > 4096:
            _, removed = self.references.popitem(last=False)
            self.identities.pop(removed['identity'], None)
        status = ('error' if result[1] else 'completed') if result is not None else value['status']
        return {'id': token, 'name': value['name'], 'label': value['label'],
                'status': status if isinstance(status, str) and status in {'pending', 'running', 'completed', 'error'} else 'unknown', 'historyDetail': True}

    def detail(self, record, message_id, token, *, boundary='', output_window='tail', output_cursor=None):
        if output_window not in {'head', 'tail'}:
            raise ValueError('工具输出窗口无效')
        reference = self.references.get(token)
        if not reference:
            raise ValueError('工具步骤已过期，请刷新历史后重新展开')
        key, kind, device, inode, saved_message, index, expected, scope = reference['identity']
        if (key, saved_message, scope) != (record['card']['id'], message_id, boundary):
            raise ValueError('工具步骤不属于当前对话或历史边界')
        path = path_for(record, kind)
        stat = path.stat()
        if (stat.st_dev, stat.st_ino) != (device, inode):
            raise ValueError('原历史已替换，请重新读取')
        self.references.move_to_end(token)
        if kind == 'jsonl':
            value = self._file_detail(record, reference, index)
        else:
            sid, locator = record['card']['nativeId'], reference['locator']
            if kind == 'codex':
                rows = query(path, 'SELECT item_json FROM thread_items WHERE thread_id=? AND rowid=?', (sid, locator))
                item = json.loads(rows[0]['item_json']) if rows else None
            elif kind == 'hermes':
                rows = query(path, "SELECT id,tool_calls FROM messages WHERE session_id=? AND rowid=? AND active=1 AND role='assistant'", (sid, locator))
                value = dict(hermes_calls(rows[0]['tool_calls'])).get(index) if rows else None
                if value:
                    outcomes = hermes_outcomes(path, sid, [rows[0]['id'], locator], reference['end'])
                    result_id = outcomes.get((locator, value['callId']))
                    results = query(path, "SELECT content FROM messages WHERE session_id=? AND rowid=? AND role='tool' AND active=1", (sid, result_id)) if result_id is not None else []
                    value = {**value, 'status': 'completed', 'output': text_content(results[0]['content'])} if results else {
                        **value, 'note': '此段历史未找到有效工具回执；不代表任务仍在运行。'}
            else:
                rows = query(path, "SELECT p.data FROM part p JOIN message m ON m.id=p.message_id WHERE p.session_id=? AND p.rowid=? AND json_extract(m.data,'$.role')='assistant'", (sid, locator))
                item = json.loads(rows[0]['data']) if rows else None
            if kind != 'hermes':
                value = database_call(kind, item)
        if not value or call_fingerprint(value) != expected:
            raise ValueError('原工具调用已变化，请重新读取历史')
        result = {'name': value['name'], 'status': value['status']}
        arguments = value['input']
        command = arguments.get('command', arguments.get('cmd')) if isinstance(arguments, dict) and value['name'] == 'bash' else None
        if isinstance(command, str):
            result.update(command=command[:8000], commandTruncated=len(command) > 8000)
        else:
            text = arguments if isinstance(arguments, str) else json.dumps(arguments, ensure_ascii=False, indent=2)
            result.update(input=text[:8000], inputTruncated=len(text) > 8000)
        if isinstance(value.get('error'), str):
            result.update(error=value['error'][:8000], errorTruncated=len(value['error']) > 8000)
        if value.get('note'):
            result['note'] = value['note']
        output = value.get('output')
        if isinstance(output, str):
            self._output(result, output, token, output_window, output_cursor)
        elif output_cursor:
            raise ValueError('原工具输出已变化，请重新展开')
        return result

    def _file_detail(self, record, reference, index):
        tool, sid = record['card']['tool'], record['card']['nativeId']
        end, offset = reference['end'], reference['locator']
        with record['path'].open('rb') as stream:
            stream.seek(0, 2)
            if stream.tell() < end:
                raise ValueError('原历史已缩短，请重新读取')
            stream.seek(offset)
            raw = stream.readline(min(RECORD_BYTES + 1, end - offset))
            if len(raw) > RECORD_BYTES:
                raise ValueError('原工具调用超过读取范围')
            calls = dict(file_calls(json.loads(raw), tool, sid))
            value = calls.get(index)
            if value is None:
                return None
            scan_end = min(end, stream.tell() + SCAN_BYTES)
            while stream.tell() < scan_end:
                raw = stream.readline(min(RECORD_BYTES + 1, end - stream.tell()))
                if not raw or len(raw) > RECORD_BYTES:
                    break
                try:
                    row = json.loads(raw)
                except (ValueError, UnicodeError):
                    continue
                if not isinstance(row, dict):
                    continue
                outcome = file_results(row, tool, sid).get(value['callId'])
                if outcome is not None:
                    output, failed = outcome
                    return {**value, 'status': 'error' if failed else 'completed', 'output': output,
                            **({'error': output} if failed else {})}
                if any(other['callId'] == value['callId'] for _, other in file_calls(row, tool, sid)):
                    break
        return {**value, 'note': '此段历史未找到工具回执；不代表任务仍在运行。'}

    def _output(self, result, output, token, window, cursor):
        saved = self.output_pages.get(cursor) if cursor else None
        fingerprint = digest(output)
        if cursor and (not saved or saved[:2] != (token, fingerprint)):
            raise ValueError('工具输出位置已变化，请返回最新输出')
        end = saved[2] if saved else len(output) if window == 'tail' else min(OUTPUT_CHARS, len(output))
        start = max(0, end - OUTPUT_CHARS)
        result['output'] = output[start:end]
        if len(output) > OUTPUT_CHARS:
            result.update(outputTruncated=True, outputWindow='page' if saved else window, previousCursor=None)
            if start:
                scope = (token, fingerprint, start)
                page = next((key for key, value in self.output_pages.items() if value == scope), None)
                if page is None:
                    page = secrets.token_urlsafe(18)
                self.output_pages[page] = scope
                self.output_pages.move_to_end(page)
                while len(self.output_pages) > 1024:
                    self.output_pages.popitem(last=False)
                result['previousCursor'] = page
