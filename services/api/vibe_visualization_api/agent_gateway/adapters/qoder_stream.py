"""Project Qoder stream-json to visible text; require confirmed native identity."""
from __future__ import annotations

import asyncio
import json
import os
import signal

from .qoder_usage import QoderUsage
from .qoder_status import QoderStatus


class QoderStreamParser:
    def __init__(self, session_id):
        self.session_id = session_id
        self.identified = False
        self.invalid = False
        self.finished = False
        self.success = False
        self.result = ''
        self.parts = {}
        self.message_id = None
        self.block_types = {}
        self.usage = QoderUsage()
        self.status = QoderStatus()

    def observe(self, row):
        if not isinstance(row, dict) or row.get('parent_tool_use_id'):
            return []
        kind = row.get('type')
        identity = row.get('session_id') or row.get('sessionId')
        if kind == 'system' and row.get('subtype') == 'init':
            self.identified = identity == self.session_id
            self.invalid = self.invalid or not self.identified
        elif identity and identity != self.session_id:
            self.invalid = True
        if not self.identified or self.invalid or self.finished:
            return []
        return [*self.status.observe(row), *self.usage.observe(row), *self._content(row)]

    def _content(self, row):
        kind = row.get('type')
        identity = row.get('session_id') or row.get('sessionId')
        if kind == 'result':
            self.finished = True
            self.success = (identity == self.session_id and row.get('subtype') == 'success'
                            and row.get('is_error') is False)
            self.result = row.get('result', '') if isinstance(row.get('result'), str) else ''
            return []
        if kind == 'stream_event':
            event = row.get('event')
            if not isinstance(event, dict):
                return []
            if event.get('type') == 'message_start':
                message = event.get('message')
                self.message_id = message.get('id') if isinstance(message, dict) else None
                self.block_types = {}
            elif event.get('type') == 'content_block_start':
                block = event.get('content_block')
                if isinstance(event.get('index'), int) and isinstance(block, dict):
                    self.block_types[event['index']] = block.get('type')
            elif event.get('type') == 'content_block_delta':
                index, delta = event.get('index'), event.get('delta')
                if (isinstance(self.message_id, str) and self.block_types.get(index) == 'text'
                        and isinstance(delta, dict) and delta.get('type') == 'text_delta'
                        and isinstance(delta.get('text'), str) and delta['text']):
                    key = f'{self.message_id}:{index}'
                    self.parts[key] = self.parts.get(key, '') + delta['text']
                    return [{'kind': 'text-delta', 'itemId': key, 'delta': delta['text']}]
            return []
        if kind != 'assistant':
            return []
        message = row.get('message')
        if not isinstance(message, dict) or not isinstance(message.get('id'), str):
            return []
        content = message.get('content')
        if not isinstance(content, list):
            return []
        events = []
        for index, block in enumerate(content):
            if not isinstance(block, dict) or block.get('type') != 'text' or not isinstance(block.get('text'), str):
                continue
            key = f"{message['id']}:{index}"
            text, previous = block['text'], self.parts.get(key, '')
            # Qoder may send a snapshot containing only the text block, even when
            # its stream index follows a separate thinking block.
            if message['id'] == self.message_id:
                matches = [f"{self.message_id}:{i}" for i, kind in self.block_types.items()
                           if kind == 'text' and text.startswith(self.parts.get(f"{self.message_id}:{i}", ''))
                           and self.parts.get(f"{self.message_id}:{i}")]
                exact = [candidate for candidate in matches if self.parts[candidate] == text]
                if exact or len(matches) == 1:
                    key = exact[-1] if exact else matches[0]
                    previous = self.parts[key]
            if text == previous:
                continue
            self.parts[key] = text
            if text.startswith(previous):
                events.append({'kind': 'text-delta', 'itemId': key, 'delta': text[len(previous):]})
            else:
                events.append({'kind': 'text', 'itemId': key, 'text': text})
        return events

    def finish(self, exit_code):
        if exit_code != 0 or self.invalid or not self.identified or not self.finished or not self.success or not self.result:
            raise ValueError('Qoder 未确认会话和完整结果；请核验原会话，勿自动重发')
        return self.result


class QoderProcess:
    """One owned Qoder turn. Callers supply an isolated configuration directory."""
    parser_factory = QoderStreamParser
    def __init__(self, binary, workspace, config_dir, session_id, *, resume=False, model=None, environment=None):
        self.binary, self.workspace, self.config_dir, self.session_id = str(binary), str(workspace), str(config_dir), session_id
        self.resume, self.model, self.environment = resume, model, environment
        self.process = None
        self.events = asyncio.Queue()
        self.submitted = False

    def command(self):
        command = [self.binary, '--config-dir', self.config_dir, '--cwd', self.workspace, '--print',
                   '--output-format', 'stream-json', '--include-partial-messages',
                   '--resume' if self.resume else '--session-id', self.session_id,
                   '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
                   '--setting-sources', '', '--settings', '{"disableAllHooks":true}']
        if self.model:
            command.extend(['--model', self.model])
        return command

    async def run(self, prompt):
        parser = self.parser_factory(self.session_id)
        self.process = await asyncio.create_subprocess_exec(*self.command(), cwd=self.workspace, env=self.environment,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True, limit=8 * 1024 * 1024)
        try:
            self.submitted = True  # A write failure cannot prove the CLI did not receive it.
            self.process.stdin.write(prompt.encode())
            await self.process.stdin.drain()
            self.process.stdin.close()
            while line := await self.process.stdout.readline():
                try:
                    row = json.loads(line)
                except (UnicodeError, ValueError):
                    raise ValueError('Qoder 输出无法验证；请检查原会话，勿自动重发') from None
                if isinstance(row, dict) and row.get('type') == 'system' and row.get('subtype') == 'hook_started':
                    raise ValueError('Qoder 启动了未预期的 hook；请核验原会话')
                events = parser.observe(row)
                if (isinstance(row, dict) and row.get('type') == 'system' and row.get('subtype') == 'init'
                        and parser.identified and not parser.invalid):
                    self.events.put_nowait({'kind': 'thread', 'threadId': self.session_id})
                for event in events:
                    self.events.put_nowait(event)
            result = await self.process.wait()
            return parser.finish(result)
        finally:
            await self.close()

    async def close(self):
        process = self.process
        if process and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), 2)
            except TimeoutError:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await process.wait()
