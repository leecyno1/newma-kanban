"""Local-only candidate assembly. Reuses Desk Gateway; no public Gateway routes."""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import shutil
import stat
import sys
import threading
from collections.abc import Mapping
from contextlib import asynccontextmanager, closing
from pathlib import Path

import uvicorn

DESK_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(DESK_ROOT / "services/api"))

from vibe_visualization_api.agent_gateway.adapters.local_cli import LocalCliAgentAdapter
from vibe_visualization_api.agent_gateway.adapters.codex_native import CodexNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.codex_history_revert import supported_binary as codex_history_revert_supported
from vibe_visualization_api.agent_gateway.adapters.claude_native import ClaudeNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.opencode_native import OpenCodeNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.opencode_history import OpenCodeHistory
from vibe_visualization_api.agent_gateway.adapters.opencode_live import OpenCodeLive, OpenCodePermissionsUnavailable
from vibe_visualization_api.agent_gateway.adapters.opencode_live_receipts import ReliableOpenCodeLive
from vibe_visualization_api.agent_gateway.adapters.hermes_native import HermesNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.hermes_launch_policy import HermesIsolatedFactory, HermesOwnedProfiles, configured_model_choice, read_provider_config
from vibe_visualization_api.agent_gateway.adapters.qoder_native import QoderNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.qoder_interactive import QoderInteractiveProcess
from vibe_visualization_api.agent_gateway.adapters.qoder_compaction import QoderCompactProcess
from vibe_visualization_api.agent_gateway.adapters.qoder_profile import QoderProfileFactory, QoderSourceProfile
from vibe_visualization_api.agent_gateway.adapters.qoder_models import discover_models as discover_qoder_models
from vibe_visualization_api.agent_gateway.adapters.openclaw_gateway import OpenClawGateway
from vibe_visualization_api.agent_gateway.adapters.openclaw_managed import ManagedOpenClaw
from vibe_visualization_api.agent_gateway.adapters.openclaw_native import OpenClawNativeAdapter
from vibe_visualization_api.agent_gateway.adapters.opencode_provider import from_claude
from vibe_visualization_api.agent_gateway.adapters.native_mcp import NativeMcpRegistry
from vibe_visualization_api.agent_gateway.conversation_store import AgentConversationStore
from vibe_visualization_api.agent_gateway.event_bus import TaskEventBus
from vibe_visualization_api.agent_gateway.models import AgentTaskCreate
from vibe_visualization_api.agent_gateway.registry import AgentAdapterRegistry
from vibe_visualization_api.agent_gateway.service import AgentTaskService
from vibe_visualization_api.agent_gateway.store import TaskStore as GatewayStore
from vibe_visualization_api.agent_gateway.terminals import TerminalManager
from vibe_visualization_api.agent_gateway.durable_terminals import DurableTerminalManager
from vibe_visualization_api.agent_gateway.language_service import LanguageServiceManager
from vibe_visualization_api.kanban_settings import KanbanSettings


def opencode_source_root(home, environment):
    data_home = environment.get("XDG_DATA_HOME", "")
    return ((Path(data_home) if data_home and Path(data_home).is_absolute() else Path(home) / ".local/share") / "opencode")


class BoardOpenCodeConnection(OpenCodeLive):
    async def _request(self, method, path, workspace, body=None, *, query=None, include_headers=False):
        data = await super()._request(method, path, workspace, body, query=query, include_headers=include_headers)
        if method == "GET" and path == "/permission" and isinstance(data, list):
            # The display adapter omits unprojectable approvals. Their presence cannot prove idle.
            if any(not isinstance(row, dict) or not row.get("sessionID") or not isinstance(row["sessionID"], str)
                   or not isinstance(row.get("id"), str) or not re.fullmatch(r"per_[A-Za-z0-9_-]{1,250}", row["id"])
                   or not isinstance(row.get("permission"), str) for row in data):
                raise OpenCodePermissionsUnavailable("原 OpenCode 待审批列表暂不可核验")
        return data


class BoardOpenCodeLive(ReliableOpenCodeLive):
    """A legacy receipt identifies the endpoint, but does not identify its database."""
    def __init__(self, connection, receipt_path, store_scope):
        self.store_scope = store_scope
        super().__init__(connection, receipt_path, service_id="opencode-db:" + store_scope)
        with closing(self._connect()) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS board_opencode_legacy_reviews (
                store_scope TEXT, request_id TEXT, status TEXT,
                PRIMARY KEY(store_scope,request_id,status))""")

    def _pending_legacy(self, db, session, workspace):
        rows = db.execute("""SELECT r.request_id,r.status FROM opencode_live_receipts r
            WHERE r.service_id NOT LIKE 'opencode-db:%' AND r.session_id=? AND r.workspace=?
            AND (r.status='unconfirmed' OR (r.operation='send' AND r.status='delivered'))
            AND NOT EXISTS (SELECT 1 FROM board_opencode_legacy_reviews a
                WHERE a.store_scope=? AND a.request_id=r.request_id AND a.status=r.status)
            ORDER BY r.request_id""", (session, str(workspace), self.store_scope))
        return [tuple(row) for row in rows]

    def _review_token(self, session, workspace, rows):
        if rows:
            data = json.dumps([self.store_scope, session, str(workspace), rows])
            return hashlib.sha256(data.encode()).hexdigest()
        return None

    def legacy_pending(self, session, workspace):
        with closing(self._connect()) as db:
            return self._review_token(session, workspace, self._pending_legacy(db, session, workspace))

    async def acknowledge_legacy(self, session, workspace, *, target_id, confirm):
        if not confirm:
            raise ValueError("请先核验旧版回执")
        snapshot = await self.view(session, workspace)
        if (snapshot["status"] != "idle" or snapshot["pendingDelivery"] or snapshot["permissions"]
                or snapshot["pendingQuestions"] or snapshot["unconfirmedApprovals"] or snapshot["unconfirmedQuestions"]):
            raise ValueError("当前原端仍有执行或待处理事项，请先核验")
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            rows = self._pending_legacy(db, session, workspace)
            if target_id != self._review_token(session, workspace, rows):
                raise ValueError("待核验的旧版记录已变化，请刷新")
            db.executemany("INSERT INTO board_opencode_legacy_reviews VALUES (?,?,?)",
                           [(self.store_scope, rid, status) for rid, status in rows])
        return {"status": "acknowledged", "operation": "legacy", "sessionId": session, "targetId": target_id}


class BoardOpenCodeSource:
    """Pin the first available source so a later lookup cannot change a validated fork."""
    def __init__(self, root):
        self.root = root
        self._database = None
        self._lock = threading.Lock()

    def database(self):
        from newma_workflow.workflow_runtime.local_sessions.catalog import opencode_database
        with self._lock:
            if self._database is None:
                found = opencode_database(self.root)
                if found is not None:
                    try:
                        self._database = found.resolve(strict=True)
                    except FileNotFoundError:
                        return None
            if self._database and self._database.resolve() != self._database:
                raise ValueError("原 OpenCode 数据库路径已重定向，请重载看板服务后核验")
            return self._database

    def scope(self):
        from newma_workflow.workflow_runtime.local_sessions.catalog import opencode_store_scope
        database = self.database()
        return opencode_store_scope(database) if database else None

    def read(self, session, workspace):
        database = self.database()
        if database is None:
            raise ValueError("当前目录缺少 OpenCode 数据库")
        return OpenCodeHistory([database]).read(session, workspace)


class PendingOpenCodeLive:
    """Allow board startup before OpenCode creates its first database."""
    def __init__(self, connection, receipt_path, source):
        self.connection = connection
        self.receipt_path = receipt_path
        self.source = source
        self.bound = None
        self.lock = threading.Lock()

    def bind_store(self):
        from newma_workflow.workflow_runtime.local_sessions.opencode_connection import database_connection_hook
        with self.lock:
            if self.bound is None:
                database = self.source.database()
                if database is None:
                    raise ValueError("当前目录缺少 OpenCode 数据库")
                hook = database_connection_hook(database)
                bound = BoardOpenCodeLive(self.connection, self.receipt_path, self.source.scope())
                self.connection.client.event_hooks["request"].append(hook)
                self.bound = bound
            return self.bound

    async def close(self):
        if self.bound is not None:
            await self.bound.close()
        else:
            await self.connection.client.aclose()


def build_live_opencode(url, environment, receipt_path, opencode_root):
    if not url:
        return None
    password = environment.get("NEWMA_DESK_OPENCODE_LIVE_PASSWORD", "")
    username = environment.get("NEWMA_DESK_OPENCODE_LIVE_USERNAME", "opencode")
    connection = BoardOpenCodeConnection(url, username, password)
    return PendingOpenCodeLive(connection, receipt_path, BoardOpenCodeSource(opencode_root))


def build_codex_live(socket_path, *, home, live_factory, codex_root=None):
    if socket_path is None:
        return None
    try:
        path = Path(socket_path).expanduser().resolve(strict=True)
        info = path.stat()
    except OSError:
        raise ValueError("Codex 本机接口不存在或不可访问") from None
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("Codex 本机接口必须是当前用户持有的套接字")
    return live_factory(path, Path(codex_root) if codex_root is not None else Path(home) / ".codex")


def discovery_tools(args):
    tools = {"opencode"} if args.enable_native_opencode else set()
    if getattr(args, "allow_session_terminal_access", False):
        tools |= {tool for tool in ("codex", "claude", "qoder", "hermes", "opencode")
                  if getattr(args, "enable_native_" + tool, False)}
    if args.enable_native_adoption:
        tools |= ({"codex"} if args.enable_native_codex else set())
        tools |= ({"claude"} if args.enable_native_claude else set())
        tools |= ({"qoder"} if args.enable_qoder_adoption else set())
    return tools


def discover_native_targets(targets, sessions, enabled_tools):
    """Opt-in read-only targets for existing, eligible original-session projects."""
    result = dict(targets)
    configured = {Path(target["workspace"]).resolve() for target in targets.values()}
    reserved = set(targets) | {target["moduleId"] for target in targets.values()}
    excluded = {Path("/").resolve(), Path.home().resolve()}
    for session in sessions:
        if session.get("tool") not in enabled_tools:
            continue
        cwd = session.get("cwd")
        if not isinstance(cwd, str) or not cwd or not Path(cwd).is_absolute():
            continue
        try:
            workspace = Path(cwd).resolve(strict=True)
            if not workspace.is_dir() or workspace in excluded or workspace in configured:
                continue
        except (OSError, RuntimeError):
            continue
        target_id = "session-" + hashlib.sha256(os.fsencode(str(workspace))).hexdigest()[:24]
        if target_id in reserved:
            raise ValueError("发现工程的标识与已有工程冲突，请检查目录配置")
        result[target_id] = {"label": workspace.name + "（原会话工程，只读）",
                             "moduleId": target_id, "workspace": str(workspace), "editable": False}
        configured.add(workspace)
        reserved.add(target_id)
    return result


class DynamicNativeTargets(Mapping):
    """Add-only snapshots; readers never iterate a dict being mutated."""
    def __init__(self, targets, settings, enabled_tools):
        self._snapshot = dict(targets)
        self._settings = settings
        self._enabled = frozenset(enabled_tools)
        self._lock = threading.Lock()

    def __getitem__(self, key):
        return self._snapshot[key]

    def __iter__(self):
        return iter(self._snapshot)

    def __len__(self):
        return len(self._snapshot)

    def items(self):
        return self._snapshot.items()

    def values(self):
        return self._snapshot.values()

    def refresh(self, snapshot):
        with self._lock:
            if snapshot.get("processError") or any(provider.get("error") for provider in snapshot.get("providers", []) if provider.get("id") in self._enabled):
                raise ValueError("原会话或进程状态不可读取，未更新工程")
            updated = discover_native_targets(self._snapshot, snapshot["sessions"], self._enabled)
            added = len(updated) - len(self._snapshot)
            if added:
                overrides = {value["moduleId"]: str(Path(value["workspace"]).resolve()) for value in updated.values()}
                if len(overrides) != len(updated):
                    raise ValueError("工程标识冲突，未更新工程")
                # Publish workspace resolution before exposing new target IDs.
                self._settings.mod_workspace_overrides = json.dumps(overrides)
                self._snapshot = updated
            return {"added": added}


def build_hermes_candidate(settings, conversation, source_root, source_home, profile_parent, process_environment, *, attachment_roots=(), editable_workspaces=(), enable_mode_switch=False):
    if enable_mode_switch and not editable_workspaces:
        raise ValueError('Hermes模式切换需要可编辑工程')
    shared = {'profiles': HermesOwnedProfiles(profile_parent)} if enable_mode_switch else {}
    factory = HermesIsolatedFactory(source_root, source_home, profile_parent, process_environment, **shared)
    edit_factory = HermesIsolatedFactory(source_root, source_home, profile_parent, process_environment, enable_file_tools=True, **shared) if editable_workspaces else None
    adapter = HermesNativeAdapter(settings, conversation, connection_factory=factory, attachment_roots=attachment_roots,
                                  edit_connection_factory=edit_factory, editable_workspaces=editable_workspaces,
                                  enable_mode_switch=enable_mode_switch, enable_compaction=True)
    config, _ = read_provider_config(source_home, process_environment)
    choice = {'id': adapter.id, 'label': 'Hermes 原生（实验）', 'conversation': True, 'streaming': True,
              'attachments': bool(attachment_roots), 'editing': bool(adapter.editable_workspaces), 'sessionModeSwitch': enable_mode_switch, 'planning': False, 'compaction': True,
              'mcp': False, 'skills': False, 'commands': False, 'models': configured_model_choice(config)}
    return adapter, choice


def build_qoder_candidate(settings, conversation, profile_parent, auth_dir, models, *, editable_workspaces=(), attachment_roots=(),
                          resume_source_resolver=None, source_profile_factory=None):
    adapter = QoderNativeAdapter(settings, conversation, profile_factory=QoderProfileFactory(profile_parent, auth_dir),
                                 process_factory=lambda *args, **kwargs: QoderInteractiveProcess(*args, editable=False, **kwargs),
                                 interactive_factory=QoderInteractiveProcess if editable_workspaces else None,
                                 compaction_factory=QoderCompactProcess,
                                 editable_workspaces=editable_workspaces, attachment_roots=attachment_roots,
                                 resume_source_resolver=resume_source_resolver, source_profile_factory=source_profile_factory)
    choice = {'id': adapter.id, 'label': 'Qoder 原生（实验）', 'conversation': True, 'streaming': True,
              'connectionInfo': True,
              'attachments': bool(adapter.attachment_roots), 'editing': bool(adapter.editable_workspaces), 'planning': False, 'compaction': True,
              'mcp': False, 'skills': False, 'commands': False, 'models': models}
    return adapter, choice


def install_qoder_model_refresh(app, choice, discover, fallback, *, timeout_seconds=25):
    """Refresh read-only capabilities without restarting or submitting a turn."""
    choice.update(modelsLoading=True, modelsRefreshable=True, modelsError='')
    previous_lifespan = app.router.lifespan_context
    job = worker = None

    def observe(task):
        if not task.cancelled():
            task.exception()  # A timed-out worker may finish after the caller stops waiting.

    async def bounded(awaitable, *, cancel_on_timeout):
        nonlocal worker
        worker = asyncio.create_task(awaitable)
        worker.add_done_callback(observe)
        done, _ = await asyncio.wait({worker}, timeout=timeout_seconds)
        if not done:
            if cancel_on_timeout:
                worker.cancel()
            return False, None
        return True, worker.result()

    async def load():
        try:
            try:
                finished, models = await bounded(discover(), cancel_on_timeout=True)
                if not finished:
                    choice.update(modelsLoading=False, modelsError='模型目录读取超时，已保留原选项；请稍后手动重试。')
                    return
            except Exception:
                models = []
            discovered = bool(models)
            if not models:
                try:
                    finished, models = await bounded(asyncio.to_thread(fallback), cancel_on_timeout=False)
                    if not finished:
                        choice.update(modelsLoading=False, modelsError='模型目录回退读取超时，已保留原选项；请稍后手动重试。')
                        return
                except Exception:
                    models = []
            choice.update(models=models or choice['models'], modelsLoading=False,
                          modelsError='' if discovered else '模型目录暂未读到，已有选项已保留，可手动重试。')
        except asyncio.CancelledError:
            raise

    def refresh():
        nonlocal job
        if job is not None and not job.done():
            return True
        if worker is not None and not worker.done():
            choice.update(modelsLoading=False, modelsError='上一轮目录读取仍在结束，已保留原选项；请稍后重试。')
            return False
        choice.update(modelsLoading=True, modelsError='')
        job = asyncio.create_task(load())
        return True

    @app.post('/api/local-sessions/execution-options/models/' + choice['id'] + '/refresh')
    async def refresh_models():
        # The board's existing local-origin/token middleware protects this route.
        return {'adapter': choice['id'], 'modelsLoading': refresh()}

    @asynccontextmanager
    async def lifespan(application):
        async with previous_lifespan(application):
            refresh()
            try:
                yield
            finally:
                job.cancel()
                if worker is not None and not worker.done():
                    worker.cancel()
                await asyncio.gather(job, return_exceptions=True)
                await asyncio.sleep(0)

    app.router.lifespan_context = lifespan


def install_native_model_refresh(app, choice, discover):
    # Keep the CLI's existing fallback visible until discovery succeeds.
    install_qoder_model_refresh(app, choice, discover, lambda: choice['models'])


def managed_openclaw_targets(targets, selected):
    if not selected or len(set(selected)) != len(selected) or any(key not in targets for key in selected):
        raise ValueError('受管 OpenClaw 的工程必须来自白名单且不重复')
    agents, workspaces = {}, {}
    for index, key in enumerate(selected):
        target = targets[key]
        module = target['moduleId']
        agent = 'main' if index == 0 else 'desk-' + hashlib.sha256(module.encode()).hexdigest()[:24]
        if module in agents or agent in workspaces:
            raise ValueError('受管 OpenClaw 工程身份重复')
        agents[module] = agent
        workspaces[agent] = Path(target['workspace']).resolve()
    return agents, workspaces


async def make_managed_openclaw(*, node, package, state_dir, workspace, port, claude_binary, workspaces=None, models=None, resolver=from_claude):
    resolved = await resolver(claude_binary, workspace)
    options = resolved['provider']['claude-service']['options']
    bearer = options.get('headers', {}).get('Authorization', '').startswith('Bearer ')
    environment = {'ANTHROPIC_BASE_URL': options['baseURL'],
                   'ANTHROPIC_AUTH_TOKEN' if bearer else 'ANTHROPIC_API_KEY': options['apiKey']}
    return ManagedOpenClaw(node=node, package=package, state_dir=state_dir, workspace=workspace, workspaces=workspaces,
                           environment=environment, model=resolved['model'].removeprefix('claude-service/'), models=models, port=port)


def managed_openclaw_models(manager):
    return [{'id': 'claude-service/' + item['id'], 'label': item['name'] + ' · 服务可用性未验证'}
            for item in manager.config['models']['providers']['claude-service']['models']]


def build_openclaw_candidate(settings, conversation, url, token, agent_id, *, model_switch=False, models=(), attachment_roots=(), endpoint_id=None, agents_by_module=None):
    OpenClawGateway(url, token, writable=True)  # Validate without connecting or printing credentials.
    adapter = OpenClawNativeAdapter(settings, conversation,
        gateway_factory=lambda: OpenClawGateway(url, token, writable=True), endpoint_id=endpoint_id or url, agent_id=agent_id,
        model_gateway_factory=(lambda: OpenClawGateway(url, token, writable=True, model_admin=True)) if model_switch else None,
        attachment_roots=attachment_roots, agents_by_module=agents_by_module)
    choice = {'id': adapter.id, 'label': 'OpenClaw 原生（实验 · 外部权限）', 'conversation': True,
              'streaming': True, 'attachments': bool(attachment_roots), 'editing': False, 'planning': False,
              'compaction': False, 'mcp': False, 'skills': False, 'commands': False,
              'modelSwitch': model_switch, 'models': list(models)}
    return adapter, choice


class ScopedGateway:
    def __init__(self, service, native_adapters=None):
        self.service = service
        self.started = set()
        self.native_adapters = native_adapters or {}
        self.shutdown_timeout = 20

    async def connection_info(self, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        if not isinstance(adapter, LocalCliAgentAdapter) or adapter.kind not in {'codex', 'claude', 'qoder', 'opencode'}:
            raise ValueError('当前 Agent 未开放 CLI 连接信息')
        binary = adapter._executable()
        version = await adapter._discover_version(binary)
        return {'adapter': adapter_id, 'available': binary is not None,
                'executable': binary, 'version': version or None}

    async def create(self, request, *, workspace_id):
        task = await self.service.create(AgentTaskCreate.model_validate(request.model_dump(by_alias=True)),
                                         workspace_id=workspace_id)
        self.started.add(task.id)
        return task

    async def get(self, task_id):
        task = await self.service.get_scoped(task_id, user_id="kanban-local", workspace_id="kanban-local")
        if task.status in {"queued", "running"} and task_id not in self.started:
            raise RuntimeError("Previous process execution needs verification; do not restart")
        return task

    async def cancel(self, task_id):
        task = await self.get(task_id)
        if task.status in {"completed", "failed", "cancelled"}:
            return task
        native = self.native_adapters.get(task.request.adapter)
        if native:
            # Confirm the owned native interrupt first. Do not display Gateway's
            # optimistic cancellation if the upstream acknowledgement is unknown.
            await native.cancel(task_id)
            task = await self.get(task_id)
            if task.status in {"completed", "failed", "cancelled"}:
                return task
            # The adapter can finish before its terminal event is persisted.
            # Never replace an unknown native outcome with optimistic cancellation.
            for _ in range(50):
                await asyncio.sleep(.1)
                task = await self.get(task_id)
                if task.status in {"completed", "failed", "cancelled"}:
                    return task
            raise ValueError("原生任务停止终态待核验；不会自动重试")
        return await self.service.cancel(task_id)

    async def list_events(self, task_id, after=0):
        await self.get(task_id)
        return await self.service.list_events(task_id, after)

    async def list_events_page(self, task_id, after=0, limit=64):
        await self.get(task_id)
        return await self.service.list_events_page(task_id, after, limit)

    async def subscribe_status(self, task_id):
        await self.get(task_id)
        return await self.service.subscribe(task_id)

    async def unsubscribe_status(self, task_id, queue):
        await self.service.unsubscribe(task_id, queue)

    async def _verified_file_checkpoint(self, task_id, card_id, module_id):
        task = await self.get(task_id)
        native = self.native_adapters.get("claude-native")
        if (not native or task.status not in {"completed", "failed", "cancelled"} or task.request.adapter != "claude-native"
                or task.request.module_id != module_id or task.request.input.get("conversationId") != card_id):
            raise ValueError("文件检查点不属于本卡已确认结束的 Claude 轮次")
        events = await self.service.list_events(task_id)
        threads = {e.data.get("threadId") for e in events if e.type == "progress" and e.data.get("kind") == "thread"}
        checkpoints = [e.data for e in events if e.type == "progress"
            and e.data.get("kind") in {"checkpoint", "file-checkpoint"} and e.data.get("fileCheckpointing") is True]
        if len(threads) != 1 or len(checkpoints) != 1 or not next(iter(threads)):
            raise ValueError("此轮未记录可核验的文件检查点；不会使用其他历史位置")
        return native, task.request, next(iter(threads)), checkpoints[0]["requestMessageId"]

    async def native_revert(self, task_id, card_id, module_id, message_ids, *, token=None, action=None):
        task = await self.get(task_id)
        adapter_id = task.request.adapter
        native = self.native_adapters.get(adapter_id)
        if (not native or task.status not in {"completed", "failed", "cancelled"}
                or adapter_id not in {"codex-native", "opencode-native"} or task.request.module_id != module_id
                or task.request.input.get("conversationId") != card_id or task.request.input.get("operation")):
            raise ValueError("原生撤回不属于本卡已结束的执行轮次")
        events = await self.service.list_events(task_id)
        threads = {e.data.get("threadId") for e in events if e.type == "progress" and e.data.get("kind") == "thread"}
        turns = [e.data.get("turnId") for e in events if e.type == "progress" and e.data.get("kind") == "turn"]
        if len(threads) != 1 or not next(iter(threads)) or turns != message_ids:
            raise ValueError("原生撤销边界与本轮持久记录不一致")
        operation = native.history_revert if adapter_id == "codex-native" else native.revert
        return await operation.read(task_id, task.request, next(iter(threads)), message_ids, token=token, action=action)

    async def preview_file_checkpoint(self, task_id, card_id, module_id):
        native, request, thread, message = await self._verified_file_checkpoint(task_id, card_id, module_id)
        return await native.preview_file_checkpoint(task_id, request, thread, message)

    async def restore_file_checkpoint(self, task_id, card_id, module_id, preview_token):
        native, request, thread, message = await self._verified_file_checkpoint(task_id, card_id, module_id)
        return await native.restore_file_checkpoint(task_id, request, thread, message, preview_token)

    async def _verified_codex_child(self, task_id, card_id, module_id, parent_id, item_id, child_id, *, require_running=False):
        task = await self.get(task_id)
        native = self.native_adapters.get("codex-native")
        if (not native or task.request.adapter != "codex-native" or task.request.module_id != module_id
                or task.request.input.get("conversationId") != card_id or require_running and task.status != "running"):
            raise ValueError("原会话与本卡不匹配")
        cursor, threads, found = 0, set(), False
        while True:
            events = await self.service.list_events_page(task_id, cursor, 64)
            for event in events:
                if event.task_id != task_id or event.sequence != cursor + 1:
                    raise ValueError("执行记录不连续，无法核验子会话")
                cursor = event.sequence
                data = event.data
                if data.get("kind") == "thread":
                    threads.add(data.get("threadId"))
                if (event.type == "progress" and data.get("kind") == "tool" and data.get("itemId") == item_id
                        and isinstance(data.get("collabChildIds"), list) and child_id in data["collabChildIds"]):
                    found = True
            if len(events) < 64:
                break
            if cursor >= 10000:
                raise ValueError("执行记录过长，暂不能核验子会话")
        if not found or threads != {parent_id}:
            raise ValueError("此子会话不属于当前执行记录")
        if require_running:
            current = await self.get(task_id)
            if (current.status != "running" or current.request.adapter != "codex-native"
                    or current.request.module_id != module_id or current.request.input.get("conversationId") != card_id):
                raise ValueError("当前执行状态已变化，请重新核验")
        return native

    async def _background_adapter(self, task_id, card_id, module_id):
        task = await self.get(task_id)
        native = self.native_adapters.get("codex-native")
        allowed = task.status == "running" or task.status == "completed" and getattr(native, "retain_background_terminals", False)
        if (not native or not allowed or task.request.adapter != "codex-native"
                or task.request.module_id != module_id or task.request.input.get("conversationId") != card_id):
            raise ValueError("当前执行与本卡不匹配或已结束，不能管理后台命令")
        return native

    def background_tasks(self):
        native = self.native_adapters.get("codex-native")
        return native.background_tasks() if native and hasattr(native, "background_tasks") else set()

    async def background_terminals(self, task_id, card_id, module_id, cursor=None):
        native = await self._background_adapter(task_id, card_id, module_id)
        return await native.background_terminals(task_id, cursor)

    async def stop_background_terminal(self, task_id, card_id, module_id, item_id, process_id, cursor=None):
        native = await self._background_adapter(task_id, card_id, module_id)
        return await native.stop_background_terminal(task_id, item_id, process_id, cursor)

    async def background_terminal_output(self, task_id, card_id, module_id, item_id, process_id, cursor=None):
        native = await self._background_adapter(task_id, card_id, module_id)
        return await native.background_terminal_output(task_id, item_id, process_id, cursor)

    async def read_codex_child(self, task_id, card_id, module_id, parent_id, item_id, child_id, cursor=None, *, message_id=None, text_cursor=None):
        native = await self._verified_codex_child(task_id, card_id, module_id, parent_id, item_id, child_id)
        return await native.read_child_thread(task_id, module_id, parent_id, child_id,
            **({"cursor": cursor} if cursor is not None else {}),
            **({"message_id": message_id, "text_cursor": text_cursor} if message_id is not None else {}))

    async def verify_codex_child(self, task_id, card_id, module_id, parent_id, item_id, child_id):
        await self._verified_codex_child(task_id, card_id, module_id, parent_id, item_id, child_id)
        task = await self.get(task_id)
        if (task.status not in {"completed", "failed", "cancelled"} or task.request.adapter != "codex-native"
                or task.request.module_id != module_id or task.request.input.get("conversationId") != card_id):
            raise ValueError("原生执行尚未结束或身份已变化，请重新核验")

    async def steer_codex_child(self, task_id, card_id, module_id, parent_id, item_id, child_id, expected_turn_id, request_id, text):
        native = await self._verified_codex_child(task_id, card_id, module_id, parent_id, item_id, child_id, require_running=True)
        return await native.steer_child(task_id, module_id, parent_id, child_id, expected_turn_id, request_id, text)

    async def inspect_unconfirmed(self, task_id, card_id, module_id):
        task = await self.service.get_scoped(task_id, user_id='kanban-local', workspace_id='kanban-local')
        native = self.native_adapters.get(task.request.adapter)
        if (not native or task.request.adapter not in {'openclaw-native', 'claude-native', 'opencode-native', 'codex-native'} or task.request.module_id != module_id
                or task.request.input.get('conversationId') != card_id):
            raise ValueError('原会话与本卡不匹配')
        return await native.inspect_unconfirmed(task_id, task.request)

    async def reconcile_codex(self, task_id, card_id, module_id):
        task = await self.service.get_scoped(task_id, user_id='kanban-local', workspace_id='kanban-local')
        if (task.request.adapter != 'codex-native' or task.request.module_id != module_id
                or task.request.input.get('conversationId') != card_id):
            raise ValueError('原会话与本卡不匹配')
        return await self.service.reconcile_codex(task_id, user_id='kanban-local', workspace_id='kanban-local')

    async def reconcile_claude(self, task_id, card_id, module_id):
        task = await self.service.get_scoped(task_id, user_id='kanban-local', workspace_id='kanban-local')
        if (task.request.adapter != 'claude-native' or task.request.module_id != module_id
                or task.request.input.get('conversationId') != card_id):
            raise ValueError('原会话与本卡不匹配')
        return await self.service.reconcile_claude(task_id, user_id='kanban-local', workspace_id='kanban-local')

    async def reconcile_opencode(self, task_id, card_id, module_id):
        task = await self.service.get_scoped(task_id, user_id='kanban-local', workspace_id='kanban-local')
        if (task.request.adapter != 'opencode-native' or task.request.module_id != module_id
                or task.request.input.get('conversationId') != card_id):
            raise ValueError('原会话与本卡不匹配')
        return await self.service.reconcile_opencode(task_id, user_id='kanban-local', workspace_id='kanban-local')

    async def approval_diff(self, task_id, approval_id, offset):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.request.adapter != "opencode-native" or not native or task.status not in {"queued", "running"}:
            raise ValueError("此任务没有可读取的拟修改差异")
        return await native.approval_diff(task_id, approval_id, offset)

    async def search_approval_diff(self, task_id, approval_id, query, start):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.request.adapter != "opencode-native" or not native or task.status not in {"queued", "running"}:
            raise ValueError("此任务没有可搜索的拟修改差异")
        return await native.search_approval_diff(task_id, approval_id, query, start)

    async def respond_approval(self, task_id, approval_id, decision, *, retry=False):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if not native or task.status not in {"queued", "running"}:
            raise ValueError("此任务没有可回答的原生确认")
        if retry and task.request.adapter != "opencode-native":
            raise ValueError("此 Agent 尚不支持原端确认核对重试")
        return await native.respond_approval(task_id, approval_id, decision, **({"retry": True} if retry else {}))

    async def mcp_options(self, workspace, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        registry = getattr(adapter, "mcp_registry", None)
        if not registry:
            return {"supported": False, "servers": [], "note": "此 Agent 的显式 MCP 接入尚未开放"}
        return {"supported": True, "servers": await asyncio.to_thread(registry.options, workspace),
                "note": "复用 Codex/Claude 及工程的 MCP 配置，只启动本轮选择。工具和资料可能访问工程外数据，每次调用单独确认；沿用当前模型服务。配置修改请在来源 CLI 完成。"}

    async def skill_options(self, workspace, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        if not adapter or not hasattr(adapter, "skill_options"):
            return {"supported": False, "skills": [], "unavailable": 0, "note": "此 Agent 的原生技能目录尚未接入"}
        return await adapter.skill_options(workspace)

    async def prewarm(self, workspace, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        if adapter_id != 'codex-native' or not adapter or not hasattr(adapter, 'prewarm'):
            return False
        await adapter.prewarm(workspace)
        return True

    async def command_options(self, workspace, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        if not adapter or not hasattr(adapter, "command_options"):
            return {"supported": False, "commands": [], "note": "此 Agent 的原生命令尚未接入"}
        return await adapter.command_options(workspace)

    async def agent_options(self, workspace, adapter_id):
        adapter = self.native_adapters.get(adapter_id)
        if not adapter or not hasattr(adapter, "agent_options"):
            return {"supported": False, "agents": [], "note": "此Agent的原生角色尚未接入"}
        return await adapter.agent_options(workspace)

    async def steer(self, task_id, expected_turn_id, text, attachments=None, request_id=None):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if not native or not hasattr(native, "steer") or task.status != "running":
            raise ValueError("此任务当前不支持运行中追加，请等待本轮结果")
        return await native.steer(task_id, expected_turn_id, text, attachments=attachments,
                                  **({"request_id": request_id} if request_id else {}))

    async def queue_input(self, task_id, expected_turn_id, request_id, text, attachments=None):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.status != "running" or not native or not hasattr(native, "queue_input"):
            raise ValueError("此任务当前不支持接续输入，请等待本轮结果")
        return await native.queue_input(task_id, expected_turn_id, request_id, text, attachments=attachments)

    async def cancel_input(self, task_id, request_id):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.status != "running" or not native or not hasattr(native, "cancel_input"):
            raise ValueError("此任务当前不支持撤回补充")
        return await native.cancel_input(task_id, request_id)

    async def refresh_background_tasks(self, task_id):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.status != "running" or task.request.adapter != "claude-native" or not native:
            raise ValueError("此任务当前不支持核对原生后台清单")
        return await native.refresh_background_tasks(task_id)

    async def stop_subtask(self, task_id, subtask_id, **identity):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.status != "running" or not native or not hasattr(native, "stop_subtask"):
            raise ValueError("此任务当前不支持停止子任务")
        return await native.stop_subtask(task_id, subtask_id, **identity)

    async def respond_question(self, task_id, question_id, answers, reject=False, *, retry=False):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if not native or not hasattr(native, "respond_question") or task.status not in {"queued", "running"}:
            raise ValueError("此任务没有可回答的原生问题")
        if retry and task.request.adapter != "opencode-native":
            raise ValueError("此 Agent 尚不支持原端问题核对重试")
        return await native.respond_question(task_id, question_id, answers, reject, **({"retry": True} if retry else {}))

    async def pending_approvals(self, task_id):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        return native.pending_approval_count(task_id) if native else 0

    async def decision_attention(self, task_id):
        task = await self.get(task_id)
        native = self.native_adapters.get(task.request.adapter)
        if task.status not in {"queued", "running"} or not native:
            return {"pendingApprovals": 0, "unconfirmedDecisions": 0}
        return {"pendingApprovals": native.pending_approval_count(task_id),
                "unconfirmedDecisions": native.unconfirmed_decision_count(task_id)
                if hasattr(native, "unconfirmed_decision_count") else 0}

    async def watch_events(self, task_id, after=0):
        await self.get(task_id)
        queue = await self.service.subscribe(task_id)
        async def replay():
            nonlocal after
            paged = hasattr(self.service, "list_events_page")
            while True:
                batch = await self.service.list_events_page(task_id, after, 64) if paged else await self.service.list_events(task_id, after)
                previous = after
                for item in batch:
                    if item.task_id != task_id or item.sequence != after + 1:
                        raise RuntimeError("Event history is not continuous")
                    after = item.sequence
                    yield item
                    if item.type in {"completed", "failed", "cancelled"}:
                        return
                if not paged or len(batch) < 64:
                    return
                if after == previous:
                    raise RuntimeError("Event history did not advance")
        try:
            # Subscribe before replay to close the history/live race.
            async for event in replay():
                yield event
                if event.type in {"completed", "failed", "cancelled"}:
                    return
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=10)
                except TimeoutError:
                    yield None  # SSE heartbeat; no database polling.
                    continue
                queue.task_done()
                if event.sequence <= after:
                    continue
                # The bounded bus can drop progress under backpressure. Never
                # concatenate deltas across a gap: fill it from durable events.
                if event.sequence > after + 1:
                    pending_sequence = event.sequence
                    async for event in replay():
                        yield event
                        if event.type in {"completed", "failed", "cancelled"}:
                            return
                    if after < pending_sequence:
                        raise RuntimeError("Event history is incomplete")
                else:
                    after = event.sequence
                    yield event
                    if event.type in {"completed", "failed", "cancelled"}:
                        return
        finally:
            await self.service.unsubscribe(task_id, queue)

    async def close(self):
        try:
            # Native cancellation must be confirmed by the adapter before the
            # shared service persists a terminal status, including on shutdown.
            async def cancel_bounded(task_id):
                return await asyncio.wait_for(self.cancel(task_id), self.shutdown_timeout)
            await self.service.shutdown(cancel_task=cancel_bounded)
        finally:
            seen = set()
            for adapter in self.native_adapters.values():
                if id(adapter) in seen:
                    continue
                seen.add(id(adapter))
                close = getattr(adapter, 'close', None)
                if close:
                    await close()


def main():
    parser = argparse.ArgumentParser(description="本机看板与共享 Agent Gateway 的候选装配")
    parser.add_argument("--workflow-root", type=Path, required=True)
    parser.add_argument("--frontend-dist", type=Path, required=True)
    parser.add_argument("--tasks-path", type=Path, required=True)
    parser.add_argument("--receipts-path", type=Path, required=True)
    parser.add_argument("--gateway-path", type=Path, required=True)
    parser.add_argument("--targets", type=Path, required=True, help="服务端目录白名单JSON，不接受浏览器路径")
    parser.add_argument("--port", type=int, default=18967)
    parser.add_argument("--enable-replies", action="store_true")
    parser.add_argument("--enable-native-codex", action="store_true", help="仅候选启用每卡独立的Codex原生线程")
    parser.add_argument("--codex-socket", type=Path, help="显式连接现有 Codex app-server 本机套接字，不启动或恢复原会话")
    parser.add_argument("--enable-native-claude", action="store_true", help="仅候选启用每卡独立的Claude原生会话")
    parser.add_argument("--enable-native-hermes", action="store_true", help="实验启用Hermes独立会话；不接管原有会话")
    parser.add_argument("--enable-hermes-edits", action="store_true", help="实验启用Hermes文件工具；还需Hermes、原生编辑及工程白名单，不提供系统沙箱")
    parser.add_argument("--enable-hermes-mode-switch", action="store_true", help="实验允许看板自建Hermes会话跨模式迁移；需要启用Hermes编辑")
    parser.add_argument("--enable-native-openclaw", action="store_true", help="实验接入已有本机OpenClaw网关；工具权限由OpenClaw自身控制，不提供看板审批")
    parser.add_argument("--openclaw-url", help="OpenClaw网关明确的回环WebSocket地址；凭据从NEWMA_DESK_OPENCLAW_TOKEN读取")
    parser.add_argument("--openclaw-agent", default="main", help="OpenClaw中已配置的Agent ID")
    parser.add_argument("--openclaw-model-switch", action="store_true", help="允许为看板自建会话切换模型；需要OpenClaw管理员权限，不修改全局默认")
    parser.add_argument("--managed-openclaw-package", type=Path, help="显式指定已安装的预编译 OpenClaw 目录")
    parser.add_argument("--managed-openclaw-state", type=Path, help="专用持久状态目录，不使用用户原有 OpenClaw 状态")
    parser.add_argument("--managed-openclaw-target", action="append", help="指定执行目录白名单 ID，可重复；第一个是默认工程")
    parser.add_argument("--managed-openclaw-port", type=int, help="专用本机回环端口")
    parser.add_argument("--managed-openclaw-model", action="append", help="额外注册 Claude 服务模型 ID，可重复；服务是否支持需自行验证")
    parser.add_argument("--enable-native-qoder", action="store_true", help="实验启用Qoder独立会话；不接管原有会话")
    parser.add_argument("--enable-qoder-edits", action="store_true", help="实验启用Qoder文件编辑；还需--enable-native-qoder、--enable-native-edits和工程白名单，不提供系统沙箱")
    parser.add_argument("--hermes-source-root", type=Path, help="已安装的Hermes源码根目录，含venv/bin/python")
    parser.add_argument("--enable-native-adoption", action="store_true", help="候选原会话接入：须每卡明确确认；Qoder 需另开实验开关，不自动迁移")
    parser.add_argument("--enable-qoder-adoption", action="store_true", help="实验允许已配置目录的空闲 Qoder 原会话接入；须每卡确认")
    parser.add_argument("--discover-native-targets", action="store_true", help="启动时从已启用的原会话发现已有工程，作为只读目标；逐卡确认接入或建立分支")
    parser.add_argument("--enable-native-opencode", action="store_true", help="仅候选启用隔离的OpenCode原生会话")
    parser.add_argument("--opencode-live-url", help="显式连接用户已有的本机 OpenCode 服务；密码从 NEWMA_DESK_OPENCODE_LIVE_PASSWORD 读取")
    parser.add_argument("--opencode-bin", type=Path, help="隔离安装的OpenCode可执行文件")
    parser.add_argument("--opencode-provider-config", type=Path, help="显式供应商JSON；不加载其中的插件/权限/MCP")
    parser.add_argument("--opencode-use-claude-provider", action="store_true", help="显式复用当前Claude模型服务，凭据仅保留在内存")
    parser.add_argument("--enable-native-edits", action="store_true", help="仅对targets中editable=true的工程开放显式编辑与人工确认")
    parser.add_argument("--enable-native-mcp", action="store_true", help="提供本机已配置MCP的显式选择；Codex/Claude/OpenCode原生，默认不连接任何工具")
    parser.add_argument("--enable-terminal", action="store_true", help="仅对可编辑工程开放需用户显式启动的本机终端")
    parser.add_argument("--allow-session-terminal-access", action="store_true", help="允许用户明确授权单卡原会话的原生CLI工程；不开放全局编辑或普通Shell")
    parser.add_argument("--enable-terminal-screen", action="store_true", help="原生CLI使用常驻终端画面；需安装services/terminal-screen依赖，配合--enable-terminal")
    parser.add_argument("--persistent-terminal-state", type=Path, help="显式启用私有tmux托管原生CLI；服务重启只接回原进程，需要终端和画面服务")
    parser.add_argument("--enable-code-intelligence", action="store_true", help="启用固定本地 TypeScript/JavaScript 语言服务；不运行工程插件")
    args = parser.parse_args()
    if args.enable_terminal_screen and not args.enable_terminal:
        parser.error("常驻终端画面需要同时启用 --enable-terminal")
    if args.allow_session_terminal_access and not args.enable_terminal:
        parser.error("单会话工程授权需要同时启用 --enable-terminal")
    if args.persistent_terminal_state and not (args.enable_terminal and args.enable_terminal_screen):
        parser.error("持久原生终端需要 --enable-terminal 和 --enable-terminal-screen")
    if args.opencode_live_url and not args.enable_replies:
        parser.error("原 OpenCode 连接需要显式启用 --enable-replies")
    if args.enable_native_hermes and not args.hermes_source_root:
        parser.error("启用Hermes需要指定 --hermes-source-root")
    if args.enable_qoder_adoption and not (args.enable_native_adoption and args.enable_native_qoder):
        parser.error("Qoder原会话接入需要同时启用 --enable-native-adoption 和 --enable-native-qoder")
    if args.discover_native_targets and not discovery_tools(args):
        parser.error("发现原会话工程需要启用原会话接入及对应 Agent，或启用 OpenCode 原生分支")
    managed_args = (args.managed_openclaw_package, args.managed_openclaw_state,
                    args.managed_openclaw_target, args.managed_openclaw_port)
    managed_enabled = any(value is not None for value in managed_args)
    if managed_enabled and (not all(value is not None for value in managed_args) or not args.enable_native_openclaw
                            or args.openclaw_url or args.openclaw_agent != 'main'
                            or args.managed_openclaw_port == args.port):
        parser.error('受管 OpenClaw 需要全部四项配置和 --enable-native-openclaw；不能混用外部地址或其他 Agent')
    if args.managed_openclaw_model and not (managed_enabled and args.openclaw_model_switch):
        parser.error('受管模型列表需要受管 OpenClaw 和 --openclaw-model-switch')
    if managed_enabled and args.openclaw_model_switch and not args.managed_openclaw_model:
        parser.error('受管模型切换需要至少一个额外 --managed-openclaw-model')
    if args.enable_native_openclaw and not managed_enabled and not (args.openclaw_url and os.environ.get('NEWMA_DESK_OPENCLAW_TOKEN')):
        parser.error('启用OpenClaw需要本机地址和环境变量中的认证信息')
    if args.openclaw_model_switch and not args.enable_native_openclaw:
        parser.error('OpenClaw模型切换需要同时启用OpenClaw实验连接')
    if args.enable_qoder_edits and not (args.enable_native_qoder and args.enable_native_edits):
        parser.error("Qoder实验编辑需要同时启用 --enable-native-qoder 和 --enable-native-edits")
    if args.enable_hermes_edits and not (args.enable_native_hermes and args.enable_native_edits):
        parser.error("Hermes实验编辑需要同时启用 --enable-native-hermes 和 --enable-native-edits")
    if args.enable_hermes_mode_switch and not args.enable_hermes_edits:
        parser.error('Hermes模式切换需要 --enable-hermes-edits')
    if args.enable_native_edits and not (args.enable_native_codex or args.enable_native_claude or args.enable_native_opencode or args.enable_qoder_edits or args.enable_hermes_edits):
        parser.error("原生编辑需要同时启用原生Agent")
    if args.opencode_provider_config and args.opencode_use_claude_provider:
        parser.error("OpenCode只可选择一种模型服务来源")
    if args.enable_native_opencode and not (args.opencode_provider_config or args.opencode_use_claude_provider):
        parser.error("OpenCode需要显式的供应商配置，不继承全局或工程配置")
    opencode_config = json.loads(args.opencode_provider_config.read_text()) if args.enable_native_opencode and args.opencode_provider_config else {}
    root = args.workflow_root.resolve()
    if not (root / "backend/newma_workflow").is_dir():
        parser.error("workflow-root不是独立工作流源码")
    sys.path.insert(0, str(root / "backend"))
    from newma_workflow.workflow_runtime.local_sessions.catalog import Catalog, executable, codex_source_root
    from newma_workflow.workflow_runtime.local_sessions.codex_live import CodexLive
    from newma_workflow.workflow_runtime.local_sessions.models import ModelChoices
    from newma_workflow.workflow_runtime.local_sessions.replies import Replies
    from newma_workflow.workflow_runtime.local_sessions.server import create_app
    from newma_workflow.workflow_runtime.local_sessions.tasks import TaskStore
    from newma_workflow.workflow_runtime.local_sessions.adoptions import NativeAdoptions

    if args.enable_native_opencode and args.opencode_use_claude_provider:
        try:
            opencode_config = asyncio.run(from_claude(executable("claude", Path.home()), root))
        except Exception:
            parser.error("当前Claude模型服务无法复用，请核对凭据、模型和CLI；未输出连接凭据")

    targets = json.loads(args.targets.read_text())
    if not targets or any(not Path(t["workspace"]).is_dir() for t in targets.values()):
        parser.error("执行目录白名单为空或目录不存在")
    opencode_root = opencode_source_root(Path.home(), os.environ)
    opencode_history = BoardOpenCodeSource(opencode_root)
    try:
        codex_root = codex_source_root(Path.home(), os.environ)
        codex_live = build_codex_live(args.codex_socket, home=Path.home(), live_factory=CodexLive, codex_root=codex_root)
    except ValueError as error:
        parser.error(str(error))
    catalog = Catalog(opencode_root=opencode_root, codex_live=codex_live, codex_root=codex_root)
    if args.discover_native_targets:
        enabled = discovery_tools(args)
        snapshot = catalog.refresh()
        if snapshot.get("processError") or any(provider.get("error") for provider in snapshot.get("providers", []) if provider.get("id") in enabled):
            parser.error("原会话或进程状态不可读取，未发现工程；请先检查本机状态")
        try:
            targets = discover_native_targets(targets, snapshot["sessions"], enabled)
        except ValueError as error:
            parser.error(str(error))
    targets = {key: {**value, "editable": bool(value.get("editable") and args.enable_native_edits)} for key, value in targets.items()}
    workspaces = {t["moduleId"]: str(Path(t["workspace"]).resolve()) for t in targets.values()}
    if len(workspaces) != len(targets):
        parser.error("每个执行目录需使用不同的moduleId")
    settings = KanbanSettings(_env_file=None, database_path=args.gateway_path.resolve(), workspace_root=root,
                        agent_timeout_seconds=600, agent_batch_concurrency=2,
                        mod_workspace_overrides=json.dumps(workspaces))
    if args.discover_native_targets:
        targets = DynamicNativeTargets(targets, settings, enabled)
    conversation = AgentConversationStore(settings.database_path)
    task_store = TaskStore(args.tasks_path.resolve())
    replies = Replies(store_path=args.receipts_path.resolve(), codex_live=codex_live)
    try:
        source_live = build_live_opencode(args.opencode_live_url, os.environ,
                                          args.gateway_path.resolve().parent / "opencode-live-receipts.sqlite3", opencode_root)
    except (ValueError, OSError):
        parser.error("原 OpenCode 服务配置无效；需要明确的本机地址及认证信息")
    qoder_source = QoderSourceProfile(Path.home() / '.qoder') if args.enable_qoder_adoption else None
    native_adoptions = NativeAdoptions(task_store, catalog, replies, targets,
        tools=(["codex"] if args.enable_native_codex else []) + (["claude"] if args.enable_native_claude else [])
              + (["qoder"] if args.enable_qoder_adoption else []),
        source_validators={"qoder": qoder_source} if qoder_source else {}) if args.enable_native_adoption else None
    attachment_root = args.tasks_path.resolve().parent / "attachments"
    adapters, choices = [], []
    qoder_refresh = None
    native_refresh = []
    models = ModelChoices(codex_root=codex_root)
    for kind in ("codex", "claude", "opencode", "qoder"):
        if kind == "claude" and not args.enable_native_claude:
            continue
        if kind == "opencode" and not args.enable_native_opencode:
            continue
        binary = str(args.opencode_bin.resolve()) if kind == "opencode" and args.opencode_bin else executable(kind, Path.home())
        if kind == "opencode" and (not binary or not Path(binary).is_file() or not os.access(binary, os.X_OK)):
            parser.error("未找到可执行的OpenCode，请指定--opencode-bin")
        if not binary:
            continue
        os.environ[f"NEWMA_DESK_AGENT_{kind.upper()}_BIN"] = binary
        if kind == 'qoder' and args.enable_native_qoder:
            profile_parent = args.gateway_path.resolve().parent / 'qoder-profiles'
            profile_parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            try:
                adapter, choice = build_qoder_candidate(settings, conversation, profile_parent,
                    Path.home() / '.qoder/.auth', [],
                    editable_workspaces=[t['workspace'] for t in targets.values() if t.get('editable')] if args.enable_qoder_edits else (),
                    attachment_roots=[attachment_root],
                    resume_source_resolver=(lambda scope, workspace: native_adoptions.resolve(scope, workspace, 'qoder')) if qoder_source else None,
                    source_profile_factory=qoder_source)
            except (OSError, ValueError):
                parser.error('Qoder实验连接配置不可用')
            adapters.append(adapter)
            choice['adoption'] = bool(qoder_source)
            choices.append(choice)
            qoder_refresh = (choice, binary, Path.home() / '.qoder/.auth')
            continue
        native = (kind == "codex" and args.enable_native_codex) or (kind == "claude" and args.enable_native_claude) or kind == "opencode"
        native_class = {"codex": CodexNativeAdapter, "claude": ClaudeNativeAdapter, "opencode": OpenCodeNativeAdapter}.get(kind)
        adapter = native_class(settings, conversation, attachment_roots=[attachment_root],
            **({"codex_profile": "profile-" + catalog.codex_profile if catalog.codex_profile else "default",
                "retain_background_terminals": True} if kind == "codex" else {}),
            **({"mcp_registry": NativeMcpRegistry()} if kind in {"codex", "claude", "opencode"} and args.enable_native_mcp else {}),
            **({"provider_config": opencode_config} if kind == "opencode" else {}),
            **({"fork_source_resolver": lambda scope, workspace, tool=kind: task_store.branch_source(scope, workspace, targets, tool, opencode_scope=opencode_history.scope() if tool == "opencode" else None)} if kind in {"codex", "claude", "opencode"} else {}),
            **({"resume_source_resolver": lambda scope, workspace, tool=kind: native_adoptions.resolve(scope, workspace, tool)} if native_adoptions and kind in {"codex", "claude"} else {}),
            editable_workspaces=[t["workspace"] for t in targets.values() if t.get("editable") and args.enable_native_edits]) if native else LocalCliAgentAdapter(kind, settings, conversation, ephemeral_sessions=True)
        if kind == "opencode":
            adapter.source_history = opencode_history
        adapters.append(adapter)
        catalog_models = models.read({"tool": kind}, Path.home())["models"]
        if native and kind not in {"codex", "claude"}:
            catalog_models = asyncio.run(adapter.list_models()) or catalog_models
        choice = {"id": adapter.id, "label": kind.title() + " 原生" if native else kind.title(),
                        "connectionInfo": native,
                        "conversation": native, "streaming": native,
                        "planning": native and kind in {"codex", "claude", "opencode"},
                        "compaction": native,
                        "review": native and kind == "codex",
                        "permissionRequests": native and kind == "codex",
                        "webTools": native and kind == "claude",
                        "webSearch": native and kind == "codex",
                        "branching": native and kind in {"codex", "claude", "opencode"},
                        "checkpointBranching": native and kind in {"codex", "claude", "opencode"},
                        "fileCheckpointPreview": bool(native and kind == "claude" and adapter.editable_workspaces),
                        "fileCheckpointRestore": bool(native and kind == "claude" and adapter.editable_workspaces),
                        "nativeRevert": bool(native and (kind == "opencode" and adapter.editable_workspaces
                            or kind == "codex" and adapter._executable() and asyncio.run(codex_history_revert_supported(adapter._executable())))),
                        "queuedInput": native and kind in {"claude", "opencode"},
                        **({"queuedInputLimit": adapter.queued_input_limit} if native and kind in {"claude", "opencode"} else {}),
                        "cancelQueuedInput": native and kind in {"claude", "opencode"},
                        "subtaskStop": native and kind == "claude",
                        "backgroundTaskRefresh": native and kind == "claude",
                        "subtaskResume": bool(native and kind == "claude" and adapter.editable_workspaces),
                        "backgroundTerminals": native and kind == "codex",
                        "backgroundTerminalOutput": bool(native and kind == "codex" and hasattr(adapter, "background_terminal_output")),
                        "backgroundTerminalsAfterTurn": bool(native and kind == "codex" and adapter.retain_background_terminals),
                        "adoption": bool(native_adoptions and native and kind in {"codex", "claude"}),
                        "editing": bool(adapter.editable_workspaces) if native else False,
                        "mcp": bool(getattr(adapter, "mcp_registry", None)),
                        "skills": native and kind == "codex",
                        "commands": native and hasattr(adapter, "command_options"),
                        "nativeAgents": native and hasattr(adapter, "agent_options"),
                        "models": catalog_models}
        choices.append(choice)
        if native and kind in {"codex", "claude"}:
            native_refresh.append((choice, adapter.list_models))
    if args.enable_native_hermes:
        profile_parent = args.gateway_path.resolve().parent / 'hermes-profiles'
        profile_parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            hermes, hermes_choice = build_hermes_candidate(settings, conversation, args.hermes_source_root,
                                                            Path.home() / '.hermes', profile_parent, os.environ,
                                                            attachment_roots=[attachment_root],
                                                            editable_workspaces=[t['workspace'] for t in targets.values() if t.get('editable')] if args.enable_hermes_edits else (),
                                                            enable_mode_switch=args.enable_hermes_mode_switch)
        except (OSError, ValueError) as error:
            parser.error(str(error) if str(error) == 'Hermes 文件工具缺少 snowballstemmer 依赖' else 'Hermes实验连接配置不可用；未输出凭据')
        adapters.append(hermes)
        choices.append(hermes_choice)
        native_refresh.append((hermes_choice, hermes.connection_factory.discover_models))
    managed_openclaw = None
    managed_agents = None
    if managed_enabled:
        node = shutil.which('node')
        if not node:
            parser.error('受管 OpenClaw 需要本机 Node')
        try:
            managed_agents, managed_workspaces = managed_openclaw_targets(targets, args.managed_openclaw_target)
            selected_workspace = managed_workspaces['main']
            managed_openclaw = asyncio.run(make_managed_openclaw(node=node, package=args.managed_openclaw_package,
                state_dir=args.managed_openclaw_state, workspace=selected_workspace, port=args.managed_openclaw_port,
                claude_binary=executable('claude', Path.home()), workspaces=managed_workspaces, models=args.managed_openclaw_model))
        except Exception:
            parser.error('受管 OpenClaw 或 Claude 模型服务配置不可用；未输出凭据')
    if args.enable_native_openclaw:
        try:
            url = managed_openclaw.url if managed_openclaw else args.openclaw_url
            token = managed_openclaw.token if managed_openclaw else os.environ['NEWMA_DESK_OPENCLAW_TOKEN']
            available_models = []
            if args.openclaw_model_switch:
                async def read_openclaw_models():
                    async with OpenClawGateway(url, token) as connection:
                        return await connection.list_models()
                if managed_openclaw:
                    available_models = managed_openclaw_models(managed_openclaw)
                else:
                    try:
                        available_models = asyncio.run(read_openclaw_models())
                    except Exception:
                        pass  # Manual entry is still revalidated against the live list before any change.
            adapter, choice = build_openclaw_candidate(settings, conversation, url, token, args.openclaw_agent,
                model_switch=args.openclaw_model_switch, models=available_models, attachment_roots=[attachment_root],
                endpoint_id='managed:' + str(managed_openclaw.state_dir) if managed_openclaw else None,
                agents_by_module=managed_agents)
            if managed_openclaw:
                choice['label'] = 'OpenClaw 原生（指定 ' + str(len(args.managed_openclaw_target)) + ' 个工程）'
                choice['targetIds'] = list(args.managed_openclaw_target)
        except ValueError:
            parser.error('OpenClaw实验连接配置无效；未输出凭据')
        adapters.append(adapter)
        choices.append(choice)
    if args.enable_native_qoder and not any(a.id == 'qoder-native' for a in adapters):
        parser.error('启用Qoder实验连接需要可用的Qoder CLI')
    if not adapters:
        parser.error("没有找到可使用的Codex/Claude/OpenCode/Qoder CLI")
    service = AgentTaskService(GatewayStore(settings.database_path), TaskEventBus(),
                               AgentAdapterRegistry(adapters, adapters[0].id))
    terminal_manager = None
    if args.enable_terminal:
        workspaces = [t["workspace"] for t in targets.values() if t.get("editable")]
        screen_tools = DESK_ROOT / "services/terminal-screen" if args.enable_terminal_screen else None
        try:
            terminal_manager = (DurableTerminalManager(workspaces, args.persistent_terminal_state, screen_tools=screen_tools)
                if args.persistent_terminal_state else TerminalManager(workspaces, screen_tools=screen_tools))
        except (ValueError, OSError) as error:
            parser.error(str(error) if isinstance(error, ValueError) else "持久终端状态目录不可访问")
    app = create_app(args.frontend_dist.resolve(), catalog=catalog,
        replies=replies, enable_replies=args.enable_replies, native_adoptions=native_adoptions, source_live=source_live,
        task_store=task_store, run_gateway=ScopedGateway(service,
            {a.id: a for a in adapters if isinstance(a, (CodexNativeAdapter, ClaudeNativeAdapter, OpenCodeNativeAdapter, HermesNativeAdapter, QoderNativeAdapter, OpenClawNativeAdapter))}),
        run_targets=targets, run_adapters=choices, attachment_root=attachment_root,
        refresh_native_targets=(lambda: targets.refresh(catalog.refresh())) if args.discover_native_targets else None,
        terminal_manager=terminal_manager,
        **({"allow_native_terminal_access": True} if args.allow_session_terminal_access else {}),
        language_manager=LanguageServiceManager(DESK_ROOT / "services/language-server") if args.enable_code_intelligence else None)
    if qoder_refresh:
        choice, binary, auth = qoder_refresh
        install_qoder_model_refresh(app, choice, lambda: discover_qoder_models(binary, auth),
                                    lambda: models.read({'tool': 'qoder'}, Path.home())['models'])
    for choice, discover in native_refresh:
        install_native_model_refresh(app, choice, discover)
    try:
        if managed_openclaw:
            try:
                asyncio.run(managed_openclaw.start())
            except (ValueError, OSError):
                parser.error('受管 OpenClaw 启动失败；请检查专用状态目录、端口和运行包')
        uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, ws_max_size=3 * 1024 * 1024)
    finally:
        if managed_openclaw:
            asyncio.run(managed_openclaw.close())


if __name__ == "__main__":
    main()
