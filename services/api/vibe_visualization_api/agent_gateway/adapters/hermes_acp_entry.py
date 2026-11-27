"""Preserve Hermes' structured terminal verdict on the Desk-owned ACP process."""
from __future__ import annotations

import runpy
import asyncio


def compact_owned_session(server, state):
    """Use Hermes' shared compression engine, keeping its durable in-place commit."""
    from agent.conversation_compression_manual import compress_now, CompressRequest
    from agent.conversation_compression import finalize_context_engine_compression_notification
    from agent.runtime_cwd import set_session_cwd

    result = {'operation': 'compact', 'sessionId': state.session_id}
    with state.runtime_lock:
        if state.is_running or state.command_op:
            return {**result, 'status': 'busy'}
        state.command_op = True
    agent = state.agent
    previous_in_place = getattr(agent, 'compression_in_place', True)
    try:
        db = server.session_manager._get_db()
        # Keep the native persistence path. The ACP slash implementation detaches
        # this DB, so a textual /compress acknowledgement cannot prove persistence.
        if db is None or getattr(agent, '_session_db', None) is not db or getattr(agent, 'session_id', None) != state.session_id:
            return {**result, 'status': 'unsupported'}
        if not state.history:
            return {**result, 'status': 'noop'}
        set_session_cwd(state.cwd)
        agent.compression_in_place = True
        compressed = compress_now(agent, state.history, CompressRequest(), task_id=state.session_id)
        if compressed.status == 'lock_skipped':
            return {**result, 'status': 'busy'}
        if compressed.status == 'nothing_to_do':
            return {**result, 'status': 'noop'}
        if compressed.status != 'compressed' or agent.session_id != state.session_id:
            return {**result, 'status': 'unconfirmed'}
        state.history = compressed.after_messages
        summary = compressed.summary or {}
        if summary.get('aborted') is True:
            status = 'failed'
        elif summary.get('refused_would_grow') is True:
            status = 'refused'
        elif summary.get('fallback_used') is True:
            status = 'fallback'
        elif summary.get('noop') is True:
            status = 'noop'
        else:
            status = 'completed'
        finalize_context_engine_compression_notification(agent, committed=status in {'completed', 'fallback'})
        return {**result, 'status': status, 'beforeTokens': compressed.before_tokens, 'afterTokens': compressed.after_tokens}
    except Exception:
        # A summarizer/persistence failure may follow a native write. Never retry
        # or disclose provider error text, and don't label it a confirmed cancel.
        return {**result, 'status': 'unconfirmed'}
    finally:
        agent.compression_in_place = previous_in_place
        with state.runtime_lock:
            state.command_op = False


def install_compaction_bridge(agent_class):
    original_initialize, original_extension = agent_class.initialize, agent_class.ext_method

    async def initialize(self, *args, **kwargs):
        response = await original_initialize(self, *args, **kwargs)
        response.field_meta = {**(response.field_meta or {}), 'newmaDesk': {'compaction': True}}
        return response

    async def extension(self, method, params):
        if method != 'newma/compact':
            return await original_extension(self, method, params)
        session_id = params.get('sessionId')
        if set(params) != {'sessionId'} or not isinstance(session_id, str) or not session_id:
            raise ValueError('Invalid compaction session')
        state = await asyncio.to_thread(self.session_manager.get_session, session_id)
        if state is None:
            raise ValueError('Compaction session not found')
        return await asyncio.to_thread(compact_owned_session, self, state)

    agent_class.initialize, agent_class.ext_method = initialize, extension


def install_result_bridge(agent_class):
    original = agent_class._finish_turn

    async def finish(self, state, session_id, conn, result, pre_turn_hermes_id, streamed_message):
        response = await original(self, state, session_id, conn, result, pre_turn_hermes_id, streamed_message)
        outcome = None
        if isinstance(result, dict):
            if result.get('partial') is True:
                outcome = 'incomplete'
            elif result.get('failed') is True:
                outcome = 'failed'
            elif result.get('completed') is False:
                outcome = 'incomplete'
        if outcome:
            response.field_meta = {**(response.field_meta or {}), 'newmaDesk': {'outcome': outcome}}
        return response

    agent_class._finish_turn = finish


def main():
    # Match Hermes' normal entrypoint: bootstrap and path hardening precede its imports.
    try:
        import hermes_bootstrap
    except ModuleNotFoundError as error:
        if error.name != 'hermes_bootstrap':
            raise
    else:
        hermes_bootstrap.harden_import_path()
    from hermes_cli import _early_recovery
    if _early_recovery.restore_interrupted_pull():
        _early_recovery.relaunch_after_restore()
    from acp_adapter.server import HermesACPAgent
    install_result_bridge(HermesACPAgent)
    install_compaction_bridge(HermesACPAgent)
    runpy.run_module('acp_adapter.entry', run_name='__main__')


if __name__ == '__main__':
    main()
