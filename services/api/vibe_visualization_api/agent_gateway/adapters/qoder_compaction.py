"""Qoder 1.1.50 headless /compact: an empty result alone is not confirmation."""
from .qoder_stream import QoderProcess, QoderStreamParser
from .qoder_status import QoderStatus


class QoderCompactionNotApplied(ValueError):
    """A verified native result ended without applying the requested operation."""


class QoderCompactParser(QoderStreamParser):
    def __init__(self, session_id):
        super().__init__(session_id)
        self.status = QoderStatus(clear_on_output=False)
        self.compacted = False

    def observe(self, row):
        # Keep the base session/child/terminal checks. Compaction can replay old
        # assistant messages; none of their text or usage is this turn's answer.
        return [event for event in super().observe(row) if event['kind'] in {'notice', 'runtime-status'}]

    def _content(self, row):
        if row.get('type') == 'result':
            return super()._content(row)
        if row.get('type') != 'system' or row.get('session_id') != self.session_id:
            return []
        if row.get('subtype') == 'compact_boundary' and not self.compacted:
            metadata = row.get('compact_metadata')
            if (isinstance(metadata, dict) and metadata.get('trigger') == 'manual'
                    and type(metadata.get('pre_tokens')) in (int, float) and metadata['pre_tokens'] >= 0):
                self.compacted = True
                return [{'kind': 'notice', 'itemId': 'qoder-compact-boundary', 'text': 'Qoder 上下文已整理，正在确认结果…'}]
        return []

    def finish(self, exit_code):
        if exit_code != 0 or self.invalid or not self.identified or not self.finished:
            raise ValueError('Qoder 上下文整理结果待核验；不会自动重发')
        if not self.success or not self.compacted:
            raise QoderCompactionNotApplied('Qoder 未确认上下文整理；可能没有可压缩内容，或原生整理失败')
        return '上下文已整理，可继续对话'


class QoderCompactProcess(QoderProcess):
    # Deliberately use the base no-tools/no-MCP/no-hooks process, not the editor.
    parser_factory = QoderCompactParser

    async def run(self, prompt):
        if not self.resume:
            raise ValueError('Qoder 尚无可整理的原生上下文；尚未发送')
        return await super().run('/compact')
