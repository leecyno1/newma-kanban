"""Bind a native history card to a Gateway PTY, without starting on read."""
from pathlib import Path
from functools import partial
import sqlite3

import anyio
from fastapi import HTTPException
from pydantic import BaseModel, Field

from .catalog import executable
from .tasks import BLOCKED_RUNS, managed


class AgentTerminalStart(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    requestId: str = Field(pattern=r"^[a-zA-Z0-9-]{8,100}$")
    confirm: bool = False


class NativeWorkspaceAccess(BaseModel):
    model_config = {"extra": "forbid"}
    revision: int = Field(ge=1)
    workspace: str = Field(min_length=1, max_length=4096)
    allow: bool
    confirm: bool = False


class NativeObservation(BaseModel):
    model_config = {"extra": "forbid"}
    nativeId: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$")
    cwd: str = Field(min_length=1, max_length=4096)
    model: str | None = Field(default=None, max_length=300)
    observedAt: int = Field(ge=0)


class AgentTerminalFollow(AgentTerminalStart):
    terminalId: str = Field(min_length=1, max_length=200)
    observation: NativeObservation
    authorizeTarget: bool = False


class FollowInProgress(ValueError):
    """A confirmed request may still complete; this is not a definitive rejection."""


class TerminalUnavailable(ValueError):
    def __init__(self, reason, code, next_step, workspace=None, authorization=None):
        super().__init__(reason)
        self.guidance = {"code": code, "nextStep": next_step}
        if workspace is not None:
            self.guidance["workspace"] = str(workspace)
        self.authorization = authorization


class AgentTerminals:
    def __init__(self, manager, catalog, tasks, targets, replies, gate, source_live=None, *, attachment_input=False,
                 allow_workspace_access=False):
        self.manager, self.catalog, self.tasks = manager, catalog, tasks
        self.targets, self.replies, self.gate, self.source_live = targets, replies, gate, source_live
        self.attachment_input = attachment_input
        self.starting = {}  # Reserved under the same gate as reply/adoption, before awaiting PTY spawn.
        self.allow_workspace_access = bool(allow_workspace_access and manager
            and callable(getattr(manager, "set_native_workspace_authorizer", None)))
        if self.allow_workspace_access:
            manager.set_native_workspace_authorizer(self.workspace_authorized)

    def workspace_authorized(self, scope, workspace, agent):
        """No directory-wide or cross-card permission is added to the Gateway."""
        if not self.allow_workspace_access:
            return False
        task = self.tasks.get(scope[0])
        target = self.targets.get(scope[1], {})
        access = (task or {}).get("nativeTerminalAccess")
        return bool(task and not managed(task)
            and task.get("source") == "session" and task.get("disposition") == "active"
            and access and access == {"sessionId": task.get("sessionId"), "tool": task.get("tool"),
                "nativeId": agent.get("nativeId"), "workspace": workspace, "targetId": scope[1]}
            and agent.get("tool") == task.get("tool") and target.get("workspace")
            and str(Path(target["workspace"]).resolve()) == workspace)

    def owned(self, session_id):
        if session_id in self.starting:
            return True
        if self.manager and any(s.status == "running" and s.agent
                and self.session_id(s) == session_id for s in list(getattr(self.manager, "sessions", {}).values())):
            return True
        record = getattr(self.catalog, "records", {}).get(session_id)
        owns_agent = getattr(self.manager, "agent_owned", None)
        return bool(record and callable(owns_agent) and owns_agent(record["card"]["tool"], record["card"]["nativeId"]))

    def session_id(self, terminal):
        task = self.tasks.get(terminal.scope[0])
        return (task or {}).get("sessionId")

    def active_tasks(self):
        return {value[0] for value in self.starting.values()}

    def resolve(self, task_id, *, require_access=True, refresh=True):
        task = self.tasks.get(task_id)
        if not task or managed(task) or task.get("source") != "session" or task.get("disposition") != "active":
            raise TerminalUnavailable("请在活动的原会话卡片使用；已接入任务继续使用原任务通道", "inactive-card",
                "返回对话，使用已接入任务的执行入口；归档或删除的卡片须先恢复。")
        if not self.manager or not self.manager.supported or not callable(getattr(self.manager, "start_agent", None)):
            raise TerminalUnavailable("当前 Gateway 尚未启用原生 CLI 终端", "terminal-disabled",
                "需由本地启动器启用原生终端并受控重载接入服务；重新读取状态不会启用服务，也不会启动 CLI。")
        try:
            if refresh:
                self.catalog.refresh_session(task.get("sessionId"))
        except (OSError, ValueError, sqlite3.Error):
            raise TerminalUnavailable("原会话存储暂不可读", "session-unavailable",
                "稍后重新读取状态；保留原会话、历史和草稿，不会自动启动或发送。") from None
        record = self.catalog.records.get(task.get("sessionId"))
        if not record or record["card"].get("tool") != task.get("tool"):
            raise TerminalUnavailable("原会话身份不可核验", "session-unverified",
                "先刷新看板并核对原会话是否仍存在；不要新建同名会话代替，也不要重复恢复。")
        card = record["card"]
        if card["tool"] not in {"codex", "claude", "qoder", "hermes", "opencode"}:
            raise TerminalUnavailable("此工具尚无原生 CLI 恢复接入", "tool-unsupported",
                "返回对话查看历史和原应用入口；此入口不会用其他 CLI 代替原工具。")
        if card["tool"] == "opencode" and (self.source_live or not card.get("resumeCommand")):
            raise TerminalUnavailable("此 OpenCode 会话请使用已连接的原端通道", "source-channel",
                "返回对话，使用原端连接继续此会话；不再启动第二个 CLI。")
        if card["tool"] == "codex" and record.get("source") not in {"cli", "exec"}:
            raise TerminalUnavailable("IDE 会话请先使用原端连接；此入口仅恢复原生 CLI 会话", "ide-session",
                "返回对话使用原端连接，或展开“接入看板完整交互”核验接入条件；需要你明确确认，不会自动接入或发送。")
        path = Path(card.get("cwd") or "")
        if not card.get("cwd") or not path.is_absolute() or not path.is_dir():
            raise TerminalUnavailable("原工程目录不可用", "workspace-unavailable",
                "检查原工程是否已移动、外置磁盘是否挂载；恢复原目录后重新读取状态。不会改用其他工程。")
        matches = [(key, target) for key, target in self.targets.items() if target.get("workspace")
            and Path(target["workspace"]).resolve() == path.resolve()]
        match = next((item for item in matches if item[1].get("editable")), matches[0] if matches else None)
        target_id = match[0] if match else None
        approved = target_id and self.workspace_authorized((task_id, target_id), str(path.resolve()),
            {"tool": card["tool"], "nativeId": card["nativeId"]})
        if target_id is None or require_access and not (match[1].get("editable") or approved):
            authorization = {"workspace": str(path.resolve()), "revision": task["revision"]} if self.allow_workspace_access and match else None
            raise TerminalUnavailable("原工程未开放本地执行，请先配置看板工程目录", "workspace-not-enabled",
                "可在下方只授权当前卡片的原会话和原工程；不开放其他会话、普通 Shell 或文件编辑。授权不启动 CLI，之后仍需另行确认启动。" if authorization else
                "将下方原工程加入执行目录白名单并明确开放本地执行，再由启动器受控重载接入服务。刷新工程只发现只读目录，不会授权执行；配置完成后重新读取状态，再由你确认启动。",
                path.resolve(), authorization)
        return task, card, target_id, path.resolve()

    def set_workspace_access(self, task_id, payload):
        with self.gate:
            if not self.allow_workspace_access:
                raise ValueError("当前服务未启用单会话工程授权")
            if payload.allow:
                task, card, target_id, workspace = self.resolve(task_id, require_access=False)
                if str(workspace) != payload.workspace:
                    raise ValueError("原工程目录已变化，请读取状态后重新确认")
                reason = self.blocked(task, card)
                if reason:
                    raise ValueError(reason)
                permission = {"sessionId": task["sessionId"], "tool": card["tool"], "nativeId": card["nativeId"],
                    "workspace": str(workspace), "targetId": target_id}
            else:
                task = self.tasks.get(task_id)
                permission = None
                if not task or (task.get("nativeTerminalAccess") or {}).get("workspace") != payload.workspace:
                    raise ValueError("本卡授权已变化，请读取状态后重新确认")
                if self.owned(task.get("sessionId")):
                    raise ValueError("请先明确停止本卡原生会话，再撤销授权")
            self.tasks.set_native_terminal_access(task_id, payload.revision, permission)
            return self.view(task_id)

    def connection_scope(self, task_id, target_id, terminal_id):
        # Only an already-created native PTY can use raw history card routes.
        with self.gate:
            task, card, current_target, workspace = self.resolve(task_id)
            terminal = self.manager.get((task_id, target_id), terminal_id)
            if current_target != target_id or terminal.agent != {"tool": card["tool"], "nativeId": card["nativeId"]}:
                raise ValueError("终端与当前原会话不一致")
            return (task_id, target_id), str(workspace)

    def view(self, task_id):
        with self.gate:
            try:
                task, card, target_id, workspace = self.resolve(task_id)
                terminals = [s for s in self.manager.list((task_id, target_id))
                    if s.get("agent") == {"tool": card["tool"], "nativeId": card["nativeId"]}]
                terminal = next((s for s in terminals if s["status"] == "running"), terminals[-1] if terminals else None)
                reason = self.blocked(task, card) if not terminal or terminal["status"] != "running" else ""
                return dict(supported=True, reason=reason, canStart=not reason, revision=task["revision"],
                    targetId=target_id, tool=card["tool"], nativeId=card["nativeId"], terminal=terminal,
                    followSupported=(card["tool"] == "claude" or card["tool"] == "opencode"
                        and bool(terminal and terminal.get("nativeSessionEvents")))
                        and callable(getattr(self.manager, "rebind_agent", None)),
                    followWorkspaceAccess=self.allow_workspace_access,
                    starting=task["sessionId"] in self.starting, attachmentInput=self.attachment_input,
                    **({"workspaceAccess": {"workspace": str(workspace), "revision": task["revision"]}}
                       if self.allow_workspace_access and task.get("nativeTerminalAccess") else {}))
            except ValueError as error:
                return dict(supported=False, canStart=False, reason=str(error), terminal=None,
                    **({"guidance": error.guidance} if isinstance(error, TerminalUnavailable) else {}),
                    **({"authorization": error.authorization} if isinstance(error, TerminalUnavailable) and error.authorization else {}))

    def blocked(self, task, card):
        if task["sessionId"] in self.starting:
            return "原生会话正在启动，请读取状态，不要重复恢复"
        if self.owned(task["sessionId"]):
            return "原会话已由另一张卡片连接"
        job = self.replies.latest_by_session().get(task["sessionId"])
        if job and job["status"] in {"running", "unconfirmed", "delivered"}:
            return "上一轮投递仍在执行或待核验，请先处理"
        if (task.get("currentRun") or {}).get("status") in BLOCKED_RUNS or self.tasks.adopted_session(task["sessionId"]):
            return "原会话已有看板执行所有者，请使用原任务通道"
        if self.catalog.process_error or card.get("active") or self.catalog.conflict(card):
            return "原工具或同工程仍在运行，暂不重复恢复；请先在原窗口处理"
        if not executable(card["tool"], self.catalog.home):
            return "原生 CLI 未安装"
        return ""

    async def start(self, task_id, payload):
        # Catalog scans and the common submission gate must not block PTY I/O.
        return await anyio.to_thread.run_sync(self._start, task_id, payload)

    def follow_receipt(self, task_id, terminal_id, request_id):
        """Read the last confirmed move; never repeat a lost POST or start a worker."""
        with self.gate:
            _, card, target_id, _ = self.resolve(task_id)
            terminal = getattr(self.manager, "sessions", {}).get(terminal_id)
            binding = getattr(terminal, "last_binding", None)
            if not binding or binding.get("fromScope") != [task_id, target_id] or binding.get("requestId") != request_id:
                return None
            next_scope = binding["toScope"]
            task, next_card, next_target, _ = self.resolve(next_scope[0])
            if (card["tool"] not in {"claude", "opencode"} or next_card["tool"] != card["tool"]
                    or next_target != target_id or next_scope != [task["id"], target_id]
                    or terminal.scope != tuple(next_scope) or terminal.agent != binding["agent"]
                    or terminal.agent != {"tool": next_card["tool"], "nativeId": next_card["nativeId"]}):
                raise ValueError("跟随结果已变化，请打开目标卡片核验；不会重复迁移")
            return {"task": self.tasks.get(task["id"], [next_card]), "targetId": target_id, "terminal": terminal.info()}

    async def follow(self, task_id, payload):
        return await anyio.to_thread.run_sync(self._follow, task_id, payload)

    def _follow(self, task_id, payload):
        with self.gate:
            session = getattr(self.manager, "sessions", {}).get(payload.terminalId)
            binding = getattr(session, "last_binding", None)
            previous = self.follow_receipt(task_id, payload.terminalId, payload.requestId) if binding and (
                binding.get("fromScope", [None])[0] == task_id and binding.get("requestId") == payload.requestId) else None
            if previous:
                if previous["terminal"].get("lastBinding", {}).get("observation") != payload.observation.model_dump(exclude_none=True):
                    raise ValueError("请求已用于另一份会话观察，请读取原跟随结果")
                return previous
            task, card, target_id, workspace = self.resolve(task_id)
            if task["revision"] != payload.revision:
                raise ValueError("卡片已变化，请刷新后重新确认")
            if card["tool"] not in {"claude", "opencode"} or not callable(getattr(self.manager, "rebind_agent", None)):
                raise ValueError("当前工具尚无可核验的前台会话跟随协议")
            if task["sessionId"] in self.starting:
                raise FollowInProgress("本卡原生连接正在变更，请先读取状态")
            scope = (task_id, target_id)
            terminal = self.manager.get(scope, payload.terminalId)
            observation = payload.observation.model_dump(exclude_none=True)
            events = getattr(terminal, "native_events", None)
            if (terminal.status != "running" or terminal.agent != {"tool": card["tool"], "nativeId": card["nativeId"]}
                    or card["tool"] == "opencode" and not terminal.info().get("nativeSessionEvents")
                    or not events or events.read(force=True) != observation):
                raise ValueError("原生会话已变化，请重新核验后跟随")
            if observation["nativeId"] == card["nativeId"] or observation["cwd"] != str(workspace):
                raise ValueError("只能跟随同一工程中的另一原会话；旧卡历史未改动")
            session_id = card["id"].rsplit(":", 1)[0] + ":" + observation["nativeId"]
            new_card = self.catalog.refresh_session(session_id)
            record = self.catalog.records.get(session_id)
            source_verified = bool(record and (record.get("source") == "cli" if card["tool"] == "claude" else
                record.get("db") and Path(record["db"]).resolve().parent == self.catalog.opencode_root.resolve()))
            if not new_card or not source_verified or new_card["tool"] != card["tool"] or new_card["cwd"] != str(workspace):
                raise ValueError("目标原生 CLI 历史尚不可核验，请稍后读取状态；不会新建替代会话")
            # Only the worker being moved may be excluded from process conflicts.
            pid = terminal.info().get("agentPid") or getattr(getattr(terminal, "process", None), "pid", None)
            if not pid or self.catalog.process_error or self.catalog.conflict(new_card, ignored_pids=(pid,)):
                raise ValueError("目标原会话或同工程还有其他进程，请先在原窗口核验")
            destination = self.tasks.session_task(session_id)
            if not destination:
                if not self.targets[target_id].get("editable") and not (self.allow_workspace_access and payload.authorizeTarget):
                    raise ValueError("请先刷新看板，并在目标卡片明确授权原工程；不继承旧卡授权")
                self.tasks.sync([new_card])  # Discovery is only a side effect of an explicit confirmed POST.
                destination = self.tasks.session_task(session_id)
            destination, target_card, next_target, _ = self.resolve(destination["id"], require_access=False, refresh=False)
            if next_target != target_id or target_card["tool"] != card["tool"] or target_card["nativeId"] != observation["nativeId"]:
                raise ValueError("目标卡片与当前原生会话不一致")
            job = self.replies.latest_by_session().get(session_id)
            if (session_id in self.starting or job and job["status"] in {"running", "unconfirmed", "delivered"}
                    or (destination.get("currentRun") or {}).get("status") in BLOCKED_RUNS
                    or self.tasks.adopted_session(session_id)):
                raise ValueError("目标卡片已有执行或待核验投递，请先处理")
            permission = {"sessionId": session_id, "tool": card["tool"], "nativeId": observation["nativeId"],
                "workspace": str(workspace), "targetId": target_id}
            if not self.targets[target_id].get("editable") and not self.workspace_authorized(
                    (destination["id"], target_id), str(workspace), {"tool": card["tool"], "nativeId": observation["nativeId"]}):
                if not self.allow_workspace_access or not payload.authorizeTarget:
                    raise ValueError("目标卡片尚未授权原工程；请单独勾选授权目标卡片，不继承旧卡权限")
                # This is a separate explicit permission, not an inherited old-card grant.
                # It remains recorded even if the subsequent move needs readback.
                self.tasks.set_native_terminal_access(destination["id"], destination["revision"], permission)
            next_scope = (destination["id"], target_id)
            self.starting[task["sessionId"]] = scope
            self.starting[session_id] = next_scope
        try:
            # Never hold the thread gate while asking the event loop to move a PTY.
            # Both cards stay reserved against concurrent replies/adoption/organizing.
            info = anyio.from_thread.run(partial(self.manager.rebind_agent, scope, terminal.id,
                next_scope, observation["nativeId"], observation, payload.requestId))
            with self.gate:
                return {"task": self.tasks.get(destination["id"], [target_card]), "targetId": target_id, "terminal": info}
        finally:
            with self.gate:
                self.starting.pop(task["sessionId"], None)
                self.starting.pop(session_id, None)

    def _start(self, task_id, payload):
        with self.gate:
            task, card, target_id, workspace = self.resolve(task_id)
            scope = (task_id, target_id)
            # Repeated confirmed request reads its original result, including an exited process.
            previous = self.manager.requests.get((scope, payload.requestId))
            if previous:
                terminal = self.manager.get(scope, previous)
                if terminal.agent != {"tool": card["tool"], "nativeId": card["nativeId"]}:
                    raise ValueError("请求已用于其他终端")
                return terminal.info()
            if task["revision"] != payload.revision:
                raise ValueError("卡片已变化，请刷新后重新确认")
            existing = next((s for s in self.manager.list(scope) if s["status"] == "running" and s.get("agent")
                == {"tool": card["tool"], "nativeId": card["nativeId"]}), None)
            if existing:
                return existing
            reason = self.blocked(task, card)
            if reason:
                raise ValueError(reason)
            binary = executable(card["tool"], self.catalog.home)
            self.starting[task["sessionId"]] = scope
        try:
            return anyio.from_thread.run(partial(self.manager.start_agent,
                scope, workspace, payload.requestId, card["tool"], card["nativeId"], binary,
                codex_home=getattr(self.catalog, "codex_root", None)))
        finally:
            with self.gate:
                self.starting.pop(task["sessionId"], None)


def install_agent_terminal_routes(app, access):
    base = "/api/local-sessions/tasks/{task_id}/agent-terminal"

    @app.get(base)
    def view(task_id: str):
        return access.view(task_id)

    @app.post(base, status_code=201)
    async def start(task_id: str, payload: AgentTerminalStart):
        if not payload.confirm:
            raise HTTPException(403, "请明确确认恢复原生 CLI 会话")
        try:
            return await access.start(task_id, payload)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except OSError:
            raise HTTPException(503, "启动结果未确认，请读取原生会话状态；不会自动重试") from None

    @app.post(base + "/workspace-access")
    def workspace_access(task_id: str, payload: NativeWorkspaceAccess):
        if not payload.confirm:
            raise HTTPException(403, "请明确确认本卡原工程授权变更")
        try:
            return access.set_workspace_access(task_id, payload)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.get(base + "/follow")
    def follow_receipt(task_id: str, terminalId: str, requestId: str):
        try:
            return access.follow_receipt(task_id, terminalId, requestId)
        except ValueError as error:
            raise HTTPException(409, str(error)) from None

    @app.post(base + "/follow")
    async def follow(task_id: str, payload: AgentTerminalFollow):
        if not payload.confirm:
            raise HTTPException(403, "请明确确认跟随原生会话；原卡历史不会合并")
        try:
            return await access.follow(task_id, payload)
        except FollowInProgress as error:
            raise HTTPException(425, str(error)) from None
        except ValueError as error:
            raise HTTPException(409, str(error)) from None
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "跟随结果未确认，请读取跟随结果；不会自动重试或新建进程") from None
