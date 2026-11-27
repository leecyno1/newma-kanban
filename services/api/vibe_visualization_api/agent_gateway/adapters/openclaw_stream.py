"""Project owned OpenClaw Gateway chat snapshots; no connection or execution."""
from __future__ import annotations


def _visible_text(message):
    if not isinstance(message, dict) or message.get('role') != 'assistant':
        return None
    content = message.get('content')
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = [block['text'] for block in content if isinstance(block, dict)
                 and block.get('type') == 'text' and isinstance(block.get('text'), str)]
        return '\n'.join(parts) if parts else None
    return message.get('text') if isinstance(message.get('text'), str) else None


class OpenClawChatProjection:
    def __init__(self, session_key, run_id):
        if not session_key or not run_id:
            raise ValueError('OpenClaw 会话或执行身份缺失')
        self.session_key, self.run_id = session_key, run_id
        self.sequence, self.text, self.terminal, self.final_text = -1, '', None, None

    def observe(self, frame):
        if not isinstance(frame, dict) or frame.get('type') != 'event' or frame.get('event') != 'chat':
            return []
        event = frame.get('payload')
        if not isinstance(event, dict) or event.get('sessionKey') != self.session_key or event.get('runId') != self.run_id:
            return []
        seq, state = event.get('seq'), event.get('state')
        if (self.terminal or type(seq) is not int or seq < 0 or seq < self.sequence
                or (seq == self.sequence and state == 'delta')
                or state not in {'delta', 'final', 'error', 'aborted'}):
            return []
        self.sequence = seq
        if state in {'final', 'error', 'aborted'}:
            self.terminal = state
        # OpenClaw emits full visible snapshots alongside deltas. Prefer them so
        # throttling or lost frames cannot silently splice an incomplete answer.
        text = _visible_text(event.get('message'))
        if state == 'final':
            self.final_text = text
        if text is None or text == self.text:
            return []
        self.text = text
        return [{'kind': 'text', 'itemId': 'answer', 'text': text}]

    def finish(self):
        if self.terminal != 'final' or not self.final_text or not self.final_text.strip():
            raise ValueError('OpenClaw 未确认完整回复；请核验原会话，不会自动重发')
        return self.text
