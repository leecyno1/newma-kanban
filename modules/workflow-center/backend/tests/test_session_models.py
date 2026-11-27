from types import SimpleNamespace
import json

import pytest

from newma_workflow.workflow_runtime.local_sessions.models import ModelChoices
from newma_workflow.workflow_runtime.local_sessions.replies import Replies, command_for


def test_model_choice_is_passed_to_native_resume_without_changing_permissions():
    for tool in ("codex", "claude", "qoder"):
        base = {"tool": tool, "nativeId": "original"}
        command = command_for({**base, "requestedModel": "provider/model-small"}, "/native")
        index = command.index("--model")
        assert command[index + 1] == "provider/model-small"
        assert command[:index] + command[index + 2:] == command_for(base, "/native")


def test_model_choices_read_native_account_list_and_cache(monkeypatch, tmp_path):
    calls = []
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.models.executable", lambda *_: "/native/qodercli")
    def native(args, **kwargs):
        calls.append(args)
        return SimpleNamespace(stdout="MODEL\nAuto\nFast-Model\nLong-Model\n")
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.models.subprocess.run", native)
    choices = ModelChoices()
    card = {"tool": "qoder", "model": "previous-model"}
    result = choices.read(card, tmp_path)
    assert result["supported"]
    assert [m["id"] for m in result["models"]] == ["Auto", "Fast-Model", "Long-Model"]
    choices.read(card, tmp_path)
    assert calls == [["/native/qodercli", "--list-models"]]


def test_model_cache_is_not_fabricated_and_live_turn_cannot_switch(tmp_path):
    root = tmp_path / ".codex"
    root.mkdir()
    (root / "models_cache.json").write_text(json.dumps({"models": [{"slug": "cached-model"}, {"slug": "hidden-model", "visibility": "hide"}]}))
    choices = ModelChoices()
    assert choices.read({"tool": "codex"}, tmp_path)["models"] == [{"id": "cached-model", "label": "cached-model"}]
    live = choices.read({"tool": "codex", "replyMode": "live-start"}, tmp_path)
    assert live["models"] == [{"id": "cached-model", "label": "cached-model"}] and "后续轮次" in live["note"]
    assert not choices.read({"tool": "codex", "replyMode": "steer"}, tmp_path)["supported"]
    replies = Replies(codex_live=object())
    with pytest.raises(ValueError, match="不能切换模型"):
        replies.submit({"id": "codex:1", "tool": "codex", "replyMode": "steer"}, tmp_path, "hello", "request-live", "cached-model")
    assert not replies.jobs


def test_unavailable_native_list_still_allows_default_without_inventing_models(monkeypatch, tmp_path):
    monkeypatch.setattr("newma_workflow.workflow_runtime.local_sessions.models.executable", lambda *_: None)
    result = ModelChoices().read({"tool": "qoder"}, tmp_path)
    assert result["supported"] and result["models"] == []
    assert "暂不可读" in result["note"]


def test_live_source_model_catalog_and_labeled_fallback(tmp_path):
    class Live:
        def __init__(self): self.fail = False
        def model_options(self, sid):
            assert sid == "native"
            if self.fail: raise ValueError("private internal details")
            return [{"id": "original-a", "label": "Original A"}]
    root = tmp_path / ".codex"
    root.mkdir()
    (root / "models_cache.json").write_text(json.dumps({"models": [{"slug": "cached-model"}]}))
    live = Live()
    choices = ModelChoices(codex_live=live)
    card = {"tool": "codex", "nativeId": "native", "replyMode": "live-start"}
    result = choices.read(card, tmp_path)
    assert result["models"] == [{"id": "original-a", "label": "Original A"}]
    assert "原端" in result["note"] and "后续轮次" in result["note"]
    live.fail = True
    fallback = choices.read(card, tmp_path)
    assert fallback["models"] == [{"id": "cached-model", "label": "cached-model"}]
    assert "原端" in fallback["note"] and "缓存" in fallback["note"]
    assert "private internal details" not in str(fallback)

@pytest.mark.parametrize("other,cached", [("claude", False), ("codex", True)])
def test_slow_model_directory_does_not_block_other_agents_or_duplicate_its_cli(monkeypatch, tmp_path, other, cached):
    from concurrent.futures import ThreadPoolExecutor
    import threading

    choices = ModelChoices()
    entered, release = threading.Event(), threading.Event()
    calls = []
    original = choices._load

    def load(tool, home):
        calls.append(tool)
        if tool != "qoder":
            return original(tool, home)
        entered.set()
        assert release.wait(5), "test must release the synthetic Qoder directory"
        return {"models": [{"id": "synthetic-qoder", "label": "Synthetic Qoder"}], "note": ""}

    monkeypatch.setattr(choices, "_load", load)
    if cached:
        choices.read({"tool": other}, tmp_path)
    with ThreadPoolExecutor(max_workers=3) as pool:
        first = pool.submit(choices.read, {"tool": "qoder"}, tmp_path)
        try:
            assert entered.wait(2)
            duplicate = pool.submit(choices.read, {"tool": "qoder"}, tmp_path)
            independent = pool.submit(choices.read, {"tool": other}, tmp_path)
            # Must finish while Qoder remains blocked, not merely after a timeout.
            assert independent.result(timeout=1)["supported"]
            assert not release.is_set() and not first.done()
        finally:
            release.set()
        assert first.result(timeout=2) == duplicate.result(timeout=2)
    assert calls.count("qoder") == 1
    assert calls.count(other) == 1

