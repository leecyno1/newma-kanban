"""Attach to an explicitly configured existing Codex app-server, never resume it.

Only official read methods, turn/start, turn/steer and turn/interrupt are used. Approval requests remain
with the original client. No model, permissions, sandbox or cwd overrides.
"""
from __future__ import annotations

import json
import os
import stat
import time
from contextlib import contextmanager
from pathlib import Path
from .models import valid_model


class CodexLive:
    def __init__(self, socket_path: Path, codex_home: Path):
        self.socket_path = socket_path
        self.codex_home = codex_home.resolve()

    @contextmanager
    def connect(self):
        from websockets.sync.client import unix_connect
        info = self.socket_path.stat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
            raise ValueError("Codex 接口不是当前用户持有的本地套接字")
        with unix_connect(str(self.socket_path), compression=None, open_timeout=3, close_timeout=1,
                          max_size=16 * 1024 * 1024) as ws:
            rpc = Rpc(ws)
            result = rpc.call("initialize", {"clientInfo": {
                "name": "newma_desk_local_sessions", "title": "Desk Local Sessions", "version": "0.4.0"}})
            if not result.get("codexHome") or Path(result["codexHome"]).resolve() != self.codex_home:
                raise ValueError("Codex 运行端与看板的用户数据目录不匹配")
            ws.send(json.dumps({"method": "initialized"}))
            yield rpc

    @staticmethod
    def loaded(rpc):
        ids, cursor = set(), None
        seen = set()
        for _ in range(20):
            result = rpc.call("thread/loaded/list", {"limit": 100, "cursor": cursor})
            if not isinstance(result, dict) or not isinstance(result.get("data"), list) or any(not isinstance(item, str) for item in result["data"]):
                raise ValueError("Codex 原会话列表暂不可核验")
            ids.update(result["data"])
            cursor = result.get("nextCursor")
            if cursor is None or cursor == "":
                return ids
            if not isinstance(cursor, str) or cursor in seen:
                raise ValueError("Codex 原会话列表位置无效，请刷新")
            seen.add(cursor)
        raise ValueError("Codex 原会话列表未读全，请刷新")

    @staticmethod
    def read(rpc, sid):
        thread = rpc.call("thread/read", {"threadId": sid, "includeTurns": True}).get("thread", {})
        if thread.get("id") != sid:
            raise ValueError("Codex 未确认所选原会话身份")
        return thread

    @staticmethod
    def active_turn(thread):
        state, turns = thread.get("status"), thread.get("turns")
        if (not isinstance(state, dict) or state.get("type") not in ("active", "idle", "systemError", "notLoaded")
                or not isinstance(turns, list) or any(not isinstance(turn, dict)
                    or turn.get("status") not in ("inProgress", "completed", "failed", "interrupted") for turn in turns)):
            raise ValueError("原会话状态暂不可核验")
        flags = state.get("activeFlags") if state["type"] == "active" else []
        if not isinstance(flags, list) or any(flag not in ("waitingOnApproval", "waitingOnUserInput") for flag in flags):
            raise ValueError("原会话状态暂不可核验")
        active = [turn for turn in turns if turn.get("status") == "inProgress"]
        if (len(active) > 1 or (active and (state["type"] != "active"
                or not isinstance(active[0].get("id"), str) or not active[0]["id"]))):
            raise ValueError("原会话轮次暂不可核验")
        return active[0] if active else None

    def enrich(self, cards):
        originals = [(card, card.copy()) for card in cards if card.get("tool") == "codex"]
        try:
            with self.connect() as rpc:
                loaded = self.loaded(rpc)
                unreadable = 0
                for card in cards:
                    if card["tool"] != "codex":
                        continue
                    card.pop("liveCanInterrupt", None)
                    was_waiting = card.pop("waitingFor", None)
                    if card["nativeId"] not in loaded:
                        if was_waiting or card.get("replyMode") in {"steer", "live-start"} or card.get("liveTurnId"):
                            card.pop("replyMode", None); card.pop("liveTurnId", None)
                            card.update(active=False, ownerDetected=True, ownerUnverified=True, status="unknown", replySupported=False,
                                        statusReason="原运行端未返回该会话，状态待核验",
                                        replyReason="原会话状态暂不可核验，请刷新后重试")
                        continue
                    card.pop("ownerUnverified", None)
                    try:
                        thread = self.read(rpc, card["nativeId"])
                        turn = self.active_turn(thread)
                    except ValueError:
                        unreadable += 1
                        card.pop("replyMode", None); card.pop("liveTurnId", None)
                        card.update(active=True, ownerDetected=True, status="unknown", replySupported=False,
                                    statusReason="原会话状态暂不可核验", replyReason="原会话状态暂不可核验，请刷新后重试")
                        continue
                    state = thread.get("status", {})
                    flags = state["activeFlags"] if state["type"] == "active" else []
                    waiting = [kind for flag, kind in (("waitingOnApproval", "approval"), ("waitingOnUserInput", "input"))
                               if flag in flags]
                    if waiting:
                        card["waitingFor"] = waiting
                    card.update(active=True, ownerDetected=True)
                    card.pop("replyMode", None); card.pop("liveTurnId", None)
                    if turn:
                        card.update(lastTurnId=turn["id"], lastTurnStatus="inProgress")
                        card.update(status="attention" if waiting else "running", liveTurnId=turn["id"], liveCanInterrupt=True,
                                    statusReason="原会话等待审批/输入，请在原工具处理" if waiting else "已连接 Codex 原运行端，可补充当前轮次",
                                    replySupported=not waiting, replyMode="steer",
                                    replyReason="审批仍由原工具处理" if waiting else "")
                    elif state["type"] == "active":
                        card.update(status="attention" if waiting else "running", replySupported=False,
                                    statusReason="原会话等待审批/输入，请在原工具处理" if waiting else "原会话活动中，当前轮次暂不可核验",
                                    replyReason="当前轮次暂不可核验，请刷新后重试")
                    elif state["type"] == "notLoaded":
                        card.update(active=False, ownerUnverified=True, status="unknown", replySupported=False,
                                    statusReason="原会话已不在运行端中，请刷新后核验", replyReason="原会话当前不可核验")
                    else:
                        # The live server can report the finished turn before its
                        # persisted history is updated. Only trust an identified
                        # last turn from a verified, idle thread.
                        last = thread["turns"][-1] if state["type"] == "idle" and thread["turns"] else None
                        if last and isinstance(last.get("id"), str) and last["id"]:
                            card.update(lastTurnId=last["id"], lastTurnStatus=last["status"])
                        failed = state.get("type") == "systemError" or any(t.get("status") == "failed" for t in thread.get("turns", [])[-1:])
                        card.update(status="attention" if failed else "idle", replySupported=not failed,
                                    statusReason="原运行端报告失败，请在原工具查看错误" if failed else "原运行端当前空闲；不代表整个任务完成",
                                    replyReason="原运行端报告失败，请先在原工具核验" if failed else "")
                        if not failed:
                            card["replyMode"] = "live-start"
            return {"connected": True, "reason": (f"{unreadable} 个已加载会话暂不可核验；" if unreadable else "") + "只连接已加载会话；不恢复或启动其他会话"}
        except Exception:
            # A disconnected probe cannot publish partially observed live state.
            for card, original in originals:
                card.clear(); card.update(original)
                card.pop("liveCanInterrupt", None)
                was_waiting = card.pop("waitingFor", None)
                if was_waiting or card.get("replyMode") in {"steer", "live-start"} or card.get("liveTurnId"):
                    card.pop("replyMode", None); card.pop("liveTurnId", None)
                    card.update(active=False, ownerDetected=True, ownerUnverified=True, status="unknown", replySupported=False,
                                statusReason="Codex 原运行端连接失效，状态待核验",
                                replyReason="Codex 原运行端连接失效，请刷新后核验")
            return {"connected": False, "reason": "Codex 本地接口不可用或目录不匹配；不会自动启动替代服务"}

    def steer(self, sid, expected_turn, text, request_id):
        with self.connect() as rpc:
            if sid not in self.loaded(rpc):
                raise ValueError("该会话不在所连接的 Codex 运行端中，不会尝试恢复")
            thread = self.read(rpc, sid)
            turn = self.active_turn(thread)
            if not turn or turn["id"] != expected_turn:
                raise ValueError("原轮次已变化；消息未发送，请刷新后确认")
            if any(flag in thread.get("status", {}).get("activeFlags", []) for flag in ("waitingOnApproval", "waitingOnUserInput")):
                raise ValueError("原会话正在等待审批/输入，请在原工具处理")
            result = rpc.call("turn/steer", {"threadId": sid, "expectedTurnId": expected_turn,
                "input": [{"type": "text", "text": text}], "clientUserMessageId": request_id})
            if result.get("turnId") != expected_turn:
                raise ValueError("原运行端未确认目标轮次，请核对原会话；不会重发")
            return {"turnId": expected_turn, "note": "原运行端已接收补充消息；不代表本轮已完成。结果请看原会话记录。"}

    def interrupt(self, sid, expected_turn):
        with self.connect() as rpc:
            if sid not in self.loaded(rpc):
                raise ValueError("该会话不在所连接的 Codex 运行端中")
            turn = self.active_turn(self.read(rpc, sid))
            if not turn or turn["id"] != expected_turn:
                raise ValueError("原轮次已变化，请刷新后重新确认")
            result = rpc.call("turn/interrupt", {"threadId": sid, "turnId": expected_turn})
            if result != {}:
                raise ValueError("原运行端未确认停止请求，请核验")
            return {"turnId": expected_turn, "status": "requested"}

    def verify_approval_turn(self, sid, expected_turn):
        with self.connect() as rpc:
            if sid not in self.loaded(rpc):
                raise ValueError("原会话未加载")
            thread = self.read(rpc, sid)
            turn = self.active_turn(thread)
            if (not turn or turn['id'] != expected_turn or
                    'waitingOnApproval' not in thread.get('status', {}).get('activeFlags', [])):
                raise ValueError("原会话审批状态已变化，请在原端核验")

    def verify_question_turn(self, sid, expected_turn, blocking):
        with self.connect() as rpc:
            if sid not in self.loaded(rpc):
                raise ValueError("原会话未加载")
            thread = self.read(rpc, sid)
            turn = self.active_turn(thread)
            if (not turn or turn['id'] != expected_turn or
                    blocking and 'waitingOnUserInput' not in thread.get('status', {}).get('activeFlags', [])):
                raise ValueError("原会话提问状态已变化，请在原端核验")

    def _idle_thread(self, rpc, sid):
        if sid not in self.loaded(rpc):
            raise ValueError("该会话不在所连接的 Codex 运行端中，不会尝试恢复")
        thread = self.read(rpc, sid)
        turn = self.active_turn(thread)
        if (thread["status"]["type"] != "idle" or turn
                or any(item.get("status") == "failed" for item in thread["turns"][-1:])):
            raise ValueError("原会话尚未确认空闲或上轮失败，请在原工具核验")
        return thread

    def model_options(self, sid):
        with self.connect() as rpc:
            self._idle_thread(rpc, sid)
            models, names, seen, cursor = [], set(), set(), None
            for _ in range(10):
                result = rpc.call("model/list", {"limit": 100, "includeHidden": False, "cursor": cursor})
                if (not isinstance(result, dict) or "nextCursor" not in result or not isinstance(result.get("data"), list)
                        or len(result["data"]) > 100 or any(not isinstance(item, dict) for item in result["data"])):
                    raise ValueError("原端模型目录不可核验")
                for item in result["data"]:
                    name, label = item.get("model"), item.get("displayName")
                    if item.get("hidden") is not False or not valid_model(name) or name in names:
                        continue
                    names.add(name)
                    label = label.strip() if isinstance(label, str) else ""
                    if not label or len(label) > 160 or any(ord(char) < 32 for char in label):
                        label = name
                    models.append({"id": name, "label": label})
                cursor = result.get("nextCursor")
                if cursor is None or cursor == "":
                    self._idle_thread(rpc, sid)
                    return models
                if not isinstance(cursor, str) or cursor in seen:
                    raise ValueError("原端模型目录位置不可核验")
                seen.add(cursor)
            raise ValueError("原端模型目录未读全")

    def start(self, sid, text, request_id, *, model=None):
        if model and not valid_model(model):
            raise ValueError("模型标识无效，消息未发送")
        with self.connect() as rpc:
            self._idle_thread(rpc, sid)
            result = rpc.call("turn/start", {"threadId": sid, "clientUserMessageId": request_id,
                "input": [{"type": "text", "text": text}], **({"model": model} if model else {})})
            turn_result = result.get("turn") if isinstance(result, dict) else None
            turn_id = turn_result.get("id") if isinstance(turn_result, dict) else None
            if not isinstance(turn_id, str) or not turn_id:
                raise ValueError("原运行端未确认目标轮次，请核对原会话；不会重发")
            return {"turnId": turn_id, "note": "原运行端已接收新一轮；审批与提问仍需在原窗口处理，结果以原会话为准。"}


class Rpc:
    def __init__(self, ws):
        self.ws = ws
        self.sequence = 0

    def call(self, method, params):
        self.sequence += 1
        request_id = self.sequence
        self.ws.send(json.dumps({"id": request_id, "method": method, "params": params}))
        deadline = time.monotonic() + 5
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("Codex 接口响应未确认")
            row = json.loads(self.ws.recv(timeout=remaining))
            if row.get("id") != request_id or "method" in row:
                continue  # Do not answer any approval/tool requests on this observer connection.
            if "error" in row:
                raise ValueError("Codex 拒绝了本次请求，请检查原会话状态；不会自动重发")
            return row["result"]
