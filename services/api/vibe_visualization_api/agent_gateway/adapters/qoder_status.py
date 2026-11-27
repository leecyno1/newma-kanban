"""Display native waits without turning polling/retries into execution progress."""


class QoderStatus:
    def __init__(self, *, clear_on_output=True):
        self.current = None
        self.request_id = None
        self.clear_on_output = clear_on_output

    def update(self, phase=None, text=None):
        value = {'kind': 'runtime-status', 'phase': phase, **({'text': text} if text else {})}
        if self.current == value or self.current is None and phase is None:
            return []
        self.current = value if phase else None
        if phase is None:
            self.request_id = None
        return [value]

    def observe(self, row):
        # Caller verifies main-session ownership and terminal ordering first.
        kind, subtype = row.get('type'), row.get('subtype')
        phase = self.current.get('phase') if self.current else None
        if kind == 'system':
            if subtype == 'model_queue_status':
                if row.get('status') == 'queued':
                    self.request_id = row.get('request_id')
                    return self.update('queued', 'Qoder 模型排队中，等待服务可用…')
                if row.get('status') == 'ready' and phase == 'queued' and row.get('request_id') == self.request_id:
                    return self.update()
            elif subtype == 'api_retry':
                attempt, maximum = row.get('attempt'), row.get('max_retries')
                count = f'（{attempt}/{maximum}）' if type(attempt) is int and type(maximum) is int and 0 <= attempt <= maximum else ''
                return self.update('retrying', f'Qoder 原生服务正在重试{count}，请勿重复发送。')
            elif subtype == 'status':
                if row.get('status') == 'compacting':
                    return self.update('compacting', 'Qoder 正在整理上下文…')
                if row.get('status', 'unknown') is None and phase == 'compacting':
                    return self.update()  # A status reset is not proof of success.
            elif subtype == 'compact_boundary' and phase == 'compacting':
                return self.update()
        elif kind == 'result' or self.clear_on_output and kind == 'assistant' and not row.get('isApiErrorMessage'):
            return self.update()
        elif self.clear_on_output and kind == 'stream_event' and isinstance(row.get('event'), dict) and row['event'].get('type') == 'message_start':
            return self.update()
        return []
