"""Local board routes for an explicitly configured, externally owned OpenCode service."""
import asyncio
import json
import re
import sqlite3
from pathlib import Path
from typing import Literal

import httpx
from fastapi import HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from .tasks import BLOCKED_RUNS


class LiveMessage(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    text: str = Field(min_length=1, max_length=16000)
    model: str = Field(default="", max_length=200)
    confirm: bool = False


class LivePermission(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    decision: Literal["once", "reject"]
    reviewToken: str = Field(pattern=r"^[a-f0-9]{64}$")
    confirm: bool = False


class LiveQuestion(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    reviewToken: str = Field(pattern=r"^[a-f0-9]{64}$")
    answers: list[list[str]] = Field(max_length=8)
    reject: bool = False
    confirm: bool = False


class LiveAcknowledgement(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    confirm: bool = False


def source_live_completion_block(view):
    if not isinstance(view, dict):
        return "OpenCode 原会话状态暂不可核验"
    if view.get("permissions") or view.get("pendingQuestions"):
        return "OpenCode 原会话仍在等待审批或回答"
    if view.get("pendingDelivery") or view.get("unconfirmedApprovals") or view.get("unconfirmedQuestions"):
        return "OpenCode 投递或审批回执待核验"
    if view.get("status") in ("busy", "retry"):
        return "OpenCode 原会话仍在执行"
    if (view.get("status") != "idle" or view.get("permissionsAvailable") is not True
            or view.get("permissions") != [] or view.get("pendingQuestions") != 0
            or view.get("pendingDelivery") is not False or view.get("unconfirmedApprovals") != []
            or view.get("unconfirmedQuestions") != []):
        return "OpenCode 原会话状态暂不可核验"
    return ""


def install_source_live_routes(app, source_live, catalog, store, targets, gate, *, file_access=False):
    write_lock = asyncio.Lock()

    def configured_workspace(card):
        path = Path(card.get("cwd") or "")
        if path.is_absolute():
            workspace = path.resolve()
            if any(target.get("workspace") and Path(target["workspace"]).resolve() == workspace for target in targets.values()):
                return workspace

    def bind(card, workspace):
        try:
            live = source_live.bind_store() if hasattr(source_live, "bind_store") else source_live
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "原会话或回执暂不可用，请核验后重试读取") from None
        scope, native_id = card.get("storeScope"), card.get("nativeId")
        if not isinstance(native_id, str) or not native_id:
            raise HTTPException(409, "原会话身份已变化，请刷新后核验")
        if scope is not None:
            if (not re.fullmatch(r"[a-f0-9]{64}", scope) or card["id"] != f"opencode:store-{scope}:{native_id}"
                    or scope != getattr(live, "store_scope", None)):
                raise HTTPException(409, "原 OpenCode 服务与当前卡片的数据目录不匹配")
        elif card["id"] != "opencode:" + native_id or getattr(live, "store_scope", None):
            raise HTTPException(409, "原会话来源未核验")
        return native_id, workspace, live

    def completion_binding(task, card, snapshot):
        if not (source_live and task.get("source") == "session" and task.get("tool") == "opencode"
                and not task.get("nativeSource")):
            return None
        if not card or card.get("tool") != "opencode":
            raise HTTPException(409, "OpenCode 原会话状态暂不可核验")
        workspace = configured_workspace(card)
        if workspace is None:
            return None
        if any(p.get("error") for p in snapshot.get("providers", []) if p.get("id") == "opencode"):
            raise HTTPException(409, "OpenCode 原会话状态暂不可核验")
        return (*bind(card, workspace), card.get("storeScope"))

    def resolve(task_id, revision=None):
        if not source_live:
            raise HTTPException(403, "当前服务未配置原 OpenCode 连接")
        with gate:
            task = store.get(task_id)
            if (not task or task.get("source") != "session" or task.get("tool") != "opencode"
                    or task.get("disposition") != "active" or task.get("nativeSource")
                    or (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS):
                raise HTTPException(409, "当前卡片不可连接原 OpenCode 会话")
            if revision is not None and task["revision"] != revision:
                raise HTTPException(409, "卡片已变化，请刷新后重新确认")
            snapshot = catalog.refresh()
            if snapshot.get("processError") or any(p.get("error") for p in snapshot.get("providers", []) if p.get("id") == "opencode"):
                raise HTTPException(409, "原会话状态暂不可核验")
            card = next((row for row in snapshot["sessions"] if row.get("id") == task.get("sessionId")), None)
            if (not card or card.get("tool") != "opencode" or not isinstance(card.get("nativeId"), str)
                    or not card.get("cwd")):
                raise HTTPException(409, "原会话身份已变化，请刷新后核验")
            workspace = configured_workspace(card)
            if workspace is None:
                raise HTTPException(409, "原工程不在已配置的看板执行目录中")
            return bind(card, workspace)

    async def completion_block(binding):
        session, workspace, live, _ = binding
        try:
            if not callable(getattr(live, "view", None)):
                return "当前连接无法核验 OpenCode 实时状态"
            if hasattr(live, "legacy_pending") and await asyncio.to_thread(live.legacy_pending, session, workspace):
                return "旧版 OpenCode 投递回执待核验"
            return source_live_completion_block(await live.view(session, workspace))
        except (ValueError, OSError, sqlite3.Error, httpx.HTTPError):
            return "OpenCode 原会话或回执暂不可核验"

    async def modify(task_id, method, **kwargs):
        async with write_lock:
            return await invoke(task_id, method, **kwargs)

    async def invoke(task_id, method, *, revision=None, verify_after=False, include_target=False, **kwargs):
        session, workspace, live = await asyncio.to_thread(resolve, task_id, revision)
        try:
            if not callable(getattr(live, method, None)):
                raise HTTPException(503, "当前原端连接不支持此操作")
            legacy_pending = False
            if method in {"view", "send", "respond_permission", "respond_question"} and hasattr(live, "legacy_pending"):
                legacy_pending = await asyncio.to_thread(live.legacy_pending, session, workspace)
                if legacy_pending and revision is not None:
                    raise HTTPException(409, "旧版存在来源未确定的操作回执，请在原端核验，暂不能继续投递")
            result = await getattr(live, method)(session, workspace, **kwargs)
            if verify_after and await asyncio.to_thread(resolve, task_id, revision) != (session, workspace, live):
                raise HTTPException(409, "原会话身份已变化，请刷新后核验")
            if "sessionId" in result and getattr(live, "store_scope", None):
                result = {**result, "storeScope": live.store_scope}
            if legacy_pending:
                result = {**result, "legacyReviewToken": legacy_pending, "pendingDelivery": True}
            if include_target:
                target_id = next((key for key, target in targets.items() if target.get("workspace")
                                  and Path(target["workspace"]).resolve() == workspace), None) if file_access else None
                result = {**result, "fileTargetId": target_id}
            return result
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "原会话或回执暂不可用，请核验后重试读取") from None

    base = "/api/local-sessions/tasks/{task_id}/source-live"

    @app.get(base)
    async def view(task_id: str):
        return await invoke(task_id, "view", include_target=True)

    @app.get(base + "/models")
    async def models(task_id: str):
        return await invoke(task_id, "models")

    @app.get(base + "/history")
    async def history(task_id: str, cursor: str = Query(pattern=r"^[A-Za-z0-9_-]{1,128}$")):
        return await invoke(task_id, "history", token=cursor, verify_after=True)

    @app.get(base + "/message-text")
    async def message_text(task_id: str, messageId: str = Query(pattern=r"^msg_[A-Za-z0-9_-]{1,250}$"),
                           cursor: str | None = Query(default=None, pattern=r"^[A-Za-z0-9_-]{1,128}$")):
        result = await invoke(task_id, "message_text", message_id=messageId, text_cursor=cursor, verify_after=True)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get(base + "/tool-detail")
    async def tool_detail(task_id: str, messageId: str = Query(pattern=r"^msg_[A-Za-z0-9_-]{1,250}$"),
                          partId: str = Query(pattern=r"^[A-Za-z0-9_-]{1,200}$"), window: Literal["head", "tail"] = "tail",
                          cursor: str | None = Query(default=None, pattern=r"^[A-Za-z0-9_-]{1,128}$")):
        result = await invoke(task_id, "tool_detail", message_id=messageId, part_id=partId, output_window=window, output_cursor=cursor, verify_after=True)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get(base + "/events")
    async def changes(task_id: str):
        session, workspace, live = await asyncio.to_thread(resolve, task_id)
        if not callable(getattr(live, "changes", None)):
            raise HTTPException(503, "原端实时状态不可用")
        async def stream():
            queue = asyncio.Queue(maxsize=1)
            async def collect():
                try:
                    async for _ in live.changes(session, workspace):
                        if queue.full(): queue.get_nowait()
                        queue.put_nowait(True)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass
                await queue.put(False)
            worker = asyncio.create_task(collect())
            try:
                while True:
                    try:
                        changed = await asyncio.wait_for(queue.get(), timeout=10)
                    except TimeoutError:
                        changed = None
                    try:
                        current = await asyncio.to_thread(resolve, task_id)
                    except HTTPException:
                        break
                    if current != (session, workspace, live):
                        break
                    if changed is False:
                        break
                    if changed is None:
                        yield ": keepalive\n\n"
                    else:
                        yield "event: change\ndata: " + json.dumps({"taskId": task_id}) + "\n\n"
                        await asyncio.sleep(1)
            finally:
                worker.cancel()
                await asyncio.gather(worker, return_exceptions=True)
        return StreamingResponse(stream(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"})

    @app.post(base + "/messages")
    async def send(task_id: str, payload: LiveMessage):
        if not payload.confirm:
            raise HTTPException(403, "请确认发送到所选原会话")
        return await modify(task_id, "send", revision=payload.revision, request_id=payload.requestId,
                            text=payload.text, model=payload.model, confirm=True)

    @app.get(base + "/messages/{request_id}")
    async def reconcile(task_id: str, request_id: str):
        if not re.fullmatch(r"[a-zA-Z0-9-]{8,100}", request_id):
            raise HTTPException(422, "请求身份无效")
        return await invoke(task_id, "reconcile_send", request_id=request_id)

    @app.post(base + "/permissions/{permission_id}")
    async def permission(task_id: str, permission_id: str, payload: LivePermission):
        if not payload.confirm:
            raise HTTPException(403, "请确认原会话的本次审批")
        return await modify(task_id, "respond_permission", revision=payload.revision,
                            permission_id=permission_id, decision=payload.decision,
                            request_id=payload.requestId, review_token=payload.reviewToken, confirm=True)

    @app.post(base + "/questions/{question_id}")
    async def question(task_id: str, question_id: str, payload: LiveQuestion):
        if not payload.confirm:
            raise HTTPException(403, "请确认原会话的问题操作")
        return await modify(task_id, "respond_question", revision=payload.revision,
                            question_id=question_id, answers=payload.answers, reject=payload.reject,
                            request_id=payload.requestId, review_token=payload.reviewToken, confirm=True)

    @app.post(base + "/unknown/{operation}/{target_id}/acknowledge")
    async def acknowledge(task_id: str, operation: Literal["permission", "question", "legacy"], target_id: str, payload: LiveAcknowledgement):
        if not payload.confirm:
            raise HTTPException(403, "请确认已在原端核验，并理解结果仍不确定")
        if operation == "legacy":
            if not re.fullmatch(r"[a-f0-9]{64}", target_id):
                raise HTTPException(409, "旧版回执身份不可核验")
            return await modify(task_id, "acknowledge_legacy", revision=payload.revision,
                                target_id=target_id, confirm=True)
        return await modify(task_id, "acknowledge_unknown", revision=payload.revision,
                            operation=operation, target_id=target_id, confirm=True)

    return write_lock, completion_binding, completion_block

