"""Owned Hermes ACP connection; never attaches to another process's terminal."""
from __future__ import annotations

import asyncio
import json
import os
import signal
from pathlib import Path


class HermesACPTransport:
    def __init__(self, command, workspace, *, environment=None):
        self.command = list(command)
        self.workspace = str(workspace)
        self.environment = environment
        self.process = self.reader = None
        self.pending = {}
        self.permissions = {}
        self.created_sessions = set()
        self.busy_sessions = set()
        self.events = asyncio.Queue()
        self.sequence = 0
        self.supports_images = False
        self.supports_compaction = False

    def definitively_closed(self):
        # A missing response or a live process is not proof the session stopped.
        return bool(self.process and self.process.returncode is not None and self.reader and self.reader.done())

    async def start(self):
        if self.reader and not self.reader.done():
            raise ValueError('Hermes 连接正在运行')
        self.created_sessions.clear()
        self.busy_sessions.clear()
        self.permissions.clear()
        self.supports_images = False
        self.supports_compaction = False
        self.events = asyncio.Queue()
        self.process = await asyncio.create_subprocess_exec(
            *self.command, cwd=self.workspace, env=self.environment,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
            limit=8 * 1024 * 1024,
        )
        self.reader = asyncio.create_task(self._read())
        try:
            result = await self.request('initialize', {
                'protocolVersion': 1, 'clientCapabilities': {},
                'clientInfo': {'name': 'newma-desk', 'version': '0.1'},
            }, timeout=90)
            if not isinstance(result, dict) or result.get('protocolVersion') != 1:
                raise ValueError('Hermes ACP 协议版本不兼容')
            capabilities = result.get('agentCapabilities') or {}
            prompt_capabilities = capabilities.get('promptCapabilities') or {} if isinstance(capabilities, dict) else {}
            self.supports_images = isinstance(prompt_capabilities, dict) and prompt_capabilities.get('image') is True
            meta = result.get('_meta')
            bridge = meta.get('newmaDesk') if isinstance(meta, dict) else None
            self.supports_compaction = isinstance(bridge, dict) and bridge.get('compaction') is True
            return result
        except BaseException:
            await self.close()
            raise

    async def send(self, message):
        if not self.process or self.process.returncode is not None:
            raise ConnectionError('Hermes 连接已关闭；不会自动重发')
        self.process.stdin.write((json.dumps(message, ensure_ascii=False) + '\n').encode())
        await self.process.stdin.drain()

    async def request(self, method, params, *, timeout=30):
        self.sequence += 1
        ident = self.sequence
        future = asyncio.get_running_loop().create_future()
        self.pending[ident] = future
        try:
            await self.send({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params})
            if timeout is None:
                return await future
            return await asyncio.wait_for(future, timeout)
        finally:
            self.pending.pop(ident, None)

    async def new_session(self):
        try:
            result = await self.request('session/new', {'cwd': self.workspace, 'mcpServers': []})
        except TimeoutError:
            raise TimeoutError('Hermes 创建会话超时；本轮消息尚未发送，不会自动重发') from None
        if not isinstance(result, dict) or not result.get('sessionId'):
            raise ValueError('Hermes 未确认新会话身份')
        self.created_sessions.add(result['sessionId'])
        return result

    async def load_session(self, session_id):
        # Hermes currently serializes both a missing session and some successful
        # loads as {}; loading can also mutate the stored cwd. Fail before either.
        raise ValueError('Hermes 旧会话身份尚无法确认；未加载或发送')

    async def load_owned_session(self, session_id):
        """Experimental: verify a session in this isolated profile before loading it.

        Caller must independently verify that this profile belongs to the card.
        A successful replay proves identity and non-empty history, not completeness.
        """
        if self.created_sessions or self.busy_sessions or not isinstance(session_id, str) or not session_id.strip():
            raise ValueError('Hermes 会话加载状态无效；未发送')
        try:
            root = Path(self.workspace).resolve()
            cursor, seen = None, set()
            found = False
            for _ in range(25):
                params = {'cwd': self.workspace}
                if cursor: params['cursor'] = cursor
                result = await self.request('session/list', params, timeout=90)
                if not isinstance(result, dict) or not isinstance(result.get('sessions'), list):
                    raise ValueError('Hermes 会话列表不可核验')
                for row in result['sessions']:
                    if not isinstance(row, dict) or row.get('sessionId') != session_id:
                        continue
                    cwd = row.get('cwd')
                    if not isinstance(cwd, str) or Path(cwd).resolve() != root:
                        raise ValueError('Hermes 会话工程不一致；未加载')
                    found = True
                    break
                if found: break
                cursor = result.get('nextCursor')
                if not cursor: break
                if not isinstance(cursor, str) or cursor in seen:
                    raise ValueError('Hermes 会话列表分页不可核验')
                seen.add(cursor)
            if not found:
                raise ValueError('Hermes 会话不存在或不属于此工程；未加载')
            while not self.events.empty(): self.events.get_nowait()
            loaded = await self.request('session/load', {'sessionId': session_id, 'cwd': self.workspace, 'mcpServers': []}, timeout=90)
            meta = loaded.get('_meta') if isinstance(loaded, dict) else None
            hermes = meta.get('hermes') if isinstance(meta, dict) else None
            provenance = hermes.get('sessionProvenance') if isinstance(hermes, dict) else None
            if not isinstance(provenance, dict) or provenance.get('acpSessionId') != session_id:
                raise ValueError('Hermes 会话身份未确认；不会发送')
            replayed = False
            while not self.events.empty():
                event = self.events.get_nowait()
                params = event.get('params') if isinstance(event, dict) and event.get('method') == 'session/update' else None
                update = params.get('update') if isinstance(params, dict) and params.get('sessionId') == session_id else None
                if isinstance(update, dict) and update.get('sessionUpdate') in {'user_message_chunk', 'agent_message_chunk'}:
                    content = update.get('content')
                    text = content.get('text') if isinstance(content, dict) and content.get('type') == 'text' else None
                    replayed |= isinstance(text, str) and bool(text)
            if not replayed:
                raise ValueError('Hermes 会话历史未回放；不会发送')
            self.created_sessions.add(session_id)
            return loaded
        except BaseException:
            await self.close()
            raise

    async def prompt(self, session_id, text, *, images=None):
        if images and not self.supports_images:
            raise ValueError('当前 Hermes ACP 未声明图片支持；尚未发送')
        return await self._session_operation(session_id, 'session/prompt', {
            'sessionId': session_id, 'prompt': [{'type': 'text', 'text': text}, *(images or [])],
        }, timeout=None)

    async def set_model(self, session_id, model_id):
        if not isinstance(model_id, str) or not model_id.strip():
            raise ValueError('Hermes 模型标识无效')
        return await self._session_operation(session_id, 'session/set_model', {
            'sessionId': session_id, 'modelId': model_id,
        }, timeout=90)

    async def compact(self, session_id):
        if not self.supports_compaction:
            raise ValueError('当前 Hermes 连接未启用原生上下文整理')
        return await self._session_operation(session_id, '_newma/compact', {'sessionId': session_id}, timeout=None)

    async def _session_operation(self, session_id, method, params, *, timeout):
        if session_id not in self.created_sessions:
            raise ValueError('Hermes 会话不由当前连接创建；未发送')
        if session_id in self.busy_sessions:
            raise ValueError('Hermes 会话有操作进行中或结果未确认')
        self.busy_sessions.add(session_id)
        try:
            result = await self.request(method, params, timeout=timeout)
        except (asyncio.CancelledError, TimeoutError, ConnectionError):
            # The agent may still be processing: don't overlap another operation.
            raise
        except Exception:
            self.busy_sessions.discard(session_id)
            raise
        self.busy_sessions.discard(session_id)
        return result

    async def cancel(self, session_id):
        if session_id not in self.created_sessions:
            raise ValueError('Hermes 会话不由当前连接创建；未取消')
        await self.send({'jsonrpc': '2.0', 'method': 'session/cancel',
                         'params': {'sessionId': session_id}})

    async def respond_permission(self, ident, result):
        if ident not in self.permissions:
            raise ValueError('审批请求不存在或已处理')
        outcome = result.get('outcome') if isinstance(result, dict) else None
        if not isinstance(outcome, dict) or not (
            outcome == {'outcome': 'cancelled'} or
            set(outcome) == {'outcome', 'optionId'} and outcome['outcome'] == 'selected'
            and isinstance(outcome['optionId'], str) and outcome['optionId'] in self.permissions[ident]
        ):
            raise ValueError('审批选项无效')
        del self.permissions[ident]
        await self.send({'jsonrpc': '2.0', 'id': ident, 'result': result})

    async def _read(self):
        try:
            while line := await self.process.stdout.readline():
                message = json.loads(line)
                if not isinstance(message, dict):
                    continue
                if 'method' in message:
                    if message['method'] == 'session/request_permission' and 'id' in message:
                        params = message.get('params')
                        if not isinstance(params, dict) or params.get('sessionId') not in self.created_sessions:
                            await self.send({'jsonrpc': '2.0', 'id': message['id'],
                                             'result': {'outcome': {'outcome': 'cancelled'}}})
                        else:
                            options = params.get('options', [])
                            self.permissions[message['id']] = {
                                option['optionId'] for option in options
                                if isinstance(option, dict) and isinstance(option.get('optionId'), str)
                            } if isinstance(options, list) else set()
                            self.events.put_nowait(message)
                    elif message['method'] == 'session/update' and 'id' not in message:
                        self.events.put_nowait(message)
                    elif 'id' in message:
                        await self.send({'jsonrpc': '2.0', 'id': message['id'],
                                         'error': {'code': -32601, 'message': 'Client method not supported'}})
                else:
                    future = self.pending.get(message.get('id'))
                    if future is not None and not future.done():
                        if 'error' in message:
                            future.set_exception(ValueError('Hermes 请求被拒绝：' + str(message['error'].get('message', '未知错误'))[:500]))
                        else:
                            future.set_result(message.get('result'))
        finally:
            self.permissions.clear()
            self.created_sessions.clear()
            self.busy_sessions.clear()
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError('Hermes 连接中断；不会自动重发'))
            self.events.put_nowait(None)

    async def close(self):
        process = self.process
        if process and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            try:
                await asyncio.wait_for(process.wait(), timeout=2)
            except TimeoutError:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await process.wait()
        if self.reader:
            await asyncio.gather(self.reader, return_exceptions=True)
