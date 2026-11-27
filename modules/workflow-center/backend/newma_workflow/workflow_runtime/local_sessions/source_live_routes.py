"""Local board routes for an explicitly configured, externally owned OpenCode service."""
import asyncio
import json
import re
import sqlite3
from pathlib import Path
from typing import Literal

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


def install_source_live_routes(app, source_live, catalog, store, targets, gate, *, file_access=False):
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
                    or card["id"] != "opencode:" + card["nativeId"] or not card.get("cwd")):
                raise HTTPException(409, "原会话身份已变化，请刷新后核验")
            path = Path(card["cwd"])
            if not path.is_absolute() or not any(target.get("workspace") and
                    Path(target["workspace"]).resolve() == path.resolve() for target in targets.values()):
                raise HTTPException(409, "原工程不在已配置的看板执行目录中")
            return card["nativeId"], path.resolve()

    async def invoke(task_id, method, *, revision=None, verify_after=False, include_target=False, **kwargs):
        session, workspace = await asyncio.to_thread(resolve, task_id, revision)
        try:
            result = await getattr(source_live, method)(session, workspace, **kwargs)
            if verify_after and await asyncio.to_thread(resolve, task_id, revision) != (session, workspace):
                raise HTTPException(409, "原会话身份已变化，请刷新后核验")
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
        if source_live and not callable(getattr(source_live, "message_text", None)):
            raise HTTPException(503, "原端正文读取暂不可用")
        result = await invoke(task_id, "message_text", message_id=messageId, text_cursor=cursor, verify_after=True)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get(base + "/tool-detail")
    async def tool_detail(task_id: str, messageId: str = Query(pattern=r"^msg_[A-Za-z0-9_-]{1,250}$"),
                          partId: str = Query(pattern=r"^[A-Za-z0-9_-]{1,200}$"), window: Literal["head", "tail"] = "tail",
                          cursor: str | None = Query(default=None, pattern=r"^[A-Za-z0-9_-]{1,128}$")):
        if source_live and not callable(getattr(source_live, "tool_detail", None)):
            raise HTTPException(503, "原端工具详情暂不可用")
        result = await invoke(task_id, "tool_detail", message_id=messageId, part_id=partId, output_window=window, output_cursor=cursor, verify_after=True)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    @app.get(base + "/events")
    async def changes(task_id: str):
        session, workspace = await asyncio.to_thread(resolve, task_id)
        if not callable(getattr(source_live, "changes", None)):
            raise HTTPException(503, "原端实时状态不可用")
        async def stream():
            queue = asyncio.Queue(maxsize=1)
            async def collect():
                try:
                    async for _ in source_live.changes(session, workspace):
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
                    if current != (session, workspace):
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
        return await invoke(task_id, "send", revision=payload.revision, request_id=payload.requestId,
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
        return await invoke(task_id, "respond_permission", revision=payload.revision,
                            permission_id=permission_id, decision=payload.decision,
                            request_id=payload.requestId, review_token=payload.reviewToken, confirm=True)

    @app.post(base + "/questions/{question_id}")
    async def question(task_id: str, question_id: str, payload: LiveQuestion):
        if not payload.confirm:
            raise HTTPException(403, "请确认原会话的问题操作")
        return await invoke(task_id, "respond_question", revision=payload.revision,
                            question_id=question_id, answers=payload.answers, reject=payload.reject,
                            request_id=payload.requestId, review_token=payload.reviewToken, confirm=True)

    @app.post(base + "/unknown/{operation}/{target_id}/acknowledge")
    async def acknowledge(task_id: str, operation: Literal["permission", "question"], target_id: str, payload: LiveAcknowledgement):
        if not payload.confirm:
            raise HTTPException(403, "请确认已在原端核验，并理解结果仍不确定")
        return await invoke(task_id, "acknowledge_unknown", revision=payload.revision,
                            operation=operation, target_id=target_id, confirm=True)

