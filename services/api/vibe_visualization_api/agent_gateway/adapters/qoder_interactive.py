"""Experimental owned Qoder tool stream; not registered as an editable adapter."""
from __future__ import annotations

import asyncio
import json
import os
from uuid import uuid4

from .qoder_approvals import QoderApprovals
from .qoder_stream import QoderProcess, QoderStreamParser
from .qoder_tools import QoderToolProjection
from .qoder_tasks import QODER_TASK_TOOLS, QoderTaskPlan
from .qoder_questions import QoderQuestions
from .qoder_task_restore import restore_qoder_plan


class QoderInteractiveProcess(QoderProcess):
    supports_images = True
    supports_effort = True
    def __init__(self, *args, editable=True, **kwargs):
        super().__init__(*args, **kwargs)
        # Native task tools must not inherit an unrelated shared list from the host.
        self.environment = {**(os.environ if self.environment is None else self.environment),
                            'QODER_TASK_LIST_ID': self.session_id}
        self.editable = editable
        self.approvals = QoderApprovals(self.workspace, self.send, allow_writes=editable)
        self.questions = QoderQuestions(self.send, self.events.put_nowait)
        self.write_lock = asyncio.Lock()
        self.closed = False
        self.tools = QoderToolProjection()
        self.plans = QoderTaskPlan()
        self.reported_changes = set()

    def command(self):
        command = super().command()
        tools = ['Read', 'Glob', 'Grep', *QODER_TASK_TOOLS, 'AskUserQuestion']
        if self.editable:
            tools.extend(('Write', 'Edit'))
        command[command.index('--tools') + 1] = ','.join(tools)
        command.extend(['--input-format', 'stream-json', '--permission-prompt-tool', 'stdio',
                        '--permission-mode', 'default'])
        return command

    async def send(self, message):
        async with self.write_lock:
            if self.closed or not self.process or self.process.returncode is not None:
                raise ConnectionError('Qoder 原生连接已关闭')
            self.process.stdin.write((json.dumps(message, ensure_ascii=False) + '\n').encode())
            await self.process.stdin.drain()

    async def respond_approval(self, approval_id, decision):
        try:
            return await self.approvals.respond(approval_id, decision)
        finally:
            approval = self.approvals.pending.get(approval_id)
            if approval and approval['status'] in {'sent', 'unconfirmed', 'expired'}:
                self.events.put_nowait({'kind': 'approval-resolved', 'approvalId': approval_id,
                                        'status': approval['status'], 'decision': approval['decision']})
                self._report_change(approval.get('tool_use_id'))

    async def respond_question(self, question_id, answers, reject=False):
        if self.closed:
            raise ValueError('此轮已结束，不能回答旧问题')
        return await self.questions.respond(question_id, answers, reject)

    def _report_change(self, tool_id):
        if not isinstance(tool_id, str) or tool_id in self.reported_changes:
            return
        tool = self.tools.tools.get(tool_id)
        if not tool or tool[0] not in {'Edit', 'Write'} or tool[1] != 'completed':
            return
        approval = next((item for item in self.approvals.pending.values()
                         if item.get('tool_use_id') == tool_id and item.get('tool') == tool[0]
                         and item['status'] == 'sent' and item['decision'] == 'accept'), None)
        if not approval:
            return
        self.reported_changes.add(tool_id)
        self.events.put_nowait({'kind': 'file-change', 'itemId': 'qoder-' + tool[0].lower() + '-' + tool_id,
                                'status': 'completed', 'source': 'qoder-reported',
                                'changes': [{'path': approval['input']['file_path'], 'kind': 'update' if tool[0] == 'Edit' else 'write', 'diff': ''}]})

    async def _configure_effort(self, effort):
        pending = []

        async def control(request):
            request_id = str(uuid4())
            await self.send({'type': 'control_request', 'request_id': request_id, 'request': request})

            async def response():
                while line := await self.process.stdout.readline():
                    try:
                        row = json.loads(line)
                    except (UnicodeError, ValueError):
                        raise ValueError('Qoder 配置响应无效；尚未发送') from None
                    if not isinstance(row, dict):
                        raise ValueError('Qoder 配置响应无效；尚未发送')
                    if row.get('type') == 'system' and row.get('subtype') == 'init':
                        if (row.get('session_id') or row.get('sessionId')) != self.session_id:
                            raise ValueError('Qoder 会话身份不一致；尚未发送')
                        pending.append(row)
                        continue
                    if row.get('type') == 'system' and row.get('subtype') == 'artifacts_update':
                        continue
                    reply = row.get('response')
                    if (row.get('type') == 'control_response' and isinstance(reply, dict)
                            and reply.get('request_id') == request_id):
                        if reply.get('subtype') != 'success':
                            raise ValueError('Qoder 配置失败；尚未发送')
                        return reply.get('response')
                    raise ValueError('Qoder 配置响应无法验证；尚未发送')
                raise ValueError('Qoder 配置连接已关闭；尚未发送')

            try:
                return await asyncio.wait_for(response(), 15)
            except TimeoutError:
                raise ValueError('Qoder 配置超时；尚未发送') from None

        payload = await control({'subtype': 'initialize'})
        models = payload.get('models') if isinstance(payload, dict) else None
        if not isinstance(models, list) or not self.model:
            raise ValueError('Qoder 模型能力无法确认；尚未发送')
        matches = [model for model in models if isinstance(model, dict) and model.get('isEnabled') is True
                   and self.model in (model.get('value'), model.get('displayName'))]
        if len(matches) != 1 or not isinstance(matches[0].get('value'), str):
            raise ValueError('Qoder 模型无法唯一确认；尚未发送')
        model = matches[0]
        if not isinstance(model.get('efforts'), list) or effort not in model['efforts']:
            raise ValueError('Qoder 模型不支持该推理档位；尚未发送')
        await control({'subtype': 'set_model', 'model': model['value'], 'reasoningEffort': effort})
        return pending

    async def run(self, prompt, images=None, effort=None):
        parser = QoderStreamParser(self.session_id)
        initial_event = None
        if self.resume:
            try:
                initial_event = await asyncio.to_thread(restore_qoder_plan, self.plans, self.config_dir, self.session_id)
            except (OSError, ValueError):
                initial_event = {'kind': 'notice', 'text': '上次 Qoder 任务清单暂未恢复；对话可继续，后续以原生工具返回为准。'}
        self.process = await asyncio.create_subprocess_exec(*self.command(), cwd=self.workspace, env=self.environment,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            start_new_session=True, limit=8 * 1024 * 1024)
        try:
            pending = await self._configure_effort(effort) if effort else []
            self.submitted = True
            content = [{'type': 'text', 'text': prompt}, *images] if images else prompt
            await self.send({'type': 'user', 'session_id': self.session_id, 'parent_tool_use_id': None,
                             'message': {'role': 'user', 'content': content}})
            while True:
                if pending:
                    row = pending.pop(0)
                    line = None
                else:
                    line = await self.process.stdout.readline()
                    if not line:
                        break
                if line is not None:
                    try:
                        row = json.loads(line)
                    except (UnicodeError, ValueError):
                        raise ValueError('Qoder 输出无法验证；请检查原会话，勿自动重发') from None
                if not isinstance(row, dict):
                    raise ValueError('Qoder 输出无法验证')
                if row.get('type') == 'system' and row.get('subtype') == 'hook_started':
                    raise ValueError('Qoder 启动了未预期的 hook；请核验原会话')
                if row.get('type') in {'control_request', 'control_cancel_request'}:
                    identity = row.get('session_id') or row.get('sessionId')
                    if not parser.identified or parser.invalid or parser.finished or (identity and identity != self.session_id):
                        raise ValueError('Qoder 审批请求缺少可信会话身份')
                    if self.questions.handles(row):
                        request_id = row.get('request_id')
                        if isinstance(request_id, str) and request_id in self.approvals.requests:
                            raise ValueError('Qoder 控制请求身份重复')
                        event = await self.questions.observe(row)
                    else:
                        event = await self.approvals.observe(row)
                    if event:
                        self.events.put_nowait(event)
                    continue
                events = parser.observe(row)
                if row.get('type') == 'system' and row.get('subtype') == 'init' and parser.identified and not parser.invalid:
                    self.events.put_nowait({'kind': 'thread', 'threadId': self.session_id})
                    if initial_event is not None:
                        self.events.put_nowait(initial_event)
                        initial_event = None
                for event in events:
                    self.events.put_nowait(event)
                if parser.identified and not parser.invalid and not parser.finished:
                    plan = self.plans.observe(row)
                    if plan is not None:
                        self.events.put_nowait(plan)
                    for event in self.tools.observe(row):
                        self.events.put_nowait(event)
                        if event['status'] == 'completed':
                            self._report_change(event['itemId'])
                if row.get('type') == 'result':
                    self.closed = True
                    self.process.stdin.close()
            return parser.finish(await self.process.wait())
        finally:
            self.closed = True
            for event in self.questions.expire():
                self.events.put_nowait(event)
            for approval in self.approvals.pending.values():
                if approval['status'] == 'pending':
                    approval['status'] = 'expired'
            await self.close()
