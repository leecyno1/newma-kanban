"""Experimental, explicit loopback-only OpenClaw read connection."""
from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

from .openclaw_stream import OpenClawChatProjection


class OpenClawTurnNotStarted(ValueError):
    """The upstream reports that a different in-flight run absorbed this request."""


class OpenClawTurnFailed(Exception):
    """The gateway reported an owned terminal error and the session identity was rechecked."""


class OpenClawTurnAborted(Exception):
    def __init__(self, text):
        super().__init__('OpenClaw 已停止本轮')
        self.text = text


class OpenClawGateway:
    def __init__(self, url, token, *, writable=False, model_admin=False):
        parsed = urlsplit(url)
        if (parsed.scheme != 'ws' or parsed.hostname not in {'127.0.0.1', '::1'}
                or not parsed.port or parsed.path not in {'', '/'} or parsed.query or parsed.fragment
                or parsed.username is not None or parsed.password is not None):
            raise ValueError('OpenClaw 只接受明确的本机回环地址')
        if not isinstance(token, str) or not token:
            raise ValueError('OpenClaw 本机认证信息缺失')
        self.url, self._token = url, token
        if model_admin and not writable:
            raise ValueError('OpenClaw 模型切换需要显式写入连接')
        self.writable, self.model_admin = writable, model_admin
        self.used_runs = set()
        self.socket = None
        self.lock = asyncio.Lock()
        self.active_turn = None

    async def __aenter__(self):
        from websockets.asyncio.client import connect
        self.socket = await connect(self.url, open_timeout=5, max_size=4 * 1024 * 1024, proxy=None)
        try:
            challenge = json.loads(await asyncio.wait_for(self.socket.recv(), 5))
            if (not isinstance(challenge, dict) or challenge.get('type') != 'event'
                    or challenge.get('event') != 'connect.challenge'
                    or not isinstance(challenge.get('payload'), dict)
                    or not challenge['payload'].get('nonce')):
                raise ValueError('OpenClaw 握手挑战无效')
            hello = await self._request('connect', {
                'minProtocol': 4, 'maxProtocol': 4,
                'client': {'id': 'gateway-client', 'version': 'newma-desk', 'platform': 'local', 'mode': 'backend'},
                'role': 'operator', 'scopes': ['operator.read'] + (['operator.write'] if self.writable else []) + (['operator.admin'] if self.model_admin else []),
                'caps': [], 'auth': {'token': self._token},
            })
            auth = hello.get('auth') if isinstance(hello, dict) else None
            if (hello.get('type') != 'hello-ok' or hello.get('protocol') != 4 or not isinstance(auth, dict)
                    or auth.get('role') != 'operator' or not isinstance(auth.get('scopes'), list)
                    or 'operator.read' not in auth['scopes'] or (self.writable and 'operator.write' not in auth['scopes'])
                    or (self.model_admin and 'operator.admin' not in auth['scopes'])):
                raise ValueError('OpenClaw 未授予所需连接权限')
            return self
        except BaseException:
            await self.socket.close()
            self.socket = None
            raise

    async def __aexit__(self, *_):
        if self.socket:
            await self.socket.close()
            self.socket = None

    async def _request(self, method, params):
        async with self.lock:
            return await self._request_locked(method, params)

    async def _request_locked(self, method, params):
        if not self.socket:
            raise ValueError('OpenClaw 尚未连接')
        request_id = str(uuid4())
        await self.socket.send(json.dumps({'type': 'req', 'id': request_id, 'method': method, 'params': params}))
        async with asyncio.timeout(5):
            while True:
                frame = json.loads(await self.socket.recv())
                if not isinstance(frame, dict) or frame.get('type') != 'res' or frame.get('id') != request_id:
                    continue
                if frame.get('ok') is not True or not isinstance(frame.get('payload'), dict):
                    raise ValueError('OpenClaw 请求未确认')
                return frame['payload']

    async def _history_locked(self, session_key):
        result = await self._request_locked('chat.history', {'sessionKey': session_key, 'limit': 100, 'maxChars': 20000})
        if result.get('sessionKey') != session_key or not isinstance(result.get('messages'), list):
            raise ValueError('OpenClaw 会话历史身份无法确认')
        return result

    async def history(self, session_key):
        if not isinstance(session_key, str) or not session_key.strip() or len(session_key) > 512:
            raise ValueError('OpenClaw 会话身份无效')
        async with self.lock:
            return await self._history_locked(session_key)

    async def check_workspace(self, agent_id, workspace):
        if not isinstance(agent_id, str) or not re.fullmatch(r'[a-z0-9_-]{1,64}', agent_id):
            raise ValueError('OpenClaw Agent 身份无效，尚未发送')
        result = await self._request('agents.files.list', {'agentId': agent_id})
        actual = result.get('workspace')
        if (result.get('agentId') != agent_id or not isinstance(actual, str) or not Path(actual).is_absolute()
                or Path(actual).resolve() != Path(workspace).resolve()):
            raise ValueError('OpenClaw 工作目录不一致，尚未发送')

    async def _models_locked(self):
        result = await self._request_locked('models.list', {})
        if not isinstance(result.get('models'), list):
            raise ValueError('OpenClaw 模型列表不可用')
        models = {}
        for item in result['models']:
            if not isinstance(item, dict): continue
            provider, model = item.get('provider'), item.get('id')
            if (not isinstance(provider, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}', provider)
                    or not isinstance(model, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}', model)):
                continue
            ref = provider + '/' + model
            if len(ref) <= 128:
                models[ref] = {'id': ref, 'label': str(item.get('name') or model)[:120]}
        return list(models.values())

    async def list_models(self):
        async with self.lock:
            return await self._models_locked()

    async def set_model(self, session_key, session_id, model, *, on_submit):
        if (not self.model_admin or not self.writable or not self.socket or not callable(on_submit)
                or not isinstance(session_key, str) or not re.fullmatch(r'agent:[a-z0-9_-]+:desk-[a-z0-9_-]{1,128}', session_key)
                or not isinstance(session_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', session_id)
                or not isinstance(model, str)):
            raise ValueError('OpenClaw 模型切换未启用或参数无效，尚未发送')
        async with self.lock:
            if model not in {item['id'] for item in await self._models_locked()}:
                raise ValueError('所选 OpenClaw 模型不在当前可用列表，尚未发送')
            if (await self._history_locked(session_key)).get('sessionId') != session_id:
                raise ValueError('OpenClaw 会话身份已变化，尚未发送')
            on_submit()
            try:
                result = await self._request_locked('sessions.patch', {'key': session_key, 'model': model})
                entry, resolved = result.get('entry'), result.get('resolved')
                provider, model_id = model.split('/', 1)
                if (result.get('ok') is not True or result.get('key') != session_key or not isinstance(entry, dict)
                        or entry.get('sessionId') != session_id or not isinstance(resolved, dict)
                        or resolved.get('modelProvider') != provider or resolved.get('model') != model_id):
                    raise ValueError('model result mismatch')
                if (await self._history_locked(session_key)).get('sessionId') != session_id:
                    raise ValueError('session identity changed')
                return model
            except asyncio.CancelledError:
                raise
            except Exception:
                raise ValueError('OpenClaw 模型切换结果待核验，尚未发送消息') from None

    async def create_session(self, session_key, agent_id, *, on_submit):
        if (not self.writable or not self.socket or not callable(on_submit)
                or not isinstance(agent_id, str) or not re.fullmatch(r'[a-z0-9_-]{1,64}', agent_id)
                or not isinstance(session_key, str)
                or not re.fullmatch(r'agent:' + re.escape(agent_id) + r':desk-[a-z0-9_-]{1,128}', session_key)):
            raise ValueError('OpenClaw 会话创建参数无效，尚未发送')
        async with self.lock:
            try:
                history = await self._history_locked(session_key)
            except Exception:
                if self.socket:
                    await self.socket.close(); self.socket = None
                raise ValueError('OpenClaw 会话核验失败，尚未发送') from None
            if history.get('sessionId') is not None or history['messages']:
                raise ValueError('OpenClaw 会话已存在，尚未发送')
            try:
                on_submit()
                result = await self._request_locked('sessions.create', {'key': session_key, 'agentId': agent_id})
                session_id = result.get('sessionId')
                if (result.get('ok') is not True or result.get('key') != session_key or result.get('runStarted') is not False
                        or not isinstance(session_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', session_id)):
                    raise ValueError('invalid creation result')
                history = await self._history_locked(session_key)
                if history.get('sessionId') != session_id or history['messages']:
                    raise ValueError('session identity changed')
                return session_id
            except asyncio.CancelledError:
                await self.socket.close(); self.socket = None
                raise
            except Exception:
                if self.socket:
                    await self.socket.close(); self.socket = None
                raise ValueError('OpenClaw 会话创建结果待核验，尚未发送消息') from None

    async def abort_turn(self, session_key, run_id):
        active = self.active_turn
        if not active or not active['started'] or (session_key, run_id) != (active['session_key'], active['run_id']):
            raise ValueError('当前轮次尚未确认启动或已结束，无法停止')
        if active['abort_future'] is None:
            active['abort_id'] = str(uuid4())
            active['abort_future'] = asyncio.get_running_loop().create_future()
            try:
                await self.socket.send(json.dumps({'type': 'req', 'id': active['abort_id'], 'method': 'chat.abort',
                    'params': {'sessionKey': session_key, 'runId': run_id}}))
            except Exception:
                if not active['abort_future'].done(): active['abort_future'].set_result(False)
                raise ValueError('停止请求结果待核验，不会自动重试') from None
        try:
            accepted = await asyncio.wait_for(asyncio.shield(active['abort_future']), 5)
        except TimeoutError:
            raise ValueError('停止请求结果待核验，不会自动重试') from None
        if not accepted:
            raise ValueError('OpenClaw 未确认停止指定轮次，请核验状态')

    async def run_turn(self, session_key, session_id, run_id, text, on_event, *, new_session=False, on_submit=None, on_started=None, attachments=None):
        if not self.writable or not self.socket:
            raise ValueError('OpenClaw 未启用写入连接')
        if (not isinstance(session_key, str) or not re.fullmatch(r'agent:[a-z0-9_-]+:desk-[a-z0-9_-]{1,128}', session_key)
                or not isinstance(session_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', session_id)
                or not isinstance(run_id, str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', run_id)
                or not isinstance(text, str) or not text.strip() or len(text) > 150000 or not callable(on_event)
                or not isinstance(new_session, bool) or (on_submit is not None and not callable(on_submit))
                or (on_started is not None and not callable(on_started))):
            raise ValueError('OpenClaw 任务参数无效')
        if attachments is not None and (not isinstance(attachments, list) or len(attachments) > 8 or any(
                not isinstance(item, dict) or set(item) != {'type', 'mimeType', 'fileName', 'content'}
                or item['type'] != 'image' or item['mimeType'] not in {'image/png', 'image/jpeg', 'image/gif', 'image/webp'}
                or not isinstance(item['fileName'], str) or len(item['fileName']) > 180
                or not isinstance(item['content'], str) or len(item['content']) > 8 * 1024 * 1024
                for item in attachments)):
            raise ValueError('OpenClaw 图片附件无效')
        params = {'sessionKey': session_key, 'sessionId': session_id, 'message': text,
                  'idempotencyKey': run_id, 'deliver': False}
        if attachments:
            params['attachments'] = attachments
        if len(json.dumps(params, ensure_ascii=False).encode('utf-8')) > 24 * 1024 * 1024:
            raise ValueError('OpenClaw 请求过大，尚未发送')
        async with self.lock:
            if run_id in self.used_runs:
                raise ValueError('OpenClaw 本轮已提交或待核验，不会自动重发')
            try:
                history = await self._history_locked(session_key)
            except asyncio.CancelledError:
                await self.socket.close()
                self.socket = None
                raise
            except Exception:
                if self.socket:
                    await self.socket.close()
                    self.socket = None
                raise ValueError('OpenClaw 会话核验失败，尚未发送') from None
            found_id = history.get('sessionId')
            if ((new_session and (found_id is not None or history['messages']))
                    or (not new_session and found_id != session_id)):
                raise ValueError('OpenClaw 会话身份已变化，尚未发送')
            self.used_runs.add(run_id)
            request_id = str(uuid4())
            projection = OpenClawChatProjection(session_key, run_id)
            buffered = []
            active = {'session_key': session_key, 'run_id': run_id, 'started': False, 'abort_id': None, 'abort_future': None}
            self.active_turn = active
            try:
                # Once the socket write begins, delivery cannot be proven absent.
                if on_submit:
                    on_submit()
                await self.socket.send(json.dumps({'type': 'req', 'id': request_id, 'method': 'chat.send', 'params': params}))
                async with asyncio.timeout(600):
                    acknowledged = False
                    while True:
                        pending_abort = active['abort_future'] is not None and not active['abort_future'].done()
                        try:
                            raw = await asyncio.wait_for(self.socket.recv(), 5) if projection.terminal and pending_abort else await self.socket.recv()
                        except TimeoutError:
                            active['abort_future'].set_result(False)
                            raw = None
                        frame = json.loads(raw) if raw is not None else None
                        if isinstance(frame, dict) and frame.get('type') == 'res' and frame.get('id') == request_id:
                            payload = frame.get('payload')
                            if (not acknowledged and frame.get('ok') is True and isinstance(payload, dict)
                                    and payload.get('status') == 'in_flight' and isinstance(payload.get('runId'), str)
                                    and payload['runId'] and payload['runId'] != run_id):
                                raise OpenClawTurnNotStarted('上一条相同消息仍在收尾，本轮未启动；请稍后手动发送')
                            if (acknowledged or frame.get('ok') is not True or not isinstance(payload, dict)
                                    or payload.get('runId') != run_id or payload.get('status') != 'started'):
                                raise ValueError('OpenClaw 接收回执不明确')
                            acknowledged = True
                            active['started'] = True
                            if on_started: on_started()
                            for event in buffered:
                                on_event(event)
                            buffered.clear()
                        elif (isinstance(frame, dict) and frame.get('type') == 'res' and active['abort_id']
                              and frame.get('id') == active['abort_id']):
                            payload = frame.get('payload')
                            accepted = (frame.get('ok') is True and isinstance(payload, dict) and payload.get('ok') is True
                                        and payload.get('aborted') is True and payload.get('runIds') == [run_id])
                            if not active['abort_future'].done(): active['abort_future'].set_result(accepted)
                        else:
                            for event in projection.observe(frame):
                                if acknowledged:
                                    on_event(event)
                                else:
                                    buffered.append(event)
                                    if len(buffered) > 100:
                                        raise ValueError('OpenClaw 接收回执前事件过多')
                        if acknowledged and projection.terminal and not (active['abort_future'] and not active['abort_future'].done()):
                            result = projection.finish() if projection.terminal == 'final' else projection.text
                            history = await self._history_locked(session_key)
                            if history.get('sessionId') != session_id:
                                raise ValueError('OpenClaw 会话身份已变化')
                            if projection.terminal == 'aborted':
                                raise OpenClawTurnAborted(result)
                            if projection.terminal == 'error':
                                raise OpenClawTurnFailed()
                            return result
            except asyncio.CancelledError:
                await self.socket.close()
                self.socket = None
                raise
            except OpenClawTurnNotStarted:
                await self.socket.close()
                self.socket = None
                raise
            except (OpenClawTurnAborted, OpenClawTurnFailed):
                raise
            except Exception:
                await self.socket.close()
                self.socket = None
                raise ValueError('OpenClaw 本轮结果待核验，不会自动重发') from None
            finally:
                if active['abort_future'] and not active['abort_future'].done(): active['abort_future'].set_result(False)
                if self.active_turn is active: self.active_turn = None
