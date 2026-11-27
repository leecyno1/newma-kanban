"""Approval protocol for an owned Qoder turn; not an OS sandbox."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from uuid import uuid4


class QoderApprovals:
    def __init__(self, workspace, send, *, allow_writes=True):
        self.workspace = Path(workspace).resolve()
        self.send = send
        self.allow_writes = allow_writes
        self.pending = {}
        self.requests = {}

    @staticmethod
    def decision(request_id, response):
        return {'type': 'control_response', 'response': {
            'subtype': 'success', 'request_id': request_id, 'response': response}}

    async def observe(self, row):
        request_id = row.get('request_id')
        if not isinstance(request_id, str) or not request_id or len(request_id) > 256:
            raise ValueError('Qoder 审批请求身份无效')
        if row.get('type') == 'control_cancel_request':
            approval_id = self.requests.get(request_id)
            approval = self.pending.get(approval_id)
            if approval and approval['status'] == 'pending':
                approval['status'] = 'expired'
                return {'kind': 'approval-resolved', 'approvalId': approval_id, 'status': 'expired'}
            return None
        if row.get('type') != 'control_request' or request_id in self.requests:
            raise ValueError('Qoder 审批请求重复或无效')
        self.requests[request_id] = None
        params = row.get('request')
        params = params if isinstance(params, dict) else {}
        tool_input = params.get('input')
        tool = params.get('tool_name')
        valid = self.allow_writes and params.get('subtype') == 'can_use_tool' and tool in {'Write', 'Edit'} and isinstance(tool_input, dict)
        if valid:
            path = tool_input.get('file_path')
            valid = isinstance(path, str) and bool(path)
            if tool == 'Write':
                content = tool_input.get('content')
                valid = valid and isinstance(content, str) and len(content) <= 120000
            else:
                old, new = tool_input.get('old_string'), tool_input.get('new_string')
                instruction = tool_input.get('instruction', '')
                replace_all = tool_input.get('replace_all', False)
                valid = (valid and isinstance(old, str) and bool(old) and isinstance(new, str)
                         and len(old) <= 120000 and len(new) <= 120000
                         and isinstance(instruction, str) and len(instruction) <= 10000
                         and isinstance(replace_all, bool))
            if valid:
                try:
                    target = (self.workspace / path).resolve()
                    valid = target != self.workspace and target.is_relative_to(self.workspace)
                except (OSError, ValueError, RuntimeError):
                    valid = False
        if not valid:
            await self.send(self.decision(request_id, {'behavior': 'deny', 'message': '此操作不在已支持的工程范围内'}))
            return None
        # Snapshot the exact request; UI never supplies or changes approved input.
        tool_input = json.loads(json.dumps(tool_input, ensure_ascii=False))
        approval_id = str(uuid4())
        self.requests[request_id] = approval_id
        self.pending[approval_id] = {'request_id': request_id, 'input': tool_input, 'target': target,
                                     'tool': tool, 'tool_use_id': params.get('tool_use_id'),
                                     'status': 'pending', 'decision': None, 'lock': asyncio.Lock()}
        return {'kind': 'approval', 'approvalId': approval_id, 'itemId': params.get('tool_use_id') or request_id,
                'type': 'tool', 'status': 'pending', 'cwd': str(self.workspace),
                'reason': '仅允许本次文件写入；此检查不是系统沙箱',
                'details': json.dumps({'tool': tool, 'input': tool_input}, ensure_ascii=False)}

    async def respond(self, approval_id, decision):
        if decision not in {'accept', 'decline'}:
            raise ValueError('只支持本次允许或拒绝')
        approval = self.pending.get(approval_id)
        if not approval:
            raise ValueError('未找到本轮确认请求')
        async with approval['lock']:
            receipt = {'approvalId': approval_id, 'status': 'sent', 'decision': decision}
            if approval['status'] == 'sent' and approval['decision'] == decision:
                return receipt
            if approval['status'] != 'pending':
                raise ValueError('此确认已处理或投递结果待核验，不会重发')
            if decision == 'accept':
                try:
                    target = (self.workspace / approval['input']['file_path']).resolve()
                    valid = target == approval['target'] and target != self.workspace and target.is_relative_to(self.workspace)
                except (OSError, ValueError, RuntimeError):
                    valid = False
                if not valid:
                    approval['status'], approval['decision'] = 'unconfirmed', 'decline'
                    await self.send(self.decision(approval['request_id'], {
                        'behavior': 'deny', 'message': '确认期间文件路径已变化，本次操作已拒绝'}))
                    approval['status'] = 'expired'
                    return {'approvalId': approval_id, 'status': 'expired', 'decision': 'decline',
                            'reason': '确认期间文件路径已变化，本次操作已拒绝'}
            approval['status'], approval['decision'] = 'unconfirmed', decision
            response = ({'behavior': 'allow', 'updatedInput': approval['input']} if decision == 'accept'
                        else {'behavior': 'deny', 'message': '用户拒绝了本次工具调用'})
            await self.send(self.decision(approval['request_id'], response))
            approval['status'] = 'sent'
            return receipt
