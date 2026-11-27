"""Project native waits into one replaceable UI status, not transcript notices."""


class ClaudeStatus:
    def __init__(self, *, clear_on_output=True):
        self.current = None
        self.clear_on_output = clear_on_output

    def update(self, phase=None, text=None):
        value = {'kind': 'runtime-status', 'phase': phase, **({'text': text} if text else {})}
        if self.current == value or self.current is None and phase is None:
            return []
        self.current = value if phase else None
        return [value]

    def observe(self, row):
        # The adapter checks root-session ownership before calling this method.
        kind, subtype = row.get('type'), row.get('subtype')
        if kind == 'system':
            if subtype == 'api_retry':
                attempt, maximum = row.get('attempt'), row.get('max_retries')
                count = f'（{attempt}/{maximum}）' if type(attempt) is int and type(maximum) is int and 0 <= attempt <= maximum else ''
                return self.update('retrying', f'Claude Code 原生服务正在重试{count}，请勿重复发送。')
            if subtype == 'status' and row.get('status') == 'compacting':
                return self.update('compacting', 'Claude Code 正在整理上下文…')
            if self.current and self.current['phase'] == 'compacting' and (
                subtype == 'compact_boundary' or subtype == 'status' and row.get('status', 'unknown') is None
            ):
                return self.update()  # Reset does not prove compaction succeeded.
        elif kind in {'result', '_desk/childrenStopped'}:
            return self.update()
        elif self.clear_on_output:
            if kind == 'assistant' and not row.get('isApiErrorMessage'):
                return self.update()
            if kind == 'stream_event':
                event = row.get('event', {})
                delta = event.get('delta', {})
                if (event.get('type') == 'message_start' or
                    self.current and self.current['phase'] == 'retrying' and event.get('type') == 'content_block_delta' and delta.get('type') == 'text_delta'
                        and isinstance(delta.get('text'), str) and delta['text']):
                    return self.update()
        return []
