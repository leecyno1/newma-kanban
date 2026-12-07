from __future__ import annotations

import asyncio
import json
import secrets
import threading
import time
import sqlite3
import subprocess
from contextlib import aclosing, asynccontextmanager
from datetime import date
from pathlib import Path
from typing import Annotated, Literal

from fastapi import FastAPI, HTTPException, Request, Query
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, StreamingResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StrictBool, field_validator

from .catalog import Catalog
from .transcripts import HistoryChanged
from .replies import Replies
from .tasks import BLOCKED_RUNS, TaskStore, managed, file_restore_blocked
from .models import ModelChoices, MODEL_ID
from .updates import BoardUpdates
from .board_snapshot import compact_board
from .runs import BoardRuns
from .attachments import AttachmentStore, MAX_FILE_BYTES
from .project_files import ProjectFileConflict, ProjectFileUnconfirmed, ProjectFiles
from .project_changes import ProjectChanges
from .project_history import ProjectHistory
from .project_commits import ProjectCommits
from .history import search_history, search_board_history
from .conversation_export import export_history_page
from .terminal_routes import install_terminal_routes
from .agent_terminal_routes import AgentTerminals, install_agent_terminal_routes
from .language_routes import install_language_routes
from .source_live_routes import install_source_live_routes
from .codex_watch import install_codex_watch


class TaskInput(BaseModel):
    id: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    title: str = Field(min_length=1, max_length=240)
    description: str = Field(default="", max_length=16000)
    project: str = Field(default="", max_length=500)
    tool: Literal["codex", "claude", "hermes", "qwen", "qoder", "opencode", "openclaw"] = "codex"
    model: str = Field(default="", max_length=200)


class TaskTarget(BaseModel):
    id: str = Field(min_length=1, max_length=100)
    revision: int = Field(ge=1)


class TaskChange(BaseModel):
    targets: list[TaskTarget] = Field(min_length=1, max_length=1500)
    action: Literal["archive", "trash", "restore", "todo", "incomplete", "review", "done"]


class TaskEdit(TaskInput):
    revision: int = Field(ge=1)


class TaskPriority(BaseModel):
    model_config = {"extra": "forbid"}
    important: StrictBool | None
    urgent: StrictBool | None
    complexity: Literal["simple", "complex"] | None
    reason: str | None = Field(default=None, max_length=240, strict=True)
    reviewOn: str | None = Field(default=None, pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$", strict=True)

    @field_validator("reviewOn")
    @classmethod
    def validate_review_date(cls, value):
        if value is not None:
            date.fromisoformat(value)
        return value


class TaskPriorityEdit(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1, strict=True)
    priorityRevision: int | None = Field(default=None, ge=0, strict=True)
    expectedWork: str | None = Field(default=None, strict=True)
    priority: TaskPriority | None


class ReviewUncommitted(BaseModel):
    model_config = {"extra": "forbid"}
    type: Literal["uncommittedChanges"]


class ReviewBranch(BaseModel):
    model_config = {"extra": "forbid"}
    type: Literal["baseBranch"]
    branch: str = Field(min_length=1, max_length=200, pattern=r"^[^\s\x00-\x1f-][^\s\x00-\x1f]*$")


class ReviewCommit(BaseModel):
    model_config = {"extra": "forbid"}
    type: Literal["commit"]
    sha: str = Field(pattern=r"^[a-fA-F0-9]{7,64}$")


class ReviewCustom(BaseModel):
    model_config = {"extra": "forbid"}
    type: Literal["custom"]
    instructions: str = Field(min_length=1, max_length=8000, pattern=r"\S")


class RunInput(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    revision: int = Field(ge=1)
    targetId: str = Field(min_length=1, max_length=100)
    adapter: str = Field(min_length=1, max_length=100)
    model: str = Field(default="", max_length=128)
    effort: str | None = Field(default=None, min_length=1, max_length=40)
    variant: str | None = Field(default=None, min_length=1, max_length=100)
    text: str = Field(default="", max_length=16000)
    attachmentIds: list[str] = Field(default_factory=list, max_length=8)
    mcpServers: list[str] = Field(default_factory=list, max_length=16)
    skillIds: list[Annotated[str, Field(min_length=1, max_length=4096)]] = Field(default_factory=list, max_length=8)
    commandId: str | None = Field(default=None, min_length=1, max_length=200)
    nativeAgentId: str | None = Field(default=None, min_length=1, max_length=200)
    requestPermissions: bool = Field(default=False, strict=True)
    webTools: bool = Field(default=False, strict=True)
    webSearch: Literal["disabled", "cached", "live"] | None = None
    mode: Literal["read", "plan", "edit"] = "read"
    operation: Literal["compact", "review"] | None = None
    reviewTarget: Annotated[ReviewUncommitted | ReviewBranch | ReviewCommit | ReviewCustom, Field(discriminator="type")] | None = None
    confirm: bool = False


class BackgroundTerminalStop(BaseModel):
    itemId: str = Field(min_length=1, max_length=512)
    processId: str = Field(min_length=1, max_length=512)
    cursor: str | None = Field(default=None, min_length=1, max_length=4096)
    confirm: bool = False


class RunCancel(BaseModel):
    confirm: bool = False


class SubtaskStop(RunCancel):
    itemId: str | None = Field(default=None, min_length=1, max_length=512)
    subtaskRunId: str | None = Field(default=None, min_length=1, max_length=512)


class FileCheckpointRestoreInput(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    previewToken: str = Field(pattern=r"^[a-fA-F0-9-]{36}$")
    revision: int = Field(ge=1)
    confirm: bool = False


class TargetRefreshInput(BaseModel):
    model_config = {"extra": "forbid"}
    confirm: bool = False


class NativeRevertInput(FileCheckpointRestoreInput):
    action: Literal["undo", "redo"]


class BranchInput(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    confirm: bool = False


class CheckpointBranchInput(BranchInput):
    position: Literal["before", "after"]


class SourceBranchInput(CheckpointBranchInput):
    messageId: str = Field(pattern=r"^(line|codex):[0-9]+$", max_length=160)


class ProjectFileInput(BaseModel):
    model_config = {"extra": "forbid"}
    targetId: str = Field(min_length=1, max_length=100)
    path: str = Field(min_length=1, max_length=1000)
    modified: str = Field(min_length=1, max_length=100)


class ProjectDocumentInput(ProjectFileInput):
    text: str = Field(max_length=2 * 1024 * 1024)
    confirm: bool = False


class ProjectIndexInput(BaseModel):
    model_config = {"extra": "forbid"}
    targetId: str = Field(min_length=1, max_length=100)
    path: str = Field(min_length=1, max_length=1000)
    action: Literal["stage", "unstage"]
    expectedDiff: str = Field(min_length=1, max_length=500_000)
    confirm: bool = False


class ProjectCommitInput(BaseModel):
    model_config = {"extra": "forbid"}
    targetId: str = Field(min_length=1, max_length=100)
    expectedHead: str | None = Field(pattern=r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
    expectedTree: str = Field(pattern=r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")
    expectedBranch: str = Field(min_length=1, max_length=1000, pattern=r"^refs/heads/")
    message: str = Field(min_length=1, max_length=8000)
    confirm: bool = False


class ProjectFileCreate(BaseModel):
    model_config = {"extra": "forbid"}
    targetId: str = Field(min_length=1, max_length=100)
    path: str = Field(min_length=1, max_length=1000)
    confirm: bool = False


class ProjectFileRename(ProjectFileInput):
    destination: str = Field(min_length=1, max_length=1000)
    confirm: bool = False


class ApprovalDiffSearch(BaseModel):
    query: str = Field(min_length=1, max_length=200)
    start: int = Field(ge=0)


class RunApproval(BaseModel):
    model_config = {"extra": "forbid"}
    decision: Literal["accept", "decline", "allow-turn-network", "allow-turn-permissions", "accept-session", "cancel"]
    confirm: bool = False
    retry: bool = False


class RunMessage(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    expectedTurnId: str = Field(min_length=1, max_length=200)
    text: str = Field(default="", max_length=16000)
    attachmentIds: list[str] = Field(default_factory=list, max_length=8)
    confirm: bool = False


class ChildRunMessage(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    expectedTurnId: str = Field(min_length=1, max_length=200)
    itemId: str = Field(min_length=1, max_length=512)
    text: str = Field(min_length=1, max_length=16000, pattern=r"\S")
    confirm: bool = False


class ChildInputReview(BaseModel):
    model_config = {"extra": "forbid"}
    itemId: str = Field(min_length=1, max_length=512)
    note: str = Field(min_length=1, max_length=500, pattern=r"\S")
    confirm: bool = False


class MissingChildInputReview(ChildRunMessage):
    note: str = Field(min_length=1, max_length=500, pattern=r"\S")


class RunQuestion(BaseModel):
    model_config = {"extra": "forbid"}
    answers: list[list[str]] = Field(default_factory=list, max_length=32)
    reject: bool = False
    confirm: bool = False
    retry: bool = False


class ReplyInput(BaseModel):
    text: str = Field(min_length=1, max_length=16000)
    requestId: str = Field(min_length=8, max_length=100)
    confirm: bool = False
    mode: Literal["resume", "steer", "live-start"] = "resume"
    expectedTurnId: str | None = Field(default=None, max_length=200)
    model: str | None = Field(default=None, pattern=MODEL_ID.pattern, max_length=160)


class CodexLiveInterrupt(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    expectedTurnId: str = Field(min_length=1, max_length=200)
    confirm: bool = False


class ReplyReview(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str | None = Field(default=None, min_length=1, max_length=100)
    receiptId: str | None = Field(default=None, min_length=1, max_length=100)
    note: str = Field(min_length=1, max_length=500, pattern=r"\S")
    confirm: bool = False


class MissingReplyReview(BaseModel):
    model_config = {"extra": "forbid"}
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    text: str = Field(min_length=1, max_length=16000, pattern=r"\S")
    model: str = Field(default="", max_length=160)
    note: str = Field(min_length=1, max_length=500, pattern=r"\S")
    confirm: bool = False


def create_app(frontend_dist: Path | None = None, *, catalog=None, replies=None, enable_replies=False,
               task_store=None, run_gateway=None, run_targets=None, run_adapters=None, attachment_root=None, terminal_manager=None, language_manager=None, native_adoptions=None, source_live=None, refresh_native_targets=None,
               allow_native_terminal_access=False):
    catalog = catalog or Catalog()
    replies = replies or Replies()
    task_store = task_store or TaskStore()
    attachments = AttachmentStore(attachment_root) if attachment_root else None
    profile = getattr(catalog, "codex_profile", None)
    codex_profile = "profile-" + profile if profile else "default"
    if native_adoptions and (native_adoptions.store is not task_store or native_adoptions.catalog is not catalog or native_adoptions.replies is not replies):
        raise ValueError("原会话接入必须共用看板的任务库、会话目录及投递实例")
    runs = BoardRuns(task_store, run_gateway, run_targets or {}, run_adapters or [], attachments=attachments,
        source_validator=native_adoptions.validate_run if native_adoptions else None, codex_profile=codex_profile) if run_gateway else None
    project_files = ProjectFiles(run_targets, attachments) if runs and attachments and any(t.get("workspace") for t in (run_targets or {}).values()) else None
    project_changes = ProjectChanges(project_files) if project_files else None
    project_history = ProjectHistory(project_changes) if project_changes else None
    project_commits = ProjectCommits(project_changes) if project_changes else None

    @asynccontextmanager
    async def lifespan(_app):
        try:
            restore_terminals = getattr(terminal_manager, "restore", None)
            if restore_terminals:
                await restore_terminals()
            if runs:
                await runs.recover()
            yield
        finally:
            if source_live:
                close_live = getattr(source_live, "close", None)
                if close_live:
                    await close_live()
            if language_manager:
                await language_manager.shutdown()
            if terminal_manager:
                await terminal_manager.shutdown()
            if runs:
                await runs.close()
            close = getattr(run_gateway, "close", None)
            if close:
                await close()

    app = FastAPI(title="Desk Local Sessions", docs_url=None, redoc_url=None, lifespan=lifespan)
    gate = native_adoptions.gate if native_adoptions else threading.RLock()
    token = secrets.token_urlsafe(32)
    model_choices = ModelChoices(codex_root=getattr(catalog, "codex_root", None), codex_live=getattr(catalog, "codex_live", None))
    session_states = {}
    agent_terminals = AgentTerminals(terminal_manager, catalog, task_store, run_targets or {}, replies, gate, source_live,
        attachment_input=attachments is not None, allow_workspace_access=allow_native_terminal_access)

    def session_state(card, job):
        row = dict(card)
        if not enable_replies:
            row.update(replySupported=False, replyReason="当前连接服务未启用回复")
            row.pop("liveCanInterrupt", None)
        if job:
            row["lastReply"] = {**replies.public(job), "answer": ""}
            if job["status"] == "running":
                row.update(status="running", active=True, statusReason="正在投递当前轮次补充" if job.get("mode") == "steer" else "看板已向原 CLI 提交续聊，正在等待结果", replySupported=False)
                row.pop("liveCanInterrupt", None)
                row.pop("waitingFor", None)
            elif job["status"] == "unconfirmed":
                row.update(status="attention", statusReason=job["error"])
        if task_store.adopted_session(row["id"]):
            row.update(replySupported=False, replyReason="本会话已接入看板，请使用本卡的原生任务输入区")
            row.pop("liveCanInterrupt", None)
        if agent_terminals.owned(row["id"]):
            row.update(replySupported=False, replyReason="原生 CLI 已连接，请在原生 CLI 视图输入；普通对话仅供阅读")
            row.pop("liveCanInterrupt", None)
        previous = session_states.get(row["id"])
        if previous and previous[0] == row:
            observed = previous[1]
        else:
            observed = max(time.time_ns() // 1_000_000, previous[1] + 1 if previous else 0)
            session_states[row["id"]] = (row, observed)
        return {**row, "stateObservedAt": observed}
    install_agent_terminal_routes(app, agent_terminals)
    install_terminal_routes(app, terminal_manager, run_targets or {}, task_store, token, agent_access=agent_terminals, attachments=attachments)
    source_write_lock, completion_binding, completion_block = install_source_live_routes(
        app, source_live, catalog, task_store, run_targets or {}, gate, file_access=bool(project_files))
    install_codex_watch(app, catalog, task_store, token, gate, owned=agent_terminals.owned, allow_decisions=enable_replies)

    @app.middleware("http")
    async def local_only(request: Request, call_next):
        # This connector is deliberately not mounted on the public Desk API/tunnel.
        host = request.url.hostname
        origin = request.headers.get("origin")
        if host not in ("127.0.0.1", "localhost", "::1", "testserver"):
            return JSONResponse({"detail": "仅允许本机入口"}, 403)
        if request.client and request.client.host not in ("127.0.0.1", "::1", "testclient"):
            return JSONResponse({"detail": "仅允许本机连接"}, 403)
        if origin and origin != str(request.base_url).rstrip("/"):
            return JSONResponse({"detail": "请在本机会话看板内操作"}, 403)
        if request.headers.get("sec-fetch-site") == "cross-site" and request.url.path.startswith("/api/"):
            return JSONResponse({"detail": "不允许跨站读取本地会话"}, 403)
        if request.url.path.startswith("/api/local-sessions") and request.headers.get("x-local-session-token") != token:
            return JSONResponse({"detail": "请重新连接本机会话服务"}, 401)
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.get("/api/local-session-connection")
    def connection():
        return {"token": token, "repliesEnabled": enable_replies, "sourceLiveEnabled": bool(source_live),
                "codexWatchEnabled": bool(getattr(catalog, "codex_live", None)), "mode": "local-only", "draftScope": task_store.draft_scope}

    @app.get("/api/local-sessions")
    def sessions():
        with gate:
            result = catalog.refresh()
            owned = task_store.owned_native_threads(codex_profile)
            # Gateway-owned threads already have a task card; do not import a duplicate.
            result["sessions"] = [s for s in result["sessions"] if (s["tool"], s.get("nativeId")) not in owned]
            latest_replies = replies.latest_by_session()
            result["sessions"] = [session_state(row, latest_replies.get(row["id"])) for row in result["sessions"]]
            return result

    @app.get("/api/local-sessions/board")
    def board(view: Literal["active", "archive", "trash", "all"] = "all", q: str = "", tool: str = "", project: str = "", compact: bool = False):
        with gate:
            snapshot = sessions()
            task_store.sync(snapshot["sessions"])
            result = {**snapshot, "tasks": task_store.list(snapshot["sessions"], view=view, query=q, tool=tool, project=project)}
            return compact_board(result) if compact else result

    @app.get("/api/local-sessions/history")
    async def board_history(q: str = Query(min_length=1, max_length=200), includeOrganized: bool = False,
                            before: str | None = Query(default=None, min_length=1, max_length=100)):
        if not q.strip():
            raise HTTPException(422, "请输入1至200字的搜索词")
        try:
            return await search_board_history(task_store, run_gateway, q.strip(), before=before, include_organized=includeOrganized)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    def fast_board(snapshot):
        with gate:
            owned = task_store.owned_native_threads(codex_profile)
            cached_sessions = [s for s in snapshot["sessions"] if (s["tool"], s.get("nativeId")) not in owned]
            return {**snapshot, "sessions": cached_sessions, "tasks": task_store.list(cached_sessions, view="all")}

    updates = BoardUpdates(board, projections={"compact": compact_board}, read_fast=fast_board)
    managed_updates = {}

    def notify_tasks():
        updates.notify()
        for reader in tuple(managed_updates.values()):
            reader.notify()

    if runs:
        runs.on_change = notify_tasks

    @app.get("/api/local-sessions/board/events")
    async def board_events(compact: bool = False):
        # Same local-only middleware and header token as the regular board API.
        # No token in a URL and no automatic reconnect that could replay writes.
        return StreamingResponse(updates.events(projection="compact" if compact else None), media_type="text/event-stream",
                                 headers={"X-Accel-Buffering": "no"})

    @app.get("/api/local-sessions/tasks/{task_id}/events")
    async def task_events(task_id: str):
        task = task_store.get(task_id)
        if not task:
            raise HTTPException(404, "未找到该任务，请返回看板重新选择")
        if managed(task):
            # Board runs own this task. Opening a managed conversation must not
            # launch a machine-wide CLI scan just to observe one saved record.
            reader = managed_updates.get(task_id)
            if reader is None:
                def read():
                    return {"task": task_store.get(task_id)}
                reader = BoardUpdates(read, read_fast=lambda _snapshot: read())
                managed_updates[task_id] = reader

            async def events():
                try:
                    async with aclosing(reader.events()) as stream:
                        async for event in stream:
                            yield event
                finally:
                    if not reader.listeners and managed_updates.get(task_id) is reader:
                        managed_updates.pop(task_id, None)

            return StreamingResponse(events(), media_type="text/event-stream",
                                     headers={"X-Accel-Buffering": "no"})
        def select(snapshot):
            return {"task": next((row for row in snapshot["tasks"] if row["id"] == task_id), None)}
        return StreamingResponse(updates.events(projection=select), media_type="text/event-stream",
                                 headers={"X-Accel-Buffering": "no"})

    @app.post("/api/local-sessions/tasks", status_code=201)
    def new_task(payload: TaskInput):
        if not payload.title.strip():
            raise HTTPException(422, "请输入任务标题")
        with gate:
            try:
                return task_store.create(payload.model_dump(exclude={"id"}), payload.id)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None

    def apply_task_changes(payload, snapshot, completion_blocks=None):
        return task_store.apply([target.model_dump() for target in payload.targets], payload.action, snapshot["sessions"],
                                process_error=snapshot.get("processError", False), completion_blocks=completion_blocks)

    def refresh_tasks():
        snapshot = sessions()
        task_store.sync(snapshot["sessions"])
        return snapshot

    def change_task_lanes(payload):
        with gate:
            if payload.action in {"archive", "trash"} and any(t.id in agent_terminals.active_tasks() for t in payload.targets):
                raise HTTPException(409, "所选任务正在启动原生 CLI，请先核验")
            if terminal_manager and payload.action in {"archive", "trash"} and any(t.id in terminal_manager.active_tasks() for t in payload.targets):
                raise HTTPException(409, "所选任务仍有运行终端，请先在卡片内关闭终端")
            if runs and payload.action in {"archive", "trash"} and any(t.id in runs.background_tasks() for t in payload.targets):
                raise HTTPException(409, "所选任务仍有原生后台命令，请先在卡片内停止后台命令")
            return apply_task_changes(payload, refresh_tasks())

    def completion_sources(payload, snapshot):
        by_session = {row["id"]: row for row in snapshot["sessions"]}
        bindings, blocked = {}, {}
        seen = set()
        for target in payload.targets:
            if target.id in seen:
                continue
            seen.add(target.id)
            task = task_store.get(target.id)
            if (not task or task["revision"] != target.revision or task["disposition"] != "active"
                    or task["lane"] == "done" or (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS):
                continue
            try:
                binding = completion_binding(task, by_session.get(task.get("sessionId")), snapshot)
            except HTTPException as error:
                blocked[target.id] = error.detail
                continue
            if binding:
                bindings[target.id] = binding
        return bindings, blocked

    def prepare_completion(payload):
        with gate:
            return completion_sources(payload, refresh_tasks())

    def finish_completion(payload, checked, blocked):
        with gate:
            snapshot = refresh_tasks()
            current, rejected = completion_sources(payload, snapshot)
            blocked.update(rejected)
            for task_id in current.keys() | checked.keys():
                if current.get(task_id) != checked.get(task_id):
                    blocked.setdefault(task_id, "OpenCode 原会话来源已变化，请刷新后重试")
            return apply_task_changes(payload, snapshot, blocked)

    @app.post("/api/local-sessions/tasks/batch")
    async def change_tasks(payload: TaskChange):
        if payload.action != "done" or not source_live:
            return await asyncio.to_thread(change_task_lanes, payload)
        async with source_write_lock:
            bindings, blocked = await asyncio.to_thread(prepare_completion, payload)
            if bindings:
                limit = asyncio.Semaphore(8)

                async def check(binding):
                    async with limit:
                        return await completion_block(binding)

                checks = {task_id: asyncio.create_task(check(binding)) for task_id, binding in bindings.items()}
                try:
                    done, _ = await asyncio.wait(checks.values(), timeout=18)
                    for task_id, check_task in checks.items():
                        reason = check_task.result() if check_task in done else "OpenCode 实时核验超时，请刷新后重试"
                        if reason:
                            blocked[task_id] = reason
                finally:
                    for check_task in checks.values():
                        if not check_task.done():
                            check_task.cancel()
                    await asyncio.gather(*checks.values(), return_exceptions=True)
            return await asyncio.to_thread(finish_completion, payload, bindings, blocked)

    @app.get("/api/local-sessions/execution-options")
    def execution_options():
        return {**runs.options(), "targetRefresh": bool(refresh_native_targets), "projectFiles": bool(project_files), "projectChanges": bool(project_changes), "projectHistory": bool(project_history), "projectBranches": bool(project_history), "projectCommits": bool(project_commits), "projectEditor": bool(project_files),
                "projectLanguage": bool(project_files and language_manager and language_manager.supported),
                "projectTerminalTabs": bool(terminal_manager and terminal_manager.supported and getattr(terminal_manager, "multiple_supported", False)),
                "projectTerminal": bool(terminal_manager and terminal_manager.supported), "activeTerminals": len(terminal_manager.active_tasks()) if terminal_manager else 0} if runs else {"enabled": False, "targets": [], "adapters": [],
                                           "note": "当前服务尚未配置任务执行网关"}

    @app.get("/api/local-sessions/execution-options/adapters/{adapter_id}/connection")
    async def execution_connection_info(adapter_id: str):
        if not runs:
            raise HTTPException(404, "当前服务未配置执行网关")
        try:
            return await runs.connection_info(adapter_id)
        except ValueError as error:
            raise HTTPException(404, str(error)) from None

    @app.post("/api/local-sessions/execution-targets/refresh")
    def refresh_execution_targets(payload: TargetRefreshInput):
        if not refresh_native_targets:
            raise HTTPException(404, "当前服务未启用原会话工程发现")
        if not payload.confirm:
            raise HTTPException(403, "请确认刷新原会话工程")
        with gate:
            try:
                return refresh_native_targets()
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, "原会话工程暂不可读，请稍后重试") from None

    def branch_options(task_id):
        task = task_store.get(task_id)
        if not task:
            raise HTTPException(404, "未找到来源任务")
        tool = task["tool"]
        label = {"claude": "Claude", "opencode": "OpenCode"}.get(tool, "Codex")
        existing = task_store.branch_task(task_id, tool)
        if existing:
            return {"supported": True, "existingTaskId": existing["id"], "revision": task["revision"]}, task, None, None
        reason = ""
        session = None
        target_id = None
        if tool not in {"codex", "claude", "opencode"} or not runs or not any(a.get("id") == tool + "-native" and a.get("branching") for a in runs.adapters):
            reason = "当前服务未启用此 Agent 的原生分支"
        elif task["source"] != "session" or task.get("nativeSource") or task["disposition"] != "active":
            reason = f"仅支持从活动的 {label} 原会话建立分支"
        else:
            snapshot = sessions()
            session = next((s for s in snapshot["sessions"] if s["id"] == task.get("sessionId")), None)
            if not session or session.get("tool") != tool or not session.get("cwd"):
                reason = "来源会话暂不可读，请刷新后重试"
            elif session.get("status") == "running" or (session.get("lastReply") or {}).get("status") in {"running", "unconfirmed"}:
                reason = "请等待原会话本轮结束或核验投递结果，再建立分支"
            else:
                target_id = next((key for key, value in runs.targets.items() if value.get("workspace") and
                    Path(value["workspace"]).resolve() == Path(session["cwd"]).resolve()), None)
                if not target_id:
                    reason = "原工程不在看板执行目录中；请先配置工程目录"
        return {"supported": not reason, "reason": reason, "revision": task["revision"],
                **({"targetId": target_id, "targetLabel": runs.targets[target_id]["label"]} if target_id else {})}, task, session, target_id

    @app.get("/api/local-sessions/tasks/{task_id}/branch-options")
    def task_branch_options(task_id: str):
        with gate:
            return {**branch_options(task_id)[0], "targetRefresh": bool(refresh_native_targets)}

    @app.get("/api/local-sessions/tasks/{task_id}/adoption-options")
    def task_adoption_options(task_id: str):
        if not native_adoptions or not runs:
            return {"supported": False, "adopted": False, "reason": "当前服务未启用原会话接入", "revision": 0}
        return {**native_adoptions.options(task_id), "targetRefresh": bool(refresh_native_targets)}

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/branch-options")
    async def run_branch_options(task_id: str, run_id: str, position: Literal["before", "after"] = "after"):
        if not runs:
            return {"supported": False, "reason": "当前服务未配置执行网关", "revision": 0}
        try:
            return (await runs.checkpoint_options(task_id, run_id, position))[0]
        except ValueError as error:
            return {"supported": False, "reason": str(error), "revision": 0}
        except Exception:
            raise HTTPException(503, "历史位置暂不可读，请稍后重试") from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/branches", status_code=201)
    async def create_run_branch(task_id: str, run_id: str, payload: CheckpointBranchInput):
        if not runs or not payload.confirm:
            raise HTTPException(403, "请确认建立历史分支；原会话与工程文件保持不变")
        try:
            return await runs.branch_checkpoint(task_id, run_id, payload.position, payload.revision)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "分支结果待核验；请回读分支入口，不要自动重新提交") from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/file-checkpoint-preview")
    async def file_checkpoint_preview(task_id: str, run_id: str):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.preview_file_checkpoint(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "原生检查点暂不可读；未恢复文件，可稍后重新预览") from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/file-checkpoint-restore")
    async def file_checkpoint_receipt(task_id: str, run_id: str):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        return run.get("fileRestore")

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/file-checkpoint-restore", status_code=202)
    async def file_checkpoint_restore(task_id: str, run_id: str, payload: FileCheckpointRestoreInput):
        if not payload.confirm:
            raise HTTPException(403, "请先核对文件清单并明确确认恢复")
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.restore_file_checkpoint(task_id, run_id, payload.model_dump())
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "确认结果待核验；请读取文件回退回执，不要自动重新提交") from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/native-revert-preview")
    async def native_revert_preview(task_id: str, run_id: str):
        if not runs:
            raise HTTPException(404, "未启用原生执行")
        try:
            return await runs.native_reverts.preview(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "原生撤销预览暂不可读；未执行撤销") from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/native-revert")
    async def native_revert_receipt(task_id: str, run_id: str, request_id: str | None = None):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        return run.get("nativeReverts", {}).get(request_id) if request_id else run.get("nativeRevert")

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/native-revert", status_code=202)
    async def native_revert_apply(task_id: str, run_id: str, payload: NativeRevertInput):
        if not runs or not payload.confirm:
            raise HTTPException(403, "请核对文件及对话影响并明确确认")
        run = task_store.run(run_id)
        if not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.native_reverts.apply(task_id, run_id, payload.model_dump())
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "确认结果待核验，请读取原回执，不要重复提交") from None

    @app.post("/api/local-sessions/tasks/{task_id}/adoption")
    def adopt_task(task_id: str, payload: BranchInput):
        if not payload.confirm or not native_adoptions or not runs:
            raise HTTPException(403, "需启用原会话接入，并确认之后由本看板继续原会话")
        try:
            with gate:
                if agent_terminals.owned((task_store.get(task_id) or {}).get("sessionId")):
                    raise ValueError("原生 CLI 正在连接，请先明确停止该会话")
                return native_adoptions.confirm(task_id, payload.revision)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "接入结果待核验，请刷新本卡，不要自动重新接入") from None

    def source_branch_service(task_id):
        task = task_store.get(task_id)
        if (not native_adoptions or not runs or not task or not any(
                adapter["id"] == task["tool"] + "-native" and adapter.get("checkpointBranching") for adapter in runs.adapters)):
            raise ValueError("当前服务未开放此 Agent 的原历史分支")
        return native_adoptions

    @app.get("/api/local-sessions/tasks/{task_id}/source-branch-options")
    def source_branch_options(task_id: str, messageId: str = Query(pattern=r"^(line|codex):[0-9]+$", max_length=160),
                              position: Literal["before", "after"] = "after"):
        try:
            return source_branch_service(task_id).history_branch_options(task_id, messageId, position)[0]
        except ValueError as error:
            return {"supported": False, "reason": str(error), "revision": 0}
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "原历史位置暂不可核验") from None

    @app.post("/api/local-sessions/tasks/{task_id}/source-branches", status_code=201)
    def create_source_branch(task_id: str, payload: SourceBranchInput):
        if not payload.confirm:
            raise HTTPException(403, "请确认建立原历史分支；不会改写原会话或自动执行")
        try:
            return source_branch_service(task_id).branch_history(task_id, payload.messageId, payload.position, payload.revision)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "分支结果待核验；请回读分支入口，不要自动重新提交") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-history")
    def source_history(task_id: str, before: str | None = Query(default=None, max_length=2000), limit: int = Query(default=60, ge=1, le=100)):
        if not native_adoptions:
            raise HTTPException(403, "当前服务未启用原会话接入")
        try:
            return native_adoptions.history(task_id, before=before, limit=limit)
        except HistoryChanged as error:
            raise HTTPException(409, str(error)) from None
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "原历史暂不可读") from None

    @app.get('/api/local-sessions/tasks/{task_id}/source-history/tool-detail')
    def source_history_tool_detail(task_id: str, messageId: str = Query(max_length=160), partId: str = Query(max_length=200),
                                   window: Literal['head', 'tail'] = 'tail', cursor: str | None = Query(default=None, max_length=200)):
        if not native_adoptions:
            raise HTTPException(403, '当前服务未启用原会话接入')
        try:
            return native_adoptions.tool_detail(task_id, messageId, partId, output_window=window, output_cursor=cursor)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, '原工具记录暂不可读') from None

    @app.post("/api/local-sessions/tasks/{task_id}/branches", status_code=201)
    def new_task_branch(task_id: str, payload: BranchInput):
        if not payload.confirm:
            raise HTTPException(403, "请确认建立看板分支；原会话保留且不会自动启动")
        with gate:
            options, task, session, target_id = branch_options(task_id)
            if options.get("existingTaskId"):
                return task_store.get(options["existingTaskId"])
            if not options["supported"]:
                raise HTTPException(409, options["reason"])
            try:
                return task_store.branch(task, session, target_id, payload.revision)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None

    def file_task(task_id, target_id):
        if not project_files:
            raise HTTPException(403, "当前服务未配置工程文件引用")
        task = task_store.get(task_id)
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅可为活动的看板任务引用工程文件")
        if task.get("nativeSource") and task["nativeSource"]["targetId"] != target_id:
            raise HTTPException(403, "原会话只能访问已确认的原工程")

    def reference_task(task_id):
        if not project_files:
            raise HTTPException(403, "当前服务未配置工程文件引用")
        task = task_store.get(task_id)
        if not task or task["disposition"] == "trash":
            raise HTTPException(404, "任务不可用，请先恢复回收站中的任务")
        return task

    def source_project(task, *, refresh=False):
        with gate:
            # Search uses the same catalog as the board/messages. Opening a document
            # refreshes the original session again before trusting its workspace.
            record = getattr(catalog, "records", {}).get(task.get("sessionId"))
            if refresh or not record:
                try:
                    if callable(getattr(catalog, "refresh_session", None)):
                        session = catalog.refresh_session(task.get("sessionId"))
                    else:
                        session = next((s for s in sessions()["sessions"] if s["id"] == task.get("sessionId")), None)
                except (OSError, ValueError, sqlite3.Error):
                    raise HTTPException(503, "原会话工程暂不可读，请重新读取；不会切换到其他工程") from None
            else:
                session = record["card"]
            target_id = next((key for key, value in runs.targets.items() if value.get("workspace") and session
                and session["tool"] == task["tool"] and session.get("cwd")
                and Path(value["workspace"]).resolve() == Path(session["cwd"]).resolve()), None)
        if not target_id:
            raise HTTPException(409, "原会话工程未配置或暂不可读，请先配置对应工程目录")
        return target_id

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-files")
    def search_source_project_files(task_id: str, q: str = Query(default="", max_length=200), expectedTargetId: str | None = None,
                                    directory: str | None = Query(default=None, max_length=2000), offset: int = Query(default=0, ge=0, le=1000000)):
        task = reference_task(task_id)
        if task["source"] != "session":
            raise HTTPException(409, "此入口仅用于原会话工程文件")
        target_id = source_project(task, refresh=directory is not None)
        if expectedTargetId is not None and target_id != expectedTargetId:
            raise HTTPException(409, "原会话工程已变化，请重新打开工程编辑器")
        try:
            result = project_files.directory(target_id, directory, offset) if directory is not None else project_files.search(target_id, q)
            return {**result, "targetId": target_id,
                    "targetLabel": runs.targets[target_id].get("label") or target_id}
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-search")
    async def search_source_project_content(task_id: str, request: Request, q: str, caseSensitive: bool = False, expectedTargetId: str | None = None):
        task = reference_task(task_id)
        if task["source"] != "session":
            raise HTTPException(409, "此入口仅用于原会话工程文件")
        target_id = source_project(task)
        if expectedTargetId is not None and target_id != expectedTargetId:
            raise HTTPException(409, "原会话工程已变化，请重新打开工程编辑器")
        try:
            result = await project_files.search_content(target_id, q, caseSensitive, request.is_disconnected)
            return {**result, "targetId": target_id, "targetLabel": runs.targets[target_id].get("label") or target_id}
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程搜索暂不可用") from None

    def reference_target(task_id, task, run_id, expected_target_id):
        if task["source"] == "manual" or (task.get("nativeSource") and run_id):
            run = task_store.run(run_id) if run_id else None
            if not run or run["taskId"] != task_id:
                raise HTTPException(409, "文件引用须对应本任务的原轮次")
            target_id = run["request"]["targetId"]
        else:
            target_id = source_project(task, refresh=True)
        if expected_target_id is not None and expected_target_id != target_id:
            raise HTTPException(409, "原会话工程已变化，请重新搜索文件")
        return target_id

    @app.get("/api/local-sessions/tasks/{task_id}/project-reference")
    def read_project_reference(task_id: str, reference: str, runId: str | None = None, expectedTargetId: str | None = None):
        task = reference_task(task_id)
        target_id = reference_target(task_id, task, runId, expectedTargetId)
        try:
            result = project_files.reference(target_id, reference)
            if task["source"] == "session" and not runId:
                # This is an existing explicit server-side editor permission,
                # never the separate single-card CLI workspace grant.
                result["sourceEditable"] = bool(result["editable"] and task["disposition"] == "active")
                result["sourceLanguage"] = bool(result["sourceEditable"] and language_manager and language_manager.supported)
                result["sourceFileOperations"] = result["sourceEditable"]
            if not managed(task) or (task.get("nativeSource") and not runId) or task["disposition"] != "active":
                result.update(editable=False, note="来源会话或归档任务的文件仅供查看")
            return result
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-image")
    def read_project_image(task_id: str, reference: str, runId: str | None = None, expectedTargetId: str | None = None):
        task = reference_task(task_id)
        target_id = reference_target(task_id, task, runId, expectedTargetId)
        try:
            data, mime = project_files.image(target_id, reference)
            return Response(data, media_type=mime, headers={"Content-Security-Policy": "default-src 'none'; sandbox"})
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "图片暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-artifact")
    def read_project_artifact(task_id: str, reference: str, runId: str | None = None, expectedTargetId: str | None = None):
        task = reference_task(task_id)
        target_id = reference_target(task_id, task, runId, expectedTargetId)
        try:
            data, mime = project_files.artifact(target_id, reference)
            return Response(data, media_type=mime, headers={"Content-Disposition": "attachment", "Content-Security-Policy": "default-src 'none'; sandbox"})
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "成果文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-files")
    def search_project_files(task_id: str, targetId: str, q: str = "", directory: str | None = Query(default=None, max_length=2000),
                             offset: int = Query(default=0, ge=0, le=1000000)):
        file_task(task_id, targetId)
        if len(q) > 200:
            raise HTTPException(422, "搜索词不超过200字")
        try:
            return project_files.directory(targetId, directory, offset) if directory is not None else project_files.search(targetId, q)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    def source_changes_target(task_id, expected_target_id=None):
        task = reference_task(task_id)
        if task["source"] != "session":
            raise HTTPException(409, "此入口仅用于原会话工程改动")
        target_id = source_project(task, refresh=True)
        if expected_target_id is not None and expected_target_id != target_id:
            raise HTTPException(409, "原会话工程已变化，请刷新改动列表")
        return target_id

    def source_git_writable(task_id, target_id):
        return task_store.get(task_id)["disposition"] == "active" and bool(runs.targets[target_id].get("editable"))

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-changes")
    def list_source_project_changes(task_id: str, q: str = Query(default="", max_length=200),
                                    status: Literal["all", "staged", "unstaged", "untracked", "conflict"] = "all",
                                    offset: int = Query(default=0, ge=0, le=1_000_000)):
        target_id = source_changes_target(task_id)
        try:
            return {**project_changes.list(target_id, q, status, offset),
                    "targetLabel": runs.targets[target_id].get("label") or target_id,
                    "historySupported": bool(project_history),
                    "indexWritable": source_git_writable(task_id, target_id),
                    "commitsSupported": bool(project_commits) and source_git_writable(task_id, target_id)}
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程改动暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-change")
    def read_source_project_change(task_id: str, expectedTargetId: str, path: str,
                                   stage: Literal["staged", "unstaged"] = "unstaged"):
        target_id = source_changes_target(task_id, expectedTargetId)
        try:
            patch = project_changes.diff(target_id, path, stage)
            if not source_git_writable(task_id, target_id):
                patch.update(indexAction=None, indexNote="原会话工程改动仅供查看")
            return patch
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程改动暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-history")
    def list_source_project_history(task_id: str, expectedTargetId: str, anchor: str = "",
                                    offset: int = Query(default=0, ge=0, le=100_000)):
        target_id = source_changes_target(task_id, expectedTargetId)
        try:
            return project_history.list(target_id, anchor, offset)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "提交历史暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-commits/{commit_id}")
    def read_source_project_commit(task_id: str, commit_id: str, expectedTargetId: str,
                                   offset: int = Query(default=0, ge=0, le=1_000_000)):
        target_id = source_changes_target(task_id, expectedTargetId)
        try:
            return project_history.files(target_id, commit_id, offset)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "提交文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-commits/{commit_id}/diff")
    def read_source_project_commit_diff(task_id: str, commit_id: str, expectedTargetId: str, path: str):
        target_id = source_changes_target(task_id, expectedTargetId)
        try:
            return project_history.diff(target_id, commit_id, path)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "历史差异暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-changes")
    def list_project_changes(task_id: str, targetId: str, q: str = Query(default="", max_length=200),
                             status: Literal["all", "staged", "unstaged", "untracked", "conflict"] = "all",
                             offset: int = Query(default=0, ge=0, le=1_000_000)):
        file_task(task_id, targetId)
        try:
            return project_changes.list(targetId, q, status, offset)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程改动暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-history")
    def list_project_history(task_id: str, targetId: str, anchor: str = "", offset: int = Query(default=0, ge=0, le=100_000)):
        file_task(task_id, targetId)
        try:
            return project_history.list(targetId, anchor, offset)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "提交历史暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-branches")
    def list_project_branches(task_id: str, targetId: str):
        file_task(task_id, targetId)
        try:
            return project_history.branches(targetId)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "分支目录暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-commits/{commit_id}")
    def read_project_commit(task_id: str, commit_id: str, targetId: str, offset: int = Query(default=0, ge=0, le=1_000_000)):
        file_task(task_id, targetId)
        try:
            return project_history.files(targetId, commit_id, offset)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "提交文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-commits/{commit_id}/diff")
    def read_project_commit_diff(task_id: str, commit_id: str, targetId: str, path: str):
        file_task(task_id, targetId)
        try:
            return project_history.diff(targetId, commit_id, path)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "历史差异暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-search")
    async def search_project_content(task_id: str, request: Request, targetId: str, q: str, caseSensitive: bool = False):
        file_task(task_id, targetId)
        try:
            return await project_files.search_content(targetId, q, caseSensitive, request.is_disconnected)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程搜索暂不可用") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-change")
    def read_project_change(task_id: str, targetId: str, path: str, stage: Literal["staged", "unstaged"] = "unstaged"):
        file_task(task_id, targetId)
        try:
            return project_changes.diff(targetId, path, stage)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程改动暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-file")
    def preview_project_file(task_id: str, targetId: str, path: str):
        file_task(task_id, targetId)
        try:
            return project_files.preview(targetId, path)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    @app.post("/api/local-sessions/tasks/{task_id}/project-file-snapshots", status_code=201)
    def snapshot_project_file(task_id: str, payload: ProjectFileInput):
        file_task(task_id, payload.targetId)
        try:
            return project_files.snapshot(task_id, payload.targetId, payload.path, payload.modified)
        except (ValueError, OSError) as error:
            raise HTTPException(409, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-document")
    def read_project_document(task_id: str, targetId: str, path: str):
        file_task(task_id, targetId)
        try:
            return project_files.document(targetId, path)
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    async def document_notifications(request, validate, target_id, path, modified):
        # All checks precede headers; thereafter only this path is stat'ed.
        def prepare():
            validate()
            try:
                return project_files.document_probe(target_id, path)
            except (ValueError, OSError) as error:
                raise HTTPException(422, str(error) if isinstance(error, ValueError) else "文件暂不可监测") from None
        probe = await asyncio.to_thread(prepare)

        async def events():
            previous, ticks = None, 0
            while not await request.is_disconnected():
                try:
                    def read():
                        validate()
                        return probe()
                    current = await asyncio.to_thread(read)
                except (HTTPException, ValueError, OSError):
                    yield 'event: unavailable\ndata: {}\n\n'
                    return
                if (ticks == 0 and (current is None or current[0] != modified)) or (ticks > 0 and current != previous):
                    yield 'event: changed\ndata: {}\n\n'
                elif ticks % 5 == 0:
                    yield ': file-watch\n\n'
                previous, ticks = current, ticks + 1
                await asyncio.sleep(2)

        return StreamingResponse(events(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    @app.get("/api/local-sessions/tasks/{task_id}/project-document/events")
    async def watch_project_document(task_id: str, request: Request, targetId: str, path: str, modified: str):
        return await document_notifications(request, lambda: file_task(task_id, targetId), targetId, path, modified)

    def ensure_project_checkpoint_idle(target_id):
        if runs and any(file_restore_blocked(item) and runs._same_project(item["request"]["targetId"], target_id)
                        for item in task_store.runs()):
            raise HTTPException(409, "此工程有文件回退或原生撤销正在执行或待核验，请先读取原回执")

    def write_project_document(task, payload):
        if not payload.confirm:
            raise HTTPException(422, "请明确确认保存文件")
        ensure_project_checkpoint_idle(payload.targetId)
        if task["running"] or (task.get("currentRun") or {}).get("status") == "unconfirmed":
            raise HTTPException(409, "本卡仍有在途或未确认执行，请先核验再保存文件")
        try:
            return project_files.save(payload.targetId, payload.path, payload.modified, payload.text)
        except PermissionError:
            raise HTTPException(403, "此工程尚未开放文件编辑") from None
        except ProjectFileConflict as error:
            raise HTTPException(409, str(error)) from None
        except (ValueError, OSError) as error:
            raise HTTPException(422, str(error) if isinstance(error, ValueError) else "保存结果未确认，请读取磁盘版本核验；不会自动重发") from None

    @app.put("/api/local-sessions/tasks/{task_id}/project-document")
    def save_project_document(task_id: str, payload: ProjectDocumentInput):
        with gate:
            file_task(task_id, payload.targetId)
            return write_project_document(task_store.get(task_id), payload)

    def source_editor_task(task_id, expected_target_id):
        task = reference_task(task_id)
        if task["source"] != "session" or task["disposition"] != "active":
            raise HTTPException(409, "仅可编辑活动原会话的已配置原工程")
        if source_project(task, refresh=True) != expected_target_id:
            raise HTTPException(409, "原会话工程已变化，请重新打开工程编辑器")
        return task

    def source_language_root(task_id, target_id):
        with gate:
            try:
                source_editor_task(task_id, target_id)
            except HTTPException as error:
                raise ValueError(error.detail) from None
            if not runs.targets[target_id].get("editable"):
                raise ValueError("原工程尚未开放文件编辑与代码分析")
            return project_files._root(target_id)

    install_language_routes(app, language_manager, project_files, task_store, token, source_language_root)

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-document")
    def read_source_project_document(task_id: str, expectedTargetId: str, path: str):
        with gate:
            source_editor_task(task_id, expectedTargetId)
            try:
                return project_files.document(expectedTargetId, path)
            except (ValueError, OSError) as error:
                raise HTTPException(422, str(error) if isinstance(error, ValueError) else "工程文件暂不可读") from None

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-document/events")
    async def watch_source_project_document(task_id: str, request: Request, expectedTargetId: str, path: str, modified: str):
        return await document_notifications(request, lambda: source_editor_task(task_id, expectedTargetId), expectedTargetId, path, modified)

    @app.put("/api/local-sessions/tasks/{task_id}/source-project-document")
    def save_source_project_document(task_id: str, payload: ProjectDocumentInput):
        with gate:
            task = source_editor_task(task_id, payload.targetId)
            return write_project_document(task, payload)

    def file_operation(task_id, payload, operation, *, source=False):
        with gate:
            if source:
                source_editor_task(task_id, payload.targetId)
            else:
                file_task(task_id, payload.targetId)
            task = task_store.get(task_id)
            if not payload.confirm:
                raise HTTPException(422, "请明确确认本次文件操作")
            ensure_project_checkpoint_idle(payload.targetId)
            if task["running"] or (task.get("currentRun") or {}).get("status") == "unconfirmed":
                raise HTTPException(409, "本卡仍有在途或未确认执行，请先核验再操作文件")
            try:
                return operation()
            except PermissionError:
                raise HTTPException(403, "此工程未开放文件操作，或当前目录不可写") from None
            except ProjectFileConflict as error:
                raise HTTPException(409, str(error)) from None
            except ProjectFileUnconfirmed as error:
                raise HTTPException(503, str(error)) from None
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            except (OSError, subprocess.SubprocessError):
                raise HTTPException(503, "文件操作结果未确认；请核验原路径和目标路径，不会自动重发") from None

    @app.post("/api/local-sessions/tasks/{task_id}/project-document", status_code=201)
    def create_project_document(task_id: str, payload: ProjectFileCreate):
        return file_operation(task_id, payload, lambda: project_files.create(payload.targetId, payload.path))

    @app.post("/api/local-sessions/tasks/{task_id}/project-document/rename")
    def rename_project_document(task_id: str, payload: ProjectFileRename):
        return file_operation(task_id, payload, lambda: project_files.rename(payload.targetId, payload.path, payload.modified, payload.destination))

    @app.post("/api/local-sessions/tasks/{task_id}/source-project-document", status_code=201)
    def create_source_project_document(task_id: str, payload: ProjectFileCreate):
        return file_operation(task_id, payload, lambda: project_files.create(payload.targetId, payload.path), source=True)

    @app.post("/api/local-sessions/tasks/{task_id}/source-project-document/rename")
    def rename_source_project_document(task_id: str, payload: ProjectFileRename):
        return file_operation(task_id, payload, lambda: project_files.rename(payload.targetId, payload.path, payload.modified, payload.destination), source=True)

    @app.post("/api/local-sessions/tasks/{task_id}/project-index")
    def change_project_index(task_id: str, payload: ProjectIndexInput):
        return file_operation(task_id, payload, lambda: project_changes.apply_index(payload.targetId, payload.path, payload.action, payload.expectedDiff))

    @app.post("/api/local-sessions/tasks/{task_id}/source-project-index")
    def change_source_project_index(task_id: str, payload: ProjectIndexInput):
        return file_operation(task_id, payload, lambda: project_changes.apply_index(payload.targetId, payload.path, payload.action, payload.expectedDiff), source=True)

    def commit_preview(task_id, target_id, *, source=False):
        with gate:
            if source:
                source_editor_task(task_id, target_id)
            else:
                file_task(task_id, target_id)
            try:
                return project_commits.preview(target_id)
            except PermissionError:
                raise HTTPException(403, "此工程未开放提交") from None
            except ProjectFileConflict as error:
                raise HTTPException(409, str(error)) from None
            except (ValueError, OSError) as error:
                raise HTTPException(422, str(error) if isinstance(error, ValueError) else "暂存内容暂不可读，请重新预览") from None

    @app.get("/api/local-sessions/tasks/{task_id}/project-commit-preview")
    def preview_project_commit(task_id: str, targetId: str):
        return commit_preview(task_id, targetId)

    @app.get("/api/local-sessions/tasks/{task_id}/source-project-commit-preview")
    def preview_source_project_commit(task_id: str, expectedTargetId: str):
        return commit_preview(task_id, expectedTargetId, source=True)

    @app.post("/api/local-sessions/tasks/{task_id}/project-commits", status_code=201)
    def commit_project(task_id: str, payload: ProjectCommitInput):
        return file_operation(task_id, payload, lambda: project_commits.commit(payload.targetId, payload.expectedHead,
            payload.expectedTree, payload.expectedBranch, payload.message))

    @app.post("/api/local-sessions/tasks/{task_id}/source-project-commits", status_code=201)
    def commit_source_project(task_id: str, payload: ProjectCommitInput):
        return file_operation(task_id, payload, lambda: project_commits.commit(payload.targetId, payload.expectedHead,
            payload.expectedTree, payload.expectedBranch, payload.message), source=True)

    @app.post("/api/local-sessions/tasks/{task_id}/attachments", status_code=201)
    async def upload_attachment(task_id: str, request: Request, name: str):
        task = task_store.get(task_id)
        if not attachments or not runs:
            raise HTTPException(403, "当前服务未配置任务附件")
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅可给活动的看板任务添加附件")
        data = bytearray()
        async for chunk in request.stream():
            data.extend(chunk)
            if len(data) > MAX_FILE_BYTES:
                raise HTTPException(413, "单个文件不超过10MB")
        try:
            return await asyncio.to_thread(attachments.put, task_id, name, bytes(data))
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/attachments/{attachment_id}/metadata")
    def attachment_metadata(task_id: str, attachment_id: str):
        if not attachments or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡附件")
        try:
            value = attachments.get(task_id, attachment_id)
        except ValueError:
            raise HTTPException(404, "未找到本卡附件") from None
        return {key: item for key, item in value.items() if key != "text"}

    @app.get("/api/local-sessions/tasks/{task_id}/attachments/{attachment_id}")
    def read_attachment(task_id: str, attachment_id: str):
        if not attachments or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡附件")
        try:
            value = attachments.get(task_id, attachment_id)
        except ValueError:
            raise HTTPException(404, "未找到本卡附件") from None
        return FileResponse(attachments.root / attachment_id / "content", filename=value["name"],
                            media_type=value["mime"], content_disposition_type="attachment")

    @app.get("/api/local-sessions/tasks/{task_id}/runs")
    def task_runs(task_id: str, before: str | None = Query(default=None, max_length=100), limit: int = Query(default=20, ge=1, le=100)):
        if not task_store.get(task_id):
            raise HTTPException(404, "未找到该任务")
        try:
            return task_store.run_page(task_id, before=before, limit=limit)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}")
    def task_run(task_id: str, run_id: str):
        run = task_store.run(run_id)
        if not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        return run

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/readback")
    async def run_readback(task_id: str, run_id: str):
        run = task_store.run(run_id)
        if not runs or not run or run['taskId'] != task_id or not task_store.get(task_id):
            raise HTTPException(404, '未找到本卡执行记录')
        try:
            return await runs.inspect_unconfirmed(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, '原会话暂不可读，仍需核验') from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/reconcile")
    async def run_reconcile(task_id: str, run_id: str, payload: dict):
        if set(payload) != {"confirm"} or payload["confirm"] is not True:
            raise HTTPException(422, "请明确确认核验终态并恢复续聊")
        if not runs:
            raise HTTPException(409, "当前服务未启用执行核验")
        try:
            return await runs.reconcile(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "恢复回执暂不可读，请重新核对状态；不会重发任务") from None

    @app.get("/api/local-sessions/tasks/{task_id}/conversation-export")
    async def task_conversation_export(task_id: str, before: str | None = Query(default=None, max_length=100)):
        if not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行历史")
        try:
            return await export_history_page(task_store, run_gateway, task_id, before=before)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/history")
    async def task_history(task_id: str, q: str, paged: bool = False, before: str | None = None):
        task = task_store.get(task_id)
        if not managed(task):
            raise HTTPException(404, "未找到本卡执行历史")
        if not q.strip() or len(q) > 200:
            raise HTTPException(422, "请输入1至200字的搜索词")
        if before and not paged:
            raise HTTPException(422, "历史位置需要分页搜索")
        try:
            return await search_history(task_store, run_gateway, task_id, q.strip(), paged=paged, before=before)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/events")
    async def run_events(task_id: str, run_id: str, after: int = 0, compact: bool = False,
                         toolOutputId: Annotated[str | None, Query(min_length=1, max_length=512)] = None):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if after < 0:
            raise HTTPException(422, "事件位置不正确")
        return StreamingResponse(runs.events(task_id, run_id, after, tool_output_id=toolOutputId, compact=compact), media_type="text/event-stream",
                                 headers={"X-Accel-Buffering": "no"})

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/children/{child_id}")
    async def read_codex_child(task_id: str, run_id: str, child_id: str,
                               itemId: Annotated[str, Query(min_length=1, max_length=512)],
                               cursor: Annotated[str | None, Query(min_length=1, max_length=4096)] = None,
                               messageId: Annotated[str | None, Query(min_length=1, max_length=2048)] = None,
                               textCursor: Annotated[str | None, Query(min_length=1, max_length=128)] = None):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        if not 1 <= len(child_id) <= 512:
            raise HTTPException(422, "子会话身份无效")
        if (messageId is None) != (textCursor is None) or cursor is not None and messageId is not None:
            raise HTTPException(422, "子会话正文读取参数无效")
        try:
            return await runs.read_codex_child(task_id, run_id, itemId, child_id, **({"cursor": cursor} if cursor is not None else {}),
                                               **({"message_id": messageId, "text_cursor": textCursor} if messageId is not None else {}))
        except ValueError as error:
            raise HTTPException(422, str(error)) from None
        except Exception:
            raise HTTPException(503, "子会话暂不可读，请稍后重试") from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/children/{child_id}/inputs")
    async def child_inputs(task_id: str, run_id: str, child_id: str,
                           itemId: Annotated[str, Query(min_length=1, max_length=512)]):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        if not 1 <= len(child_id) <= 512:
            raise HTTPException(422, "子会话身份无效")
        inputs = run.get("childInputs", {}).values()
        return {"receipts": [receipt for receipt in inputs if receipt.get("itemId") == itemId and receipt.get("childId") == child_id],
                "blockedByUnconfirmed": any(receipt.get("status") == "unconfirmed" for receipt in inputs)}

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/children/{child_id}/inputs")
    async def append_child_input(task_id: str, run_id: str, child_id: str, payload: ChildRunMessage):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认追加到子会话")
        if not 1 <= len(child_id) <= 512:
            raise HTTPException(422, "子会话身份无效")
        try:
            return await runs.append_codex_child_input(task_id, run_id, payload.itemId, child_id,
                                                      payload.model_dump(exclude={"confirm", "itemId"}))
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/children/{child_id}/inputs/missing-review")
    async def review_missing_child_input(task_id: str, run_id: str, child_id: str, payload: MissingChildInputReview):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认已核验原会话")
        if not 1 <= len(child_id) <= 512:
            raise HTTPException(422, "子会话身份无效")
        try:
            return await runs.review_missing_codex_child_input(task_id, run_id, payload.itemId, child_id,
                payload.model_dump(exclude={"confirm", "itemId", "note"}), payload.note.strip())
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "子会话归属暂不可核验") from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/children/{child_id}/inputs/{request_id}/review")
    async def review_child_input(task_id: str, run_id: str, child_id: str, request_id: str, payload: ChildInputReview):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id or not task_store.get(task_id):
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认已核验原会话")
        try:
            return await runs.review_codex_child_input(task_id, run_id, payload.itemId, child_id, request_id, payload.note.strip())
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except Exception:
            raise HTTPException(503, "子会话归属暂不可核验") from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs", status_code=202)
    async def start_run(task_id: str, payload: RunInput):
        if not runs or not payload.confirm:
            raise HTTPException(403, "需配置执行网关，并确认启动本卡任务")
        if payload.model and not MODEL_ID.fullmatch(payload.model):
            raise HTTPException(422, "模型ID不正确")
        try:
            request = payload.model_dump(exclude={"confirm"})
            if not request["requestPermissions"]:
                request.pop("requestPermissions")  # Preserve existing idempotent receipts.
            if not request["webTools"]:
                request.pop("webTools")
            if not request["attachmentIds"]:
                request.pop("attachmentIds")
            if not request["skillIds"]:
                request.pop("skillIds")  # Preserve existing idempotent receipts.
            if not request["text"]:
                request.pop("text")  # Preserve pre-native request receipts for exact idempotency.
            if request["mode"] == "read":
                request.pop("mode")  # Old read-only request IDs retain their exact receipt.
            if request["operation"] is None:
                request.pop("operation")
            if request["reviewTarget"] is None:
                request.pop("reviewTarget")
            for field in ("effort", "variant", "commandId", "webSearch", "nativeAgentId"):
                if request[field] is None:
                    request.pop(field)  # Keep previous request receipts identical.
            return await runs.start(task_id, request)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/cancel")
    async def cancel_run(task_id: str, run_id: str, payload: RunCancel):
        if not runs or not payload.confirm:
            raise HTTPException(403, "请确认停止本卡执行")
        try:
            return await runs.cancel(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/background-terminals")
    async def read_run_background_terminals(task_id: str, run_id: str, cursor: str | None = Query(None, min_length=1, max_length=4096)):
        run = task_store.run(run_id) if task_store else None
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.background_terminals(task_id, run_id, cursor)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/background-terminals/output")
    async def read_run_background_output(task_id: str, run_id: str,
            itemId: str = Query(min_length=1, max_length=512), processId: str = Query(min_length=1, max_length=512),
            cursor: str | None = Query(None, min_length=1, max_length=4096)):
        run = task_store.run(run_id) if task_store else None
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.background_terminal_output(task_id, run_id, itemId, processId, cursor)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/background-terminals/terminate")
    async def stop_run_background_terminal(task_id: str, run_id: str, payload: BackgroundTerminalStop):
        run = task_store.run(run_id) if task_store else None
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认仅停止此后台命令")
        try:
            return await runs.stop_background_terminal(task_id, run_id, payload.itemId, payload.processId, payload.cursor)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/background-tasks/refresh")
    async def refresh_run_background_tasks(task_id: str, run_id: str):
        run = task_store.run(run_id) if task_store else None
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.refresh_background_tasks(task_id, run_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/subtasks/{subtask_id}/stop")
    async def stop_run_subtask(task_id: str, run_id: str, subtask_id: str, payload: SubtaskStop):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认仅停止此子任务")
        try:
            return await runs.stop_subtask(task_id, run_id, subtask_id, item_id=payload.itemId, subtask_run_id=payload.subtaskRunId)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/runs/{run_id}/approvals/{approval_id}/diff")
    async def read_approval_diff(task_id: str, run_id: str, approval_id: str, offset: int = Query(0, ge=0)):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.approval_diff(task_id, run_id, approval_id, offset)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/approvals/{approval_id}/diff/search")
    async def search_approval_diff(task_id: str, run_id: str, approval_id: str, payload: ApprovalDiffSearch):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        try:
            return await runs.search_approval_diff(task_id, run_id, approval_id, payload.query, payload.start)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/approvals/{approval_id}")
    async def answer_run_approval(task_id: str, run_id: str, approval_id: str, payload: RunApproval):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请明确确认本次操作")
        try:
            return await runs.respond_approval(task_id, run_id, approval_id, payload.decision, retry=payload.retry)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/questions/{question_id}")
    async def answer_run_question(task_id: str, run_id: str, question_id: str, payload: RunQuestion):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请明确提交回答或跳过")
        try:
            return await runs.respond_question(task_id, run_id, question_id, payload.answers, payload.reject, retry=payload.retry)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/inputs")
    async def append_run_input(task_id: str, run_id: str, payload: RunMessage):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认追加到本轮执行")
        if not payload.text.strip() and not payload.attachmentIds:
            raise HTTPException(422, "补充需求不能为空")
        try:
            request = payload.model_dump(exclude={"confirm"})
            if not request["attachmentIds"]:
                request.pop("attachmentIds")
            return await runs.append_input(task_id, run_id, request)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/runs/{run_id}/inputs/{request_id}/cancel")
    async def cancel_run_input(task_id: str, run_id: str, request_id: str, payload: RunCancel):
        run = task_store.run(run_id)
        if not runs or not run or run["taskId"] != task_id:
            raise HTTPException(404, "未找到本卡执行记录")
        if not payload.confirm:
            raise HTTPException(403, "请确认撤回这条补充")
        try:
            return await runs.cancel_input(task_id, run_id, request_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.patch("/api/local-sessions/tasks/{task_id}")
    def edit_task(task_id: str, payload: TaskEdit):
        if task_id != payload.id or not payload.title.strip():
            raise HTTPException(422, "任务身份或标题不正确")
        with gate:
            try:
                return task_store.edit(task_id, payload.revision, payload.model_dump(exclude={"id", "revision"}))
            except ValueError as error:
                raise HTTPException(409, str(error)) from None

    @app.patch("/api/local-sessions/tasks/{task_id}/priority")
    def edit_task_priority(task_id: str, payload: TaskPriorityEdit):
        priority = payload.priority.model_dump() if payload.priority else None
        if priority:
            reason = (priority.pop("reason") or "").strip()
            review_on = priority.pop("reviewOn")
            if reason:
                priority["reason"] = reason
            if review_on:
                priority["reviewOn"] = review_on
        if priority and all(value is None for value in priority.values()):
            priority = None
        try:
            work_check = {"expected_work": payload.expectedWork} if "expectedWork" in payload.model_fields_set else {}
            result = task_store.set_priority(task_id, payload.revision, priority, priority_revision=payload.priorityRevision, **work_check)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        version = "revision" if payload.priorityRevision is None else "priorityRevision"
        if result[version] != getattr(payload, version):
            notify_tasks()
        return result

    @app.get("/api/local-sessions/tasks/{task_id}")
    def task_detail(task_id: str):
        # TaskStore serializes its own reads. A saved managed task does not need
        # the native-catalog gate, which may be held by a slow board scan.
        task = task_store.get(task_id)
        if managed(task):
            return task
        with gate:
            # Re-read after waiting: a native task may have been adopted meanwhile.
            task = task_store.get(task_id)
            if not task:
                raise HTTPException(404, "未找到该任务，请返回看板重新选择")
            if managed(task) or not task.get("sessionId"):
                return task
            try:
                card = catalog.refresh_session(task["sessionId"])
            except (OSError, ValueError, sqlite3.Error):
                raise HTTPException(503, "所选原会话暂不可读，请稍后刷新；历史和草稿保留") from None
            current = [session_state(card, replies.latest_by_session().get(card["id"]))] if card else []
            # Refresh this task only; opening a conversation does not import the whole catalog.
            task_store.sync(current)
            return task_store.get(task_id, current)

    @app.get("/api/local-sessions/tasks/{task_id}/mcp-options")
    async def task_mcp_options(task_id: str, targetId: str, adapter: str):
        file_task(task_id, targetId)
        if not runs:
            raise HTTPException(403, "当前服务未开放任务执行")
        try:
            return await runs.mcp_options(targetId, adapter)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/skill-options")
    async def task_skill_options(task_id: str, targetId: str, adapter: str):
        task = task_store.get(task_id)
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅可为活动的看板任务读取技能目录")
        if not runs:
            raise HTTPException(403, "当前服务未开放任务执行")
        try:
            return await runs.skill_options(targetId, adapter)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.post("/api/local-sessions/tasks/{task_id}/prewarm")
    async def task_prewarm(task_id: str, targetId: str, adapter: str):
        task = task_store.get(task_id)
        if not managed(task) or task['disposition'] != 'active':
            raise HTTPException(409, '仅可为活动的看板任务准备连接')
        if not runs:
            raise HTTPException(403, '当前服务未开放任务执行')
        if task.get('nativeSource') or task.get('branchSource'):
            return {'accepted': False}
        try:
            return {'accepted': await runs.prewarm(targetId, adapter)}
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/command-options")
    async def task_command_options(task_id: str, targetId: str, adapter: str):
        task = task_store.get(task_id)
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅可为活动的看板任务读取命令目录")
        if not runs:
            raise HTTPException(403, "当前服务未开放任务执行")
        try:
            return await runs.command_options(targetId, adapter)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/tasks/{task_id}/agent-options")
    async def task_agent_options(task_id: str, targetId: str, adapter: str):
        task = task_store.get(task_id)
        if not managed(task) or task["disposition"] != "active":
            raise HTTPException(409, "仅可为活动的看板任务读取角色目录")
        if not runs:
            raise HTTPException(403, "当前服务未开放任务执行")
        try:
            return await runs.agent_options(targetId, adapter)
        except ValueError as error:
            raise HTTPException(422, str(error)) from None

    @app.get("/api/local-sessions/{session_id}/models")
    def models(session_id: str):
        with gate:
            if session_id not in catalog.records:
                catalog.refresh()
            record = catalog.records.get(session_id)
            if not record:
                raise HTTPException(404, "未找到原会话，请刷新列表")
            card = record["card"].copy()
        # A slow native model-list command must not block messages or board refresh.
        return model_choices.read(card, catalog.home)

    @app.get("/api/local-sessions/statusline/{tool}/{native_id}")
    def statusline_history(tool: Literal["codex", "claude"], native_id: str,
                           scope: str = Query(pattern=r"^[0-9a-f]{64}$"),
                           before: str | None = Query(default=None, max_length=2000), limit: int = Query(default=60, ge=1, le=100)):
        from uuid import UUID

        try:
            if str(UUID(native_id)) != native_id:
                raise ValueError
        except ValueError:
            raise HTTPException(422, "原会话标识无效") from None
        with gate:
            try:
                result = catalog.statusline_history(tool, native_id, scope, before=before, limit=limit)
            except HistoryChanged as error:
                raise HTTPException(409, str(error)) from None
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            except (OSError, RuntimeError, sqlite3.Error):
                raise HTTPException(503, "原会话历史暂不可读") from None
        if result is None:
            raise HTTPException(404, "当前看板来源中没有可核对的会话，请检查会话目录和项目是否匹配")
        return result

    @app.get("/api/local-sessions/{session_id}/messages")
    def messages(session_id: str, before: str | None = Query(default=None, max_length=2000), limit: int = Query(default=60, ge=1, le=100)):
        with gate:
            if session_id not in catalog.records:
                catalog.refresh()
            if session_id not in catalog.records:
                raise HTTPException(404, "未找到会话，请刷新列表")
            try:
                result = catalog.messages(session_id, before=before, limit=limit)
                return {**result, "session": session_state(result["session"], replies.latest_by_session().get(session_id))}
            except HistoryChanged as error:
                raise HTTPException(409, str(error)) from None
            except ValueError as error:
                raise HTTPException(422, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, "暂时不能读取该会话记录") from None

    @app.get('/api/local-sessions/{session_id}/tool-detail')
    def history_tool_detail(session_id: str, messageId: str = Query(max_length=160), partId: str = Query(max_length=200),
                            window: Literal['head', 'tail'] = 'tail', cursor: str | None = Query(default=None, max_length=200)):
        with gate:
            if session_id not in catalog.records:
                raise HTTPException(404, '未找到原会话，请刷新列表')
            try:
                return catalog.tool_detail(session_id, messageId, partId, output_window=window, output_cursor=cursor)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, '原工具记录暂不可读') from None

    message_updates = {}

    @app.get("/api/local-sessions/{session_id}/messages/events")
    async def message_events(session_id: str, limit: Literal["4", "60"] = "60"):
        # Validate before sending headers. Full conversation and card-tail
        # subscribers use different windows and share each matching reader.
        count = int(limit)
        await asyncio.to_thread(messages, session_id, None, count)
        key = (session_id, limit)
        updates = message_updates.get(key)
        if updates is None:
            updates = BoardUpdates(lambda: messages(session_id, None, count), interval=1, event="messages")
            message_updates[key] = updates

        async def events():
            try:
                async for event in updates.events():
                    yield event
            finally:
                if not updates.listeners and message_updates.get(key) is updates:
                    message_updates.pop(key, None)

        return StreamingResponse(events(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no"})

    @app.post("/api/local-sessions/tasks/{task_id}/codex-live/interrupt")
    def interrupt_codex_live(task_id: str, payload: CodexLiveInterrupt):
        if not enable_replies or not payload.confirm:
            raise HTTPException(403, "需启用本地回复并确认停止原会话")
        with gate:
            task = task_store.get(task_id)
            if (not task or task.get("source") != "session" or task.get("tool") != "codex"
                    or task.get("disposition") != "active" or task.get("nativeSource")
                    or (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS
                    or task.get("revision") != payload.revision):
                raise HTTPException(409, "任务已变化，请刷新后重新确认")
            sid = task.get("sessionId")
            bridge = getattr(catalog, "codex_live", None)
            if not bridge or not isinstance(sid, str) or not sid.startswith("codex:"):
                raise HTTPException(409, "原 Codex 会话连接不可用")
            if agent_terminals.owned(sid) or task_store.adopted_session(sid):
                raise HTTPException(409, "该会话已由看板原生执行器接管，请在原生视图停止")
            if (replies.latest_by_session().get(sid) or {}).get("status") == "running":
                raise HTTPException(409, "看板正在投递消息，请先核验投递状态")
            try:
                record = catalog.records.get(sid) or {}
                card = record.get("card")
                profile = getattr(catalog, "codex_profile", None)
                prefix = f"codex:profile-{profile}:" if profile else "codex:"
                if (catalog.process_error or not card or card.get("id") != sid or card.get("tool") != "codex"
                        or sid != prefix + str(card.get("nativeId") or "") or not card.get("liveCanInterrupt")
                        or card.get("liveTurnId") != payload.expectedTurnId):
                    raise HTTPException(409, "原会话或轮次已变化，请刷新后重新确认")
                result = bridge.interrupt(card["nativeId"], payload.expectedTurnId)
            except HTTPException:
                raise
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except Exception:
                raise HTTPException(503, "停止请求结果未确认，请刷新原会话核验") from None
            return {"taskId": task_id, "sessionId": sid, **result}

    @app.post("/api/local-sessions/{session_id}/replies", status_code=202)
    def reply(session_id: str, payload: ReplyInput):
        if not enable_replies or not payload.confirm:
            raise HTTPException(403, "需启用本地回复，并确认发送到所选原会话")
        if not payload.text.strip():
            raise HTTPException(422, "请输入回复内容")
        with gate:
            # A repeated request returns its receipt, never another model call.
            try:
                existing = replies.lookup(payload.requestId, session_id, payload.text, payload.model)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            if existing:
                return existing
            if agent_terminals.owned(session_id):
                raise HTTPException(409, "原生 CLI 已连接，请在原生 CLI 视图输入")
            if task_store.adopted_session(session_id):
                raise HTTPException(409, "此原会话已接入看板，请使用本卡的原生任务输入区")
            catalog.refresh()
            record = catalog.records.get(session_id)
            if not record:
                raise HTTPException(404, "未找到原会话")
            if not record["card"]["replySupported"]:
                raise HTTPException(409, record["card"]["replyReason"])
            card = record["card"]
            if payload.mode != card.get("replyMode", "resume"):
                raise HTTPException(409, "会话连接方式已变化，请刷新并重新确认")
            if payload.mode == "steer" and payload.expectedTurnId != card.get("liveTurnId"):
                raise HTTPException(409, "原轮次已变化，消息未发送，请刷新后确认")
            if payload.mode == "live-start" and payload.expectedTurnId is not None:
                raise HTTPException(409, "原会话轮次已变化，请刷新后重新确认")
            try:
                return replies.submit(record["card"], catalog.home, payload.text, payload.requestId, payload.model)
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, "无法保存投递回执，本次未启动 CLI") from None

    @app.post("/api/local-sessions/{session_id}/reply-review")
    def review_reply(session_id: str, payload: ReplyReview):
        if not enable_replies or not payload.confirm:
            raise HTTPException(403, "需启用本地回复并确认已在原会话核验")
        if bool(payload.requestId) == bool(payload.receiptId):
            raise HTTPException(422, "请选择一个回执身份")
        with gate:
            job = replies.get_request(session_id, payload.requestId) if payload.requestId else replies.get(payload.receiptId)
            if not job or job.get("sessionId") != session_id:
                raise HTTPException(404, "未找到该会话的回执")
            if job["status"] != "reviewed":
                catalog.refresh()
                record = catalog.records.get(session_id)
                if not record:
                    raise HTTPException(404, "未找到原会话")
                card = record["card"]
                if catalog.process_error or not card.get("replySupported") or card.get("active") or card.get("status") == "running":
                    raise HTTPException(409, "原会话可能仍被占用或状态不可读，请先在原端处理")
            try:
                return replies.review(session_id, payload.note.strip(), request_id=payload.requestId, job_id=payload.receiptId)
            except KeyError:
                raise HTTPException(404, "未找到该会话的回执") from None
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, "核验记录保存失败，请重新读取；不会自动发送") from None

    @app.post("/api/local-sessions/{session_id}/reply-review-missing")
    def review_missing_reply(session_id: str, payload: MissingReplyReview):
        if not enable_replies or not payload.confirm:
            raise HTTPException(403, "需启用本地回复并确认已在原会话核验")
        if payload.model and not MODEL_ID.fullmatch(payload.model):
            raise HTTPException(422, "模型标识不合法")
        with gate:
            if task_store.adopted_session(session_id):
                raise HTTPException(409, "原会话已接入看板，请先核验接入任务")
            catalog.refresh()
            record = catalog.records.get(session_id)
            if not record:
                raise HTTPException(404, "未找到原会话")
            card = record["card"]
            if catalog.process_error or not card.get("replySupported") or card.get("active") or card.get("status") == "running":
                raise HTTPException(409, "原会话可能仍被占用或状态不可读，请先在原端处理")
            try:
                return replies.review_missing(session_id, payload.requestId, payload.text, payload.model, payload.note.strip())
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            except (OSError, sqlite3.Error):
                raise HTTPException(503, "核验记录保存失败，请重新读取；不会自动发送") from None

    @app.get("/api/local-sessions/{session_id}/reply-requests/{request_id}")
    def reply_request(session_id: str, request_id: str):
        job = replies.get_request(session_id, request_id)
        if not job:
            raise HTTPException(404, "未找到该请求回执；不代表消息未送达，请检查原会话，不要重复发送")
        return job

    @app.get("/api/local-sessions-replies/{job_id}")
    def receipt(job_id: str, request: Request):
        if request.headers.get("x-local-session-token") != token:
            raise HTTPException(401, "请重新连接")
        job = replies.get(job_id)
        if not job:
            raise HTTPException(404, "回执不存在或服务已重启；请检查原会话，勿自动重发")
        return replies.public(job)

    @app.post("/api/local-sessions-replies/{job_id}/cancel")
    def cancel_reply(job_id: str, payload: RunCancel, request: Request):
        receipt(job_id, request)
        if not enable_replies or not payload.confirm:
            raise HTTPException(403, "需启用本地回复，并确认停止本轮续聊")
        try:
            return replies.cancel(job_id)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "停止结果待核验，请读取本轮状态；不会重复发送") from None

    @app.get("/api/local-sessions-replies/{job_id}/events")
    async def receipt_events(job_id: str, request: Request):
        receipt(job_id, request)  # Same local-token and receipt checks as GET.

        async def events():
            previous = None
            heartbeat = time.monotonic()
            while not await request.is_disconnected():
                value = replies.get(job_id)
                if value is None:
                    yield 'event: unavailable\ndata: {}\n\n'
                    return
                if value != previous:
                    previous = value
                    yield "event: receipt\ndata: " + json.dumps(value, ensure_ascii=False) + "\n\n"
                    heartbeat = time.monotonic()
                if value["status"] != "running":
                    yield 'event: end\ndata: {}\n\n'
                    return
                if time.monotonic() - heartbeat >= 15:
                    yield ": keepalive\n\n"
                    heartbeat = time.monotonic()
                await asyncio.sleep(0.15)

        return StreamingResponse(events(), media_type="text/event-stream", headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"})

    @app.get("/")
    def index():
        return RedirectResponse("/mod-runtime/workflow-center/?workspace=sessions&source=local")

    if frontend_dist:
        app.mount("/mod-runtime/workflow-center", StaticFiles(directory=frontend_dist, html=True))
    return app
