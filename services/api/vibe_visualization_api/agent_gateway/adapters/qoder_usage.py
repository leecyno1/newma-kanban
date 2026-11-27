"""Qoder's latest main request, not result/session aggregates or account billing."""
from .native_usage import number, obj, present, token, total


class QoderUsage:
    def __init__(self):
        self.message_id = None
        self.seen = set()
        self.current = {}
        self.reported = {'kind': 'usage', 'source': 'qoder', 'scope': 'request'}

    def observe(self, row):
        # The caller has already verified session ownership and excluded children.
        if row.get('isApiErrorMessage'):
            return []  # CLI-generated error text is not a model usage report.
        event = obj(row.get('event'))
        kind = event.get('type') if row.get('type') == 'stream_event' else row.get('type')
        if kind in {'message_start', 'assistant'}:
            message = obj((event if kind == 'message_start' else row).get('message'))
            identity = message.get('id')
            if not isinstance(identity, str) or not identity:
                if kind != 'message_start':
                    return []
                self.message_id = None
                self.current = {}
            elif identity != self.message_id:
                if identity in self.seen:
                    return []  # A late snapshot must not replace the newer request.
                self.message_id = identity
                self.seen.add(identity)
                self.current = {}
            if self.message_id and isinstance(message.get('usage'), dict):
                self.current = message['usage']
        elif kind == 'message_delta' and self.message_id:
            # Anthropic-compatible stream usage contains cumulative output, not a delta.
            self.current = {**self.current, **obj(event.get('usage'))}
        else:
            return []
        usage = self.current
        cached = token(usage.get('cache_read_input_tokens'))
        written = token(usage.get('cache_creation_input_tokens'))
        input_tokens = total(token(usage.get('input_tokens')), cached, written)
        output = token(usage.get('output_tokens'))
        ratio = number(usage.get('context_usage_ratio'))
        snapshot = present({'kind': 'usage', 'source': 'qoder', 'scope': 'request',
            'inputTokens': input_tokens, 'outputTokens': output, 'totalTokens': total(input_tokens, output),
            'cachedInputTokens': cached, 'cacheWriteInputTokens': written,
            'contextRatio': ratio if ratio is not None and ratio <= 1 else None})
        if snapshot == self.reported:
            return []
        self.reported = snapshot
        return [snapshot]
