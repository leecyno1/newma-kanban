from contextlib import contextmanager
from pathlib import Path
import time

import pytest
from fastapi.testclient import TestClient

from newma_workflow.workflow_runtime.local_sessions.codex_live import CodexLive
from newma_workflow.workflow_runtime.local_sessions.replies import Replies
from newma_workflow.workflow_runtime.local_sessions.catalog import executable
from newma_workflow.workflow_runtime.local_sessions.server import create_app
from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore


class Native:
    def __init__(self):
        self.calls = []
        self.loaded = ["native"]
        self.turn_id = "turn-1"
        self.flags = []

    def call(self, method, params):
        self.calls.append((method, params))
        if method == "thread/loaded/list":
            return {"data": self.loaded}
        if method == "thread/read":
            return {"thread": {"id": "native", "status": {"type": "active", "activeFlags": self.flags},
                               "turns": [{"id": self.turn_id, "status": "inProgress"}]}}
        if method == "turn/steer":
            return {"turnId": self.turn_id}
        raise AssertionError(method)


@pytest.fixture
def live(monkeypatch):
    native = Native()
    bridge = CodexLive(Path("/unused"), Path("/unused"))
    @contextmanager
    def connect():
        yield native
    monkeypatch.setattr(bridge, "connect", connect)
    return bridge, native


def test_live_reply_targets_only_original_loaded_turn(live):
    bridge, native = live
    result = bridge.steer("native", "turn-1", "补充", "request-live")
    assert result["turnId"] == "turn-1"
    assert native.calls[-1] == ("turn/steer", {"threadId": "native", "expectedTurnId": "turn-1",
        "input": [{"type": "text", "text": "补充"}], "clientUserMessageId": "request-live"})
    assert {method for method, _ in native.calls} == {"thread/read", "thread/loaded/list", "turn/steer"}


def test_live_question_verifies_current_turn_and_waiting_status(live):
    bridge, native = live
    with pytest.raises(ValueError):
        bridge.verify_question_turn("native", "turn-1", True)
    bridge.verify_question_turn("native", "turn-1", False)
    native.flags = ["waitingOnUserInput"]
    bridge.verify_question_turn("native", "turn-1", True)
    with pytest.raises(ValueError):
        bridge.verify_question_turn("native", "other-turn", True)
    native.loaded = []
    with pytest.raises(ValueError):
        bridge.verify_question_turn("native", "turn-1", True)


def test_live_interrupt_targets_verified_turn_even_when_waiting_for_approval(live):
    bridge, native = live
    native.flags = ["waitingOnApproval"]
    original = native.call
    def call(method, params):
        if method == "turn/interrupt":
            native.calls.append((method, params))
            return {}
        return original(method, params)
    native.call = call
    assert bridge.interrupt("native", "turn-1") == {"turnId": "turn-1", "status": "requested"}
    assert native.calls[-1] == ("turn/interrupt", {"threadId": "native", "turnId": "turn-1"})


@pytest.mark.parametrize("condition", ["unloaded", "turn-changed", "no-turn"])
def test_live_interrupt_never_targets_an_unverified_turn(live, condition):
    bridge, native = live
    if condition == "unloaded": native.loaded = []
    if condition == "turn-changed": native.turn_id = "turn-2"
    if condition == "no-turn":
        original = native.call
        native.call = lambda method, params: ({"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
                                               if method == "thread/read" else original(method, params))
    with pytest.raises(ValueError): bridge.interrupt("native", "turn-1")
    assert not any(method == "turn/interrupt" for method, _ in native.calls)


def test_live_interrupt_capability_is_cleared_when_connection_is_lost(live):
    bridge, native = live
    native.flags = ["waitingOnUserInput", "waitingOnApproval"]
    card = {"tool": "codex", "nativeId": "native", "status": "unknown", "replySupported": False}
    bridge.enrich([card])
    assert card["liveCanInterrupt"] is True and card["liveTurnId"] == "turn-1"
    assert card["status"] == "attention" and card["waitingFor"] == ["approval", "input"]
    native.loaded = []
    bridge.enrich([card])
    assert not card.get("liveCanInterrupt") and "liveTurnId" not in card
    assert card["status"] == "unknown" and "waitingFor" not in card


@pytest.mark.parametrize("waiting", [False, True])
def test_interrupted_live_turn_overrides_stale_disk_status_for_board(live, waiting):
    bridge, native = live
    native.flags = ["waitingOnApproval"] if waiting else []
    card = {"id": "codex:native", "tool": "codex", "nativeId": "native", "title": "合成任务",
            "status": "unknown", "replySupported": False, "lastTurnId": "old", "lastTurnStatus": "completed"}
    store = TaskStore(":memory:")
    try:
        assert bridge.enrich([card])["connected"] is True
        store.sync([card])
        assert store.list()[0]["lane"] == ("review" if waiting else "running")
        original = native.call
        def interrupted(method, params):
            if method == "thread/read":
                return {"thread": {"id": "native", "status": {"type": "idle"},
                                   "turns": [{"id": "old", "status": "completed"},
                                             {"id": "turn-1", "status": "interrupted"}]}}
            return original(method, params)
        native.call = interrupted
        # The persisted history can lag the live server immediately after stop.
        card.update(lastTurnId="old", lastTurnStatus="completed")
        assert bridge.enrich([card])["connected"] is True
        assert (card["lastTurnId"], card["lastTurnStatus"]) == ("turn-1", "interrupted")
        store.sync([card])
        assert store.list()[0]["lane"] == "incomplete"
        task = store.list()[0]
        store.apply([{"id": task["id"], "revision": task["revision"]}], "review", [card])
        store.sync([card])
        assert store.list()[0]["lane"] == "review"  # Explicit user organization wins.
    finally:
        store.close()


@pytest.mark.parametrize("custom_profile", [False, True])
def test_live_interrupt_http_requires_confirmed_current_task_and_turn(live, tmp_path, custom_profile):
    from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
    bridge, native = live
    original = native.call
    def call(method, params):
        if method == "turn/interrupt":
            native.calls.append((method, params)); return {}
        return original(method, params)
    native.call = call
    catalog = Catalog(tmp_path, process_reader=lambda: [], codex_live=bridge,
                      codex_root=tmp_path / "custom-codex" if custom_profile else None)
    card = catalog.card("codex", "native", "合成测试", str(tmp_path), 0)
    card.update(status="running", liveCanInterrupt=True, liveTurnId="turn-1")
    catalog.refresh_session = lambda sid: card if sid == card["id"] else None
    store = TaskStore(":memory:"); store.sync([card]); task = store.list()[0]
    app = create_app(catalog=catalog, task_store=store, enable_replies=True)
    try:
        with TestClient(app) as client:
            url = f"/api/local-sessions/tasks/{task['id']}/codex-live/interrupt"
            body = {"revision": task["revision"], "expectedTurnId": "turn-1", "confirm": True}
            assert client.post(url, json=body).status_code == 401
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            assert client.post(url, json={**body, "confirm": False}).status_code == 403
            assert client.post(url, json={**body, "revision": task["revision"] + 1}).status_code == 409
            assert client.post(url, json={**body, "expectedTurnId": "other-turn"}).status_code == 409
            native.turn_id = "turn-2"
            assert client.post(url, json=body).status_code == 409
            assert not any(method == "turn/interrupt" for method, _ in native.calls)
            native.turn_id = "turn-1"
            response = client.post(url, json=body)
            assert response.status_code == 200
            assert response.json() == {"taskId": task["id"], "sessionId": card["id"], "turnId": "turn-1", "status": "requested"}
            assert [params for method, params in native.calls if method == "turn/interrupt"] == [{"threadId": "native", "turnId": "turn-1"}]
            def disconnected(*_args): raise RuntimeError("synthetic socket disconnect")
            bridge.interrupt = disconnected
            assert client.post(url, json=body).status_code == 503
            store.apply([{"id": task["id"], "revision": task["revision"]}], "archive")
            assert client.post(url, json=body).status_code == 409
    finally:
        store.close()


def test_live_interrupt_is_hidden_and_disabled_when_replies_are_disabled(live, tmp_path):
    from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog
    bridge, _ = live
    catalog = Catalog(tmp_path, process_reader=lambda: [], codex_live=bridge)
    card = catalog.card("codex", "native", "合成测试", str(tmp_path), 0)
    card.update(status="running", liveCanInterrupt=True, liveTurnId="turn-1")
    catalog.refresh = lambda: {"sessions": [card], "providers": [], "processError": False}
    store = TaskStore(":memory:"); store.sync([card]); task = store.list()[0]
    try:
        with TestClient(create_app(catalog=catalog, task_store=store, enable_replies=False)) as client:
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            assert not client.get("/api/local-sessions").json()["sessions"][0].get("liveCanInterrupt")
            response = client.post(f"/api/local-sessions/tasks/{task['id']}/codex-live/interrupt",
                                   json={"revision": task["revision"], "expectedTurnId": "turn-1", "confirm": True})
            assert response.status_code == 403
    finally:
        store.close()


def test_unreadable_loaded_thread_does_not_disable_other_live_threads(live):
    bridge, native = live
    native.loaded = ["missing", "native"]
    call = native.call
    def read(method, params):
        if method == "thread/read" and params["threadId"] == "missing":
            raise ValueError("thread unavailable")
        return call(method, params)
    native.call = read
    cards = [{"tool": "codex", "nativeId": "missing", "active": False, "ownerDetected": True, "status": "unknown", "replySupported": False},
             {"tool": "codex", "nativeId": "native", "active": False, "ownerDetected": True, "status": "unknown", "replySupported": False}]
    for card in cards:
        card["ownerUnverified"] = True
    result = bridge.enrich(cards)
    assert result["connected"] is True
    assert all(not card.get("ownerUnverified") for card in cards)
    assert cards[0]["active"] is True and cards[0]["ownerDetected"] is True
    assert cards[0]["replySupported"] is False and "核验" in cards[0]["replyReason"]
    assert cards[1]["replySupported"] is True and cards[1]["liveTurnId"] == "turn-1"


def test_disconnected_probe_rolls_back_partial_live_metadata(live):
    bridge, native = live
    native.flags = ["waitingOnApproval", "waitingOnUserInput"]
    native.loaded = ["native", "broken"]
    call = native.call
    def read(method, params):
        if method == "thread/read" and params["threadId"] == "broken":
            raise TimeoutError("disconnected")
        return call(method, params)
    native.call = read
    cards = [{"tool": "codex", "nativeId": "native", "active": False, "ownerDetected": True, "status": "unknown", "replySupported": False},
             {"tool": "codex", "nativeId": "broken", "active": False, "ownerDetected": True, "status": "unknown", "replySupported": False}]
    result = bridge.enrich(cards)
    assert result["connected"] is False
    assert cards[0]["active"] is False and cards[0]["status"] == "unknown"
    assert cards[0]["replySupported"] is False and "liveTurnId" not in cards[0] and "replyMode" not in cards[0]
    assert "waitingFor" not in cards[0]


@pytest.mark.parametrize("state,turns,expected", [
    ({"type": "active", "activeFlags": []}, [], "running"),
    ({"type": "active", "activeFlags": ["waitingOnApproval"]}, [], "attention"),
    ({"type": "notLoaded"}, [], "unknown"),
    ({"type": "idle"}, [{"id": "turn-1", "status": "inProgress"}], "unknown"),
    ({"type": "active"}, [{"id": "turn-1", "status": "inProgress"}], "unknown"),
    ({"type": "idle"}, [{"id": "turn-1"}], "unknown"),
])
def test_inconsistent_native_status_does_not_enable_reply(live, state, turns, expected):
    bridge, native = live
    call = native.call
    def read(method, params):
        if method == "thread/read":
            return {"thread": {"id": "native", "status": state, "turns": turns}}
        return call(method, params)
    native.call = read
    card = {"tool": "codex", "nativeId": "native", "status": "running", "replySupported": True,
            "replyMode": "steer", "liveTurnId": "old-turn"}
    assert bridge.enrich([card])["connected"] is True
    assert card["status"] == expected and card["replySupported"] is False
    assert "replyMode" not in card and "liveTurnId" not in card
    if state["type"] == "notLoaded":
        assert not card["active"] and card["ownerUnverified"] and card["ownerDetected"]
    if expected == "attention":
        assert card["waitingFor"] == ["approval"]
        native.loaded = []
        assert bridge.enrich([card])["connected"] is True
        assert card["status"] == "unknown" and "waitingFor" not in card
    else:
        assert "waitingFor" not in card


@pytest.mark.parametrize("disconnected", [False, True])
@pytest.mark.parametrize("mode", ["steer", "live-start"])
def test_missing_live_thread_clears_stale_reply_state(live, disconnected, mode):
    bridge, native = live
    native.loaded = []
    if disconnected:
        def broken(method, params):
            raise TimeoutError("offline")
        native.call = broken
    card = {"tool": "codex", "nativeId": "native", "status": "running", "replySupported": True,
            "replyMode": mode, **({"liveTurnId": "stale-turn"} if mode == "steer" else {})}
    assert bridge.enrich([card])["connected"] is not disconnected
    assert card["status"] == "unknown" and card["replySupported"] is False
    assert not card["active"] and card["ownerUnverified"] and card["ownerDetected"]
    assert "replyMode" not in card and "liveTurnId" not in card


@pytest.mark.parametrize("condition", ["unloaded", "turn-changed", "approval"])
def test_live_reply_refuses_unloaded_stale_and_waiting_turn(live, condition):
    bridge, native = live
    if condition == "unloaded":
        native.loaded = []
    elif condition == "turn-changed":
        native.turn_id = "turn-2"
    else:
        native.flags = ["waitingOnApproval"]
    with pytest.raises(ValueError):
        bridge.steer("native", "turn-1", "补充", "request-live")
    assert not any(method == "turn/steer" for method, _ in native.calls)


def test_idle_thread_offers_explicit_next_turn_without_old_live_identity(live):
    bridge, native = live
    call = native.call
    def read(method, params):
        if method == "thread/read":
            return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": [{"id": "turn-1", "status": "completed"}]}}
        return call(method, params)
    native.call = read
    card = {"tool": "codex", "nativeId": "native", "replySupported": True, "replyMode": "steer", "liveTurnId": "old-turn"}
    assert bridge.enrich([card])["connected"] is True
    assert card["status"] == "idle" and card["replySupported"] is True
    assert card["replyMode"] == "live-start" and "liveTurnId" not in card


def test_live_start_passes_selected_model_without_changing_other_native_settings(live):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append((method, params))
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "turn/start": return {"turn": {"id": "turn-new"}}
        raise AssertionError(method)
    native.call = read
    assert bridge.start("native", "合成", "request-model", model="synthetic/model-b")["turnId"] == "turn-new"
    assert calls[-1] == ("turn/start", {"threadId": "native", "clientUserMessageId": "request-model",
                                       "input": [{"type": "text", "text": "合成"}], "model": "synthetic/model-b"})
    with pytest.raises(ValueError): bridge.start("native", "合成", "request-bad", model="--invalid")
    assert sum(method == "turn/start" for method, _ in calls) == 1


def test_live_model_options_come_from_verified_source_and_exclude_private_metadata(live):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append((method, params))
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "model/list":
            if not params["cursor"]:
                return {"data": [{"model": "model-a", "displayName": "Model A", "hidden": False, "secret": "private-value"},
                                 {"model": "hidden-model", "displayName": "Hidden", "hidden": True}], "nextCursor": "second"}
            return {"data": [{"model": "model-b", "displayName": "Model B", "hidden": False}], "nextCursor": None}
        raise AssertionError(method)
    native.call = read
    options = bridge.model_options("native")
    assert options == [{"id": "model-a", "label": "Model A"}, {"id": "model-b", "label": "Model B"}]
    assert "private-value" not in str(options)
    assert len([1 for method, _ in calls if method == "model/list"]) == 2
    assert calls[-1][0] in {"thread/read", "thread/loaded/list"}


@pytest.mark.parametrize("condition", ["unloaded", "running", "bad-cursor", "missing-cursor"])
def test_live_model_options_refuse_unverified_source_or_incomplete_catalog(live, condition):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append(method)
        if method == "thread/loaded/list": return {"data": [] if condition == "unloaded" else ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "active", "activeFlags": []} if condition == "running" else {"type": "idle"}, "turns": []}}
        if method == "model/list": return {"data": []} if condition == "missing-cursor" else {"data": [], "nextCursor": "repeat"}
        raise AssertionError(method)
    native.call = read
    with pytest.raises(ValueError): bridge.model_options("native")
    if condition in {"unloaded", "running"}: assert "model/list" not in calls


def test_live_model_options_rechecks_source_after_read(live):
    bridge, native = live
    count = 0
    def read(method, params):
        nonlocal count
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read":
            count += 1
            return {"thread": {"id": "native", "status": {"type": "idle"} if count == 1 else {"type": "active", "activeFlags": []}, "turns": []}}
        if method == "model/list": return {"data": [{"model": "model-a", "hidden": False}], "nextCursor": None}
        raise AssertionError(method)
    native.call = read
    with pytest.raises(ValueError): bridge.model_options("native")
    assert count == 2


def test_live_start_targets_loaded_idle_thread_and_preserves_native_settings(live):
    bridge, native = live
    call = native.call
    calls = []
    def read(method, params):
        calls.append((method, params))
        if method == "thread/read":
            return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "turn/start":
            return {"turn": {"id": "turn-new"}}
        return call(method, params)
    native.call = read
    assert bridge.start("native", "合成需求", "request-new")["turnId"] == "turn-new"
    assert calls[-1] == ("turn/start", {"threadId": "native", "clientUserMessageId": "request-new",
                                       "input": [{"type": "text", "text": "合成需求"}]})


@pytest.mark.parametrize("condition", ["unloaded", "running", "waiting", "failed", "not-loaded"])
def test_live_start_refuses_uncertain_or_non_idle_source(live, condition):
    bridge, native = live
    if condition == "unloaded": native.loaded = []
    call = native.call
    def read(method, params):
        if method == "thread/read" and condition in {"failed", "not-loaded"}:
            return {"thread": {"id": "native", "status": {"type": "idle" if condition == "failed" else "notLoaded"},
                               "turns": [{"id": "old", "status": "failed"}] if condition == "failed" else []}}
        if method == "turn/start": pytest.fail("must not start")
        return call(method, params)
    native.call = read
    if condition == "waiting": native.flags = ["waitingOnApproval"]
    with pytest.raises(ValueError): bridge.start("native", "合成需求", "request-new")


def test_live_start_receipt_is_durable_and_duplicate_request_is_not_resent(live, tmp_path):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append((method, params))
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "turn/start": return {"turn": {"id": "turn-new"}}
        raise AssertionError(method)
    native.call = read
    replies = Replies(codex_live=bridge, store_path=tmp_path / "receipts.sqlite3")
    try:
        card = {"id": "codex:native", "nativeId": "native", "tool": "codex", "replyMode": "live-start"}
        receipt = replies.submit(card, tmp_path, "合成需求", "request-live-start")
        deadline = time.monotonic() + 2
        while replies.get(receipt["id"])["status"] == "running" and time.monotonic() < deadline: time.sleep(.01)
        result = replies.get(receipt["id"])
        assert result["status"] == "delivered" and result["turnId"] == "turn-new"
        assert replies.submit(card, tmp_path, "合成需求", "request-live-start")["id"] == receipt["id"]
        sends = [params for method, params in calls if method == "turn/start"]
        assert sends == [{"threadId": "native", "clientUserMessageId": "request-live-start", "input": [{"type": "text", "text": "合成需求"}]}]
    finally:
        replies.store.close()


def test_live_start_lost_response_stays_unconfirmed_without_retry(live, tmp_path):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append(method)
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "turn/start": raise TimeoutError("response lost")
        raise AssertionError(method)
    native.call = read
    replies = Replies(codex_live=bridge, store_path=tmp_path / "receipts.sqlite3")
    try:
        card = {"id": "codex:native", "nativeId": "native", "tool": "codex", "replyMode": "live-start"}
        with pytest.raises(ValueError): replies.submit(card, tmp_path, "合成", "request-model", model="--invalid")
        receipt = replies.submit(card, tmp_path, "合成", "request-lost")
        deadline = time.monotonic() + 2
        while replies.get(receipt["id"])["status"] == "running" and time.monotonic() < deadline: time.sleep(.01)
        assert replies.get(receipt["id"])["status"] == "unconfirmed"
        assert replies.submit(card, tmp_path, "合成", "request-lost")["id"] == receipt["id"]
        with pytest.raises(ValueError, match="未确认"): replies.submit(card, tmp_path, "不同需求", "request-next")
        assert calls.count("turn/start") == 1
    finally:
        replies.store.close()


def test_live_start_http_requires_explicit_mode_and_never_duplicates(live, tmp_path):
    bridge, native = live
    calls = []
    def read(method, params):
        calls.append((method, params))
        if method == "thread/loaded/list": return {"data": ["native"]}
        if method == "thread/read": return {"thread": {"id": "native", "status": {"type": "idle"}, "turns": []}}
        if method == "turn/start": return {"turn": {"id": "turn-new"}}
        raise AssertionError(method)
    native.call = read
    card = {"id": "codex:native", "nativeId": "native", "tool": "codex", "replyMode": "live-start", "replySupported": True}
    class Catalog:
        home = tmp_path
        records = {card["id"]: {"card": card}}
        def refresh(self): return {"sessions": [card], "providers": [], "processError": False}
    store = TaskStore(":memory:")
    replies = Replies(codex_live=bridge, store_path=tmp_path / "receipts.sqlite3")
    app = create_app(catalog=Catalog(), task_store=store, replies=replies, enable_replies=True)
    try:
        with TestClient(app) as client:
            path = "/api/local-sessions/codex:native/replies"
            payload = {"text": "合成需求", "requestId": "request-http-123", "confirm": True, "mode": "live-start"}
            assert client.post(path, json=payload).status_code == 401
            client.headers["X-Local-Session-Token"] = client.get("/api/local-session-connection").json()["token"]
            assert client.post(path, json={**payload, "confirm": False}).status_code == 403
            assert client.post(path, json={**payload, "mode": "resume"}).status_code == 409
            assert client.post(path, json={**payload, "expectedTurnId": "old-turn"}).status_code == 409
            assert client.post(path, json={**payload, "model": "--invalid"}).status_code == 422
            response = client.post(path, json=payload)
            assert response.status_code == 202
            receipt_id = response.json()["id"]
            deadline = time.monotonic() + 2
            while replies.get(receipt_id)["status"] == "running" and time.monotonic() < deadline: time.sleep(.01)
            assert replies.get(receipt_id)["status"] == "delivered"
            assert client.post(path, json=payload).json()["id"] == receipt_id
            assert sum(method == "turn/start" for method, _ in calls) == 1
    finally:
        store.close()
        replies.store.close()


def test_live_receipt_means_delivered_not_completed(live, tmp_path):
    bridge, native = live
    replies = Replies(codex_live=bridge, store_path=tmp_path / "receipts.sqlite3")
    try:
        card = {"id": "codex:native", "nativeId": "native", "tool": "codex", "replyMode": "steer", "liveTurnId": "turn-1"}
        receipt = replies.submit(card, tmp_path, "补充", "request-live")
        deadline = time.monotonic() + 2
        while replies.get(receipt["id"])["status"] == "running" and time.monotonic() < deadline:
            time.sleep(0.01)
        assert replies.get(receipt["id"])["status"] == "delivered"
        assert replies.submit(card, tmp_path, "补充", "request-live")["id"] == receipt["id"]
        assert sum(method == "turn/steer" for method, _ in native.calls) == 1
    finally:
        replies.store.close()


def test_user_cli_installation_precedes_legacy_shell_path(tmp_path, monkeypatch):
    binary = tmp_path / ".npm-global/bin/codex"
    binary.parent.mkdir(parents=True)
    binary.write_text("#!/bin/sh\n")
    binary.chmod(0o700)
    monkeypatch.setattr("shutil.which", lambda _: "/legacy/bin/codex")
    assert executable("codex", tmp_path) == str(binary)
