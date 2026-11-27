import io
import json
import threading

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.reply_stream import ReplyStream
from newma_workflow.workflow_runtime.local_sessions.replies import Replies, command_for
from newma_workflow.workflow_runtime.local_sessions.server import create_app


@pytest.mark.parametrize('tool', ['codex', 'claude', 'qoder'])
def test_original_session_preserves_reply_beyond_old_40000_limit(tool):
    stream = ReplyStream({'tool': tool, 'nativeId': 'original'})
    content = 'START-' + '字' * 50000 + '-END'
    if tool == 'codex':
        stream.observe({'type': 'thread.started', 'thread_id': 'original'})
        stream.observe({'type': 'item.completed', 'item': {'id': 'answer', 'type': 'agent_message', 'text': content}})
        stream.observe({'type': 'turn.completed'})
    elif tool == 'claude':
        stream.observe({'type': 'system', 'session_id': 'original'})
        stream.observe({'type': 'result', 'session_id': 'original', 'result': content, 'is_error': False})
    else:
        stream.observe({'type': 'system', 'subtype': 'init', 'session_id': 'original'})
        stream.observe({'type': 'result', 'session_id': 'original', 'subtype': 'success', 'is_error': False, 'result': content})
    assert stream.finish() == content and not stream.truncated


def test_truncated_preview_resets_for_short_final_snapshot(monkeypatch):
    import newma_workflow.workflow_runtime.local_sessions.reply_stream as source
    monkeypatch.setattr(source, 'REPLY_CHARACTER_LIMIT', 8)
    stream = ReplyStream({'tool': 'qoder', 'nativeId': 'original'})
    stream.observe({'type': 'system', 'subtype': 'init', 'session_id': 'original'})
    stream.observe({'type': 'assistant', 'message': {'id': 'm', 'content': [{'type': 'text', 'text': 'abcdefghijkl'}]}})
    assert stream.text == 'efghijkl' and stream.truncated
    stream.observe({'type': 'result', 'session_id': 'original', 'subtype': 'success', 'is_error': False, 'result': 'short'})
    assert stream.finish() == 'short' and not stream.truncated


def test_qoder_resume_stream_shows_verified_text_before_terminal_and_deduplicates_snapshot():
    stream = ReplyStream({"tool": "qoder", "nativeId": "original"})
    stream.observe({"type": "assistant", "session_id": "original", "message": {"id": "early", "content": [{"type": "text", "text": "unverified"}]}})
    assert stream.text == ""
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    for event in [{"type": "message_start", "message": {"id": "m"}},
                  {"type": "content_block_start", "index": 1, "content_block": {"type": "text"}},
                  {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "你好"}}]:
        stream.observe({"type": "stream_event", "event": event})
    assert stream.text == "你好"
    stream.observe({"type": "assistant", "message": {"id": "m", "content": [{"type": "text", "text": "你好世界"}]}})
    assert stream.text == "你好世界"
    with pytest.raises(ValueError): stream.finish()
    stream.observe({"type": "result", "session_id": "original", "subtype": "success", "is_error": False, "result": "你好世界"})
    assert stream.finish() == "你好世界"


def test_qoder_resume_command_requests_incremental_output():
    command = command_for({"tool": "qoder", "nativeId": "original"}, "/qoder")
    assert command[command.index("--output-format") + 1] == "stream-json"
    assert "--include-partial-messages" in command


@pytest.mark.parametrize("result", [
    {"type": "result", "session_id": "other", "subtype": "success", "is_error": False, "result": "wrong"},
    {"type": "result", "subtype": "success", "is_error": False, "result": "no id"},
    {"type": "result", "session_id": "original", "subtype": "error", "is_error": True, "result": "failure"},
])
def test_qoder_resume_rejects_unconfirmed_result(result):
    stream = ReplyStream({"tool": "qoder", "nativeId": "original"})
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    stream.observe(result)
    with pytest.raises(ValueError): stream.finish()


def test_qoder_resume_does_not_discard_earlier_stream_error():
    stream = ReplyStream({"tool": "qoder", "nativeId": "original"})
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    stream.observe({"type": "error", "message": "synthetic failure"})
    stream.observe({"type": "result", "session_id": "original", "subtype": "success", "is_error": False, "result": "not confirmed"})
    with pytest.raises(ValueError): stream.finish()


def test_qoder_process_reports_partial_before_exit(monkeypatch, tmp_path):
    release = threading.Event()
    rows = [{"type": "system", "subtype": "init", "session_id": "original"},
            {"type": "assistant", "message": {"id": "m", "content": [{"type": "text", "text": "部分回复"}]}}]
    class Output:
        def __iter__(self):
            yield from (json.dumps(row).encode() + b"\n" for row in rows)
            assert release.wait(2), "preview must arrive before the terminal result"
            yield json.dumps({"type": "result", "session_id": "original", "subtype": "success", "is_error": False, "result": "最终回复"}).encode() + b"\n"
        def close(self): pass
    class Process:
        stdin = io.BytesIO()
        stdout = Output()
        returncode = None
        def wait(self): self.returncode = 0
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.subprocess.Popen", lambda *args, **kwargs: Process())
    observed = []
    def progress(value):
        observed.append(value)
        release.set()
    assert Replies._run({"tool": "qoder", "nativeId": "original", "cwd": str(tmp_path)}, "/qoder", "prompt", progress) == "最终回复"
    assert observed == ["部分回复", "最终回复"]


def test_claude_visible_deltas_ignore_thinking_subagents_and_replace_final_blocks():
    stream = ReplyStream({"tool": "claude", "nativeId": "original"})
    stream.observe({"type": "system", "session_id": "original"})
    def event(value, **extra):
        stream.observe({"type": "stream_event", "session_id": "original", "event": value, **extra})
    event({"type": "message_start", "message": {"id": "m1"}})
    event({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "private"}})
    event({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": "Hello"}})
    event({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": " child"}}, parent_tool_use_id="child")
    assert stream.text == "Hello"
    event({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": " world"}})
    stream.observe({"type": "assistant", "session_id": "original", "message": {"id": "m1", "content": [
        {"type": "thinking", "thinking": "private"}, {"type": "text", "text": "Hello world"}]}})
    assert stream.text == "Hello world"
    with pytest.raises(ValueError, match="成功结论"):
        stream.finish()
    stream.observe({"type": "result", "session_id": "original", "result": "Hello world", "is_error": False})
    assert stream.finish() == "Hello world"


def test_codex_stream_requires_identity_and_a_completed_turn():
    stream = ReplyStream({"tool": "codex", "nativeId": "original"})
    stream.observe({"type": "item.completed", "item": {"type": "agent_message", "text": "unidentified"}})
    assert stream.text == ""
    stream.observe({"type": "thread.started", "thread_id": "original"})
    for kind, text in [("item.updated", "part"), ("item.completed", "whole")]:
        stream.observe({"type": kind, "item": {"id": "a", "type": "agent_message", "text": text}})
        assert stream.text == text
    stream.observe({"type": "item.completed", "item": {"id": "hidden", "type": "reasoning", "text": "private"}})
    with pytest.raises(ValueError):
        stream.finish()
    stream.observe({"type": "turn.completed"})
    assert stream.finish() == "whole"
    stream.observe({"type": "thread.started", "thread_id": "wrong"})
    assert stream.text == ""
    with pytest.raises(ValueError, match="身份"):
        stream.finish()


def test_failed_cli_keeps_preview_but_never_completes():
    stream = ReplyStream({"tool": "claude", "nativeId": "original"})
    stream.observe({"type": "assistant", "session_id": "original", "message": {"id": "m", "content": [{"type": "text", "text": "partial"}]}})
    stream.observe({"type": "result", "session_id": "original", "is_error": True})
    assert stream.text == "partial"
    with pytest.raises(ValueError):
        stream.finish()


def test_hermes_stream_preserves_deltas_and_requires_verified_final_result():
    stream = ReplyStream({"tool": "hermes", "nativeId": "original"})
    stream.observe({"type": "text", "text": "unverified"})
    assert stream.text == ""
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    stream.observe({"type": "text", "text": "你好"})
    stream.observe({"type": "text", "text": " world"})
    stream.observe({"type": "tool_result", "output": "private tool output"})
    assert stream.text == "你好 world"
    with pytest.raises(ValueError, match="成功结论"):
        stream.finish()
    stream.observe({"type": "result", "session_id": "original", "exit_code": 0, "text": "最终答案"})
    assert stream.finish() == "最终答案"


@pytest.mark.parametrize("result", [
    {"type": "result", "session_id": "other", "exit_code": 0, "text": "wrong"},
    {"type": "result", "exit_code": 0, "text": "missing identity"},
    {"type": "result", "session_id": "original", "exit_code": 1, "text": "failed"},
    {"type": "result", "session_id": "original", "text": "missing exit code"},
    {"type": "result", "session_id": "original", "exit_code": 0, "text": ""},
])
def test_hermes_stream_never_promotes_unverified_result_to_success(result):
    stream = ReplyStream({"tool": "hermes", "nativeId": "original"})
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    stream.observe({"type": "text", "text": "partial"})
    stream.observe(result)
    with pytest.raises(ValueError):
        stream.finish()


def test_hermes_stream_rejects_result_without_init_and_wrong_initial_identity():
    stream = ReplyStream({"tool": "hermes", "nativeId": "original"})
    stream.observe({"type": "result", "session_id": "original", "exit_code": 0, "text": "no init"})
    with pytest.raises(ValueError, match="身份"):
        stream.finish()
    stream.observe({"type": "system", "subtype": "init", "session_id": "other"})
    stream.observe({"type": "system", "subtype": "init", "session_id": "original"})
    stream.observe({"type": "result", "session_id": "original", "exit_code": 0, "text": "wrong init"})
    with pytest.raises(ValueError, match="身份"):
        stream.finish()


def test_process_exposes_preview_before_exit_and_retains_cli_permissions(monkeypatch, tmp_path):
    release = threading.Event()
    rows = [{"type": "thread.started", "thread_id": "original"},
            {"type": "item.completed", "item": {"id": "a", "type": "agent_message", "text": "preview"}}]
    class Output:
        def __iter__(self):
            yield from (json.dumps(row).encode() + b"\n" for row in rows)
            assert release.wait(2), "preview must arrive before the terminal event"
            yield b'{"type":"turn.completed"}\n'
        def close(self):
            pass
    class Process:
        stdin = io.BytesIO()
        stdout = Output()
        returncode = None
        def wait(self):
            self.returncode = 0
    command = []
    def spawn(args, **kwargs):
        command.extend(args)
        return Process()
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.replies.subprocess.Popen", spawn)
    observed = []
    def progress(value):
        observed.append(value)
        release.set()
    assert Replies._run({"tool": "codex", "nativeId": "original", "cwd": str(tmp_path)}, "/codex", "prompt", progress) == "preview"
    assert observed == ["preview"]
    assert 'sandbox_mode="read-only"' in command and 'approval_policy="never"' in command
    claude = command_for({"tool": "claude", "nativeId": "original"}, "/claude")
    assert claude[claude.index("--tools") + 1] == ""
    assert claude[claude.index("--permission-mode") + 1] == "plan"
    assert "--include-partial-messages" in claude


def test_receipt_stream_authentication_identity_and_terminal_replay():
    replies = Replies()
    replies.jobs["reply-1"] = {"id": "reply-1", "sessionId": "codex:original", "status": "completed", "answer": "done", "error": "", "_requestId": "private"}
    app = create_app(replies=replies)
    with TestClient(app) as client:
        path = "/api/local-sessions-replies/reply-1/events"
        assert client.get(path).status_code == 401
        token = client.get("/api/local-session-connection").json()["token"]
        client.headers["X-Local-Session-Token"] = token
        assert client.get("/api/local-sessions-replies/missing/events").status_code == 404
        response = client.get(path)
        assert response.status_code == 200 and "text/event-stream" in response.headers["content-type"]
        frames = [line[6:] for line in response.text.splitlines() if line.startswith("data: ")]
        assert json.loads(frames[0]) == replies.get("reply-1")
        assert "event: end" in response.text and "private" not in response.text
        assert len(replies.jobs) == 1
