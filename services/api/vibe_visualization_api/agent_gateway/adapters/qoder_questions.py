"""Qoder 1.1.50 AskUserQuestion interaction, separate from write approval."""
from copy import deepcopy
from uuid import uuid4

from .native_questions import NativeQuestion, question_prompts, validate_answers
from .qoder_approvals import QoderApprovals


class QoderQuestions:
    def __init__(self, send, emit):
        self.send, self.emit = send, emit
        self.pending, self.requests = {}, {}

    def handles(self, row):
        key = row.get('request_id')
        if isinstance(key, str) and key in self.requests:
            return True
        params = row.get('request')
        return (isinstance(params, dict) and params.get('subtype') == 'can_use_tool'
                and params.get('tool_name') == 'AskUserQuestion')

    async def observe(self, row):
        key = row.get('request_id')
        if not isinstance(key, str) or not key or len(key) > 256:
            raise ValueError('Qoder 问题身份无效')
        if row.get('type') == 'control_cancel_request':
            qid = self.requests.get(key)
            question = self.pending.get(qid)
            if question and question.status == 'pending':
                question.status = 'expired'
                return {'kind': 'question-resolved', 'questionId': qid, 'status': 'expired'}
            return None
        params = row.get('request')
        if (row.get('type') != 'control_request' or not isinstance(params, dict)
                or params.get('subtype') != 'can_use_tool' or params.get('tool_name') != 'AskUserQuestion'):
            raise ValueError('Qoder 问题请求不一致')
        if key in self.requests:
            return None
        self.requests[key] = None
        tool_input = params.get('input')
        try:
            if row.get('parent_tool_use_id') or params.get('agent_id'):
                raise ValueError('当前仅支持主会话提问，请在原工具处理子任务问题')
            prompts = question_prompts(tool_input.get('questions') if isinstance(tool_input, dict) else None, claude=True)
        except ValueError as error:
            await self.send(QoderApprovals.decision(key, {'behavior': 'deny', 'message': str(error)}))
            return {'kind': 'notice', 'text': str(error)}
        context = deepcopy(tool_input)
        # Model-supplied answers/notes are not a user's response.
        context.pop('answers', None)
        context.pop('annotations', None)
        qid = str(uuid4())
        self.requests[key] = qid
        self.pending[qid] = NativeQuestion(key, prompts, context=context)
        return {'kind': 'question', 'questionId': qid, 'itemId': params.get('tool_use_id') or key,
                'questions': prompts, 'status': 'pending'}

    async def respond(self, question_id, answers, reject=False):
        question = self.pending.get(question_id)
        if not question:
            raise ValueError('未找到本轮 Qoder 问题')
        validate_answers(question.questions, answers, reject)
        answers = deepcopy(answers)
        async with question.lock:
            receipt = {'questionId': question_id, 'status': 'sent', 'answers': answers, 'rejected': reject}
            if question.status == 'sent' and question.answers == answers and question.rejected == reject:
                return receipt
            if question.status != 'pending':
                raise ValueError('此问题已处理或结果待核验，不会重发')
            question.answers, question.rejected, question.status = answers, reject, 'unconfirmed'
            response = ({'behavior': 'deny', 'message': '用户跳过了问题，请勿猜测用户的选择'} if reject else
                        {'behavior': 'allow', 'updatedInput': {**question.context,
                         'answers': {q['question']: ', '.join(a) for q, a in zip(question.questions, answers)}}})
            try:
                await self.send(QoderApprovals.decision(question.native_id, response))
                question.status = 'sent'
            finally:
                self.emit({'kind': 'question-resolved', **receipt, 'status': question.status})
            return receipt

    def expire(self):
        events = []
        for qid, question in self.pending.items():
            if question.status == 'pending':
                question.status = 'expired'
                events.append({'kind': 'question-resolved', 'questionId': qid, 'status': 'expired'})
        return events
