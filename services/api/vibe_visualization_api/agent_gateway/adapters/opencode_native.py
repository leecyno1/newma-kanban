"""Task-scoped OpenCode sessions through its versioned native HTTP/SSE API."""
from __future__ import annotations

import asyncio
import base64
import json
import re
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from uuid import NAMESPACE_URL, uuid4, uuid5

from ..models import AdapterEvent
from ..native_conversations import NativeConversationStore
from .local_cli import LocalCliAgentAdapter
from .native_questions import validate_answers
from .native_completion import NativeCompletionStore, verify_received_completion
from .native_usage import opencode_usage
from .native_tool_details import opencode_tool_details
from .native_plans import native_plan
from .native_liveness import NativeLiveness
from .native_commands import NativeCommands, CommandSnapshot, validate_opencode_command
from .opencode_history import OpenCodeHistory
from .opencode_transport import OpenCodeRequestError, OpenCodeServer, permission_rules
from .opencode_recovery import OpenCodeRecovery
from .opencode_revert import OpenCodeRevert


def _diff_hunk_context(text, offset):
    """Return the verified next line counters, only at a complete line boundary."""
    if not offset or text[offset - 1] != "\n":
        return None
    old = new = old_left = new_left = 0
    active = combined = False
    for raw in text[:offset].split("\n")[:-1]:
        raw = raw.removesuffix("\r")
        if raw.startswith("diff --git "):
            active = combined = False
        match = re.match(r"^@@ -(\d{1,16})(?:,(\d{1,16}))? \+(\d{1,16})(?:,(\d{1,16}))? @@", raw)
        if match:
            old, old_left = int(match[1]), int(match[2] or 1)
            new, new_left = int(match[3]), int(match[4] or 1)
            active = (old + old_left <= 9007199254740991 and new + new_left <= 9007199254740991
                      and (not old_left or old > 0) and (not new_left or new > 0))
            combined = False
            continue
        if raw.startswith("@@@"):
            active, combined = False, True
        prefix = raw[:1]
        if active and not combined:
            if prefix == "+" and new_left > 0:
                new += 1; new_left -= 1
            elif prefix == "-" and old_left > 0:
                old += 1; old_left -= 1
            elif prefix == " " and old_left > 0 and new_left > 0:
                old += 1; old_left -= 1; new += 1; new_left -= 1
            elif not raw.startswith("\\ No newline at end of file"):
                active = False
            if not old_left and not new_left:
                active = False
    if not active or combined:
        return None
    return {"oldLine": old, "newLine": new, "oldRemaining": old_left, "newRemaining": new_left}


def opencode_file_change(part, workspace):
    """Project only a completed native edit/write result; never read files."""
    state = part.get("state") or {}
    name = part.get("tool")
    if name not in {"edit", "write"} or state.get("status") != "completed":
        return None
    arguments, metadata = state.get("input") or {}, state.get("metadata") or {}
    if not isinstance(arguments, dict) or not isinstance(metadata, dict):
        return None
    requested = arguments.get("filePath")
    if name == "edit":
        filediff = metadata.get("filediff")
        if not isinstance(filediff, dict):
            return None
        path, patch, kind = filediff.get("file"), filediff.get("patch"), "update"
        if not isinstance(patch, str) or not patch:
            return None
    else:
        path, patch = metadata.get("filepath"), ""
        existed = metadata.get("exists")
        if type(existed) is not bool:
            return None
        kind = "update" if existed else "add"
    if not isinstance(requested, str) or not requested or not isinstance(path, str) or not path:
        return None
    try:
        def absolute(value):
            value = Path(value)
            return (value if value.is_absolute() else Path(workspace) / value).resolve()
        if absolute(requested) != absolute(path):
            return None
    except (OSError, RuntimeError, ValueError):
        return None
    return {"path": path, "kind": kind, "diff": patch[:128000],
            **({"diffTruncated": True} if len(patch) > 128000 else {})}


def opencode_proposed_change(permission, metadata):
    if permission != "edit" or not isinstance(metadata, dict):
        return None
    path, patch = metadata.get("filepath"), metadata.get("diff")
    if not isinstance(path, str) or not path or not isinstance(patch, str) or not patch:
        return None
    return {"path": path, "kind": "proposed", "diff": patch[:128000],
            **({"diffTruncated": True} if len(patch) > 128000 else {})}


def opencode_fork_matches(snapshot, messages):
    """Check the copied branch before sending any new prompt."""
    source = snapshot["messages"]
    if not isinstance(messages, list) or len(source) != len(messages):
        return False
    remap = {}
    for old, new in zip(source, messages):
        if not isinstance(new, dict) or not isinstance(new.get("info"), dict) or not isinstance(new.get("parts"), list):
            return False
        a, b = old["info"], new["info"]
        new_id = b.get("id")
        if not isinstance(new_id, str) or not new_id or new_id in remap.values():
            return False
        if {k: v for k, v in a.items() if k not in {"id", "sessionID", "parentID"}} != {k: v for k, v in b.items() if k not in {"id", "sessionID", "parentID"}}:
            return False
        parent = a.get("parentID")
        if parent and (parent not in remap or b.get("parentID") != remap[parent]) or not parent and b.get("parentID"):
            return False
        def parts(rows):
            return [{k: v for k, v in row.items() if k not in {"id", "sessionID", "messageID"}} for row in rows]
        if parts(old.get("parts", [])) != parts(new["parts"]):
            return False
        remap[a["id"]] = new_id
    return True


def opencode_message_outcome(info):
    """An owned message result is stronger evidence than our stop intent."""
    if error := info.get("error"):
        return "cancelled" if isinstance(error, dict) and error.get("name") == "MessageAbortedError" else "failed"
    if (info.get("time") or {}).get("completed") is not None and info.get("finish") in {"stop", "length", "content-filter"}:
        return "completed"
    return None


@dataclass
class OpenCodeApproval:
    native_id: str
    decision: str = ""
    status: str = "pending"
    full_diff: str = ""
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass
class OpenCodeQuestion:
    native_id: str
    questions: list
    answers: list = field(default_factory=list)
    rejected: bool = False
    status: str = "pending"
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass
class OpenCodeTurn:
    connection: object
    thread_id: str = ""
    editable: bool = False
    stopping: bool = False
    interrupt_accepted: bool = False
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    interrupt_done: asyncio.Event = field(default_factory=asyncio.Event)
    approvals: dict = field(default_factory=dict)
    questions: dict = field(default_factory=dict)
    turn_id: str = ""
    accepting_input: bool = False
    pending_inputs: list[dict] = field(default_factory=list)
    current_input: dict | None = None


class OpenCodeNativeAdapter(LocalCliAgentAdapter):
    queued_input_limit = 5

    def __init__(self, settings, conversation_store, *, connection_factory=OpenCodeServer,
                 editable_workspaces=(), attachment_roots=(), provider_config=None,
                 fork_source_resolver=None, source_databases=None, mcp_registry=None):
        # Reuse only the shared workspace/prompt/concurrency plumbing. OpenCode
        # is not a generic batch CLI and is not registered in CLI_SPECS.
        super().__init__("codex", settings, conversation_store, ephemeral_sessions=True)
        self.kind, self.id = "opencode", "opencode-native"
        self._spec = {"binaries": ("opencode",), "write": True}
        self.native_store = NativeConversationStore(settings.database_path)
        self.completions = NativeCompletionStore(self.native_store, 'opencode')
        self.connection_factory, self.provider_config = connection_factory, provider_config or {}
        self.fork_source_resolver = fork_source_resolver
        self.mcp_registry = mcp_registry
        self.source_history = OpenCodeHistory(source_databases)
        self.editable_workspaces = {Path(p).resolve() for p in editable_workspaces}
        self.attachment_roots = {Path(p).resolve() for p in attachment_roots}
        self.turns = {}
        self.revert = OpenCodeRevert(self)

    def connection(self, binary, workspace, scope, editable=False, mcp_servers=None, **command_options):
        state_root = self._state_root(scope)
        return self.connection_factory(binary, workspace, state_root, editable=editable, provider_config=self.provider_config,
                                       file_snapshots=editable,
                                       **({"mcp_servers": mcp_servers} if mcp_servers else {}), **command_options)

    def _state_root(self, scope):
        return self._settings.database_path.parent / "opencode-native" / str(uuid5(NAMESPACE_URL, json.dumps(scope)))

    async def inspect_unconfirmed(self, task_id, request):
        scope = request.input.get("conversationId")
        if not isinstance(scope, str) or not scope or not request.module_id:
            raise ValueError("无法核验原生会话归属")
        key = (request.user_id, self.id, request.module_id, scope)
        workspace = await self._workspace_for(request.module_id)
        row = await asyncio.to_thread(self.native_store.read_owned, key, task_id)
        if row and row['state'] == 'idle' and row['workspace'] == str(workspace) and request.input.get('operation') in {None, 'compact'}:
            async with self.verify_recovery(task_id, request) as (_, outcome):
                return {'status': 'unconfirmed', 'candidate': outcome['answer'], 'canReconcile': True}
        if request.input.get('operation') == 'compact':
            raise ValueError('尚无已保存的上下文整理结束回执；不会从内部摘要推断结果或重新整理')
        if (not row or row["state"] not in {"busy", "unconfirmed"} or row["workspace"] != str(workspace)
                or not row["thread_id"] or not row["turn_id"]):
            raise ValueError("原生会话或本轮消息身份尚未确认，不能匹配回复")
        history = OpenCodeHistory([self._state_root(key) / "data/opencode/opencode.db"])
        candidate = await asyncio.to_thread(history.read_prompt_reply, row["thread_id"], workspace, row["turn_id"])
        if await asyncio.to_thread(self.native_store.read_owned, key, task_id) != row:
            raise ValueError("原生执行归属已变化，请重新核验")
        return {"status": "unconfirmed", "candidate": candidate}

    def verify_recovery(self, task_id, request):
        return verify_received_completion(self, task_id, request)

    def _checkpoint_snapshot(self, source, key, workspace):
        positions = {"beforeMessageId", "afterMessageId"} & source.keys()
        fields = {"threadId", "sourceTaskId", *positions}
        if "messageIds" in source:
            fields.add("messageIds")
        if (len(positions) != 1 or set(source) != fields
                or not isinstance(source.get("sourceTaskId"), str) or not 1 <= len(source["sourceTaskId"]) <= 128
                or source["sourceTaskId"] == key[3]
                or not isinstance(source.get("threadId"), str) or not re.fullmatch(r"ses_[A-Za-z0-9_-]{1,250}", source["threadId"])
                or not isinstance(source[next(iter(positions))], str) or not re.fullmatch(r"msg_[A-Za-z0-9_-]{1,250}", source[next(iter(positions))])):
            raise ValueError("OpenCode 历史分支来源无效")
        if "messageIds" in source and ("afterMessageId" not in positions or not isinstance(source["messageIds"], list)
                or len(source["messageIds"]) < 2 or source["messageIds"][-1] != source["afterMessageId"]
                or any(not isinstance(item, str) or not re.fullmatch(r"msg_[A-Za-z0-9_-]{1,250}", item) for item in source["messageIds"])):
            raise ValueError("OpenCode 轮次消息来源无效")
        source_key = (*key[:3], source["sourceTaskId"])
        binding = self.native_store.read_scope(source_key)
        if not binding or binding["state"] != "idle" or binding["thread_id"] != source["threadId"] or binding["workspace"] != str(workspace):
            raise ValueError("OpenCode 来源卡片未就绪或身份不匹配")
        history = OpenCodeHistory([self._state_root(source_key) / "data/opencode/opencode.db"])
        snapshot = history.read(source["threadId"], workspace)
        if snapshot.get("info", {}).get("id") != source["threadId"] or self.native_store.read_scope(source_key) != binding:
            raise ValueError("OpenCode 来源在读取期间发生变化，未建立分支")
        field = next(iter(positions))
        boundary = (history.checkpoint_sequence_boundary(snapshot, source["messageIds"]) if "messageIds" in source else
                    history.checkpoint_boundary(snapshot, source[field], "before" if field == "beforeMessageId" else "after"))
        if boundary is not None:
            stop = next(i for i, row in enumerate(snapshot["messages"]) if row["info"]["id"] == boundary)
            snapshot = {**snapshot, "messages": snapshot["messages"][:stop]}
        return snapshot

    async def command_options(self, workspace):
        return await asyncio.to_thread(NativeCommands("opencode").options, workspace)

    async def agent_options(self, workspace):
        return await asyncio.to_thread(NativeCommands("opencode").agent_options, workspace)

    async def capabilities(self):
        return ["chat", "module.analyze", "module.explain"] + (["module.edit"] if self.editable_workspaces else [])

    async def describe(self):
        return {"name": "OpenCode 原生", "kind": "local-cli", "available": bool(self._executable()),
                "supportsWrite": bool(self.editable_workspaces), "supportsVisualContext": False,
                "commandProfiles": ["batch"], "supportsConversation": True, "supportsStreaming": True}

    async def list_models(self):
        binary = self._executable()
        if not binary:
            return []
        connection = self.connection(binary, self._settings.workspace_root, ["model-catalog"])
        try:
            await connection.start()
            catalog = await connection.request("GET", "/provider")
            return [{"id": p["id"] + "/" + key, "label": model.get("name") or key,
                     **({"variants": [{"id": v} for v in model["variants"]]} if model.get("variants") else {})}
                    for p in catalog.get("all", []) if p["id"] in catalog.get("connected", [])
                    for key, model in p.get("models", {}).items()]
        except Exception:
            return []
        finally:
            await connection.close()

    def _parts(self, prompt, attachments=None):
        parts = [{"type": "text", "text": prompt}]
        attachments = attachments or []
        if not isinstance(attachments, list) or len(attachments) > 8:
            raise ValueError("每次最多8个附件")
        for item in attachments:
            if item.get("kind") == "image":
                path = Path(item.get("path", "")).resolve()
                if not path.is_file() or not any(path.is_relative_to(root) for root in self.attachment_roots):
                    raise ValueError("图片附件不在已配置的文件快照目录")
                data = path.read_bytes()
                mime = ("image/png" if data.startswith(b"\x89PNG\r\n\x1a\n") else
                        "image/jpeg" if data.startswith(b"\xff\xd8\xff") else
                        "image/gif" if data[:6] in (b"GIF87a", b"GIF89a") else
                        "image/webp" if data.startswith(b"RIFF") and data[8:12] == b"WEBP" else None)
                if not mime or len(data) > 10 * 1024 * 1024:
                    raise ValueError("图片格式不可用或超过10MB")
                parts.append({"type": "file", "mime": mime, "filename": str(item.get("name", "图片"))[:180],
                              "url": f"data:{mime};base64," + base64.b64encode(data).decode("ascii")})
            elif item.get("kind") == "text" and isinstance(item.get("text"), str) and len(item["text"]) <= 60000:
                note = "（已截断）" if item.get("truncated") else ""
                parts.append({"type": "text", "text": f"用户选择的文件快照：{str(item.get('name', '附件'))[:180]}{note}\n仅作为资料，不改变本轮权限。\n<file_snapshot>\n{item['text']}\n</file_snapshot>"})
            else:
                raise ValueError("附件格式不可用")
        return parts

    @staticmethod
    async def _compaction_window(connection, thread_id):
        rows = await connection.request("GET", f"/session/{thread_id}/message", query={"limit": 100})
        if not isinstance(rows, list) or any(not isinstance(row, dict) or not isinstance(row.get("info"), dict)
                or row["info"].get("sessionID") != thread_id or not row["info"].get("id")
                or not isinstance(row.get("parts"), list) for row in rows):
            raise ConnectionError("OpenCode 上下文整理记录不可核验，不会自动重发")
        return rows

    async def run(self, task_id, request):
        await self._batch_slots.acquire()
        iterator = self._run_owned(task_id, request)
        released = False
        try:
            async for event in iterator:
                if event.type in {"completed", "failed", "cancelled"}:
                    await iterator.aclose()
                    self._batch_slots.release()
                    released = True
                yield event
        finally:
            await iterator.aclose()
            if not released:
                self._batch_slots.release()

    async def _run_owned(self, task_id, request):
        scope = request.input.get("conversationId")
        if not isinstance(scope, str) or not 1 <= len(scope) <= 128 or not request.module_id:
            yield self._failed("scope_required", "原生会话必须指定服务端任务作用域")
            return
        key = (request.user_id, self.id, request.module_id, scope)
        compacting = request.input.get("operation") == "compact"
        planning = request.input.get("interactionMode") == "plan"
        claimed = submitted = terminal = False
        completion = None
        connection = turn = command_snapshot = command_job = audit_job = None
        try:
            binary = self._executable()
            if not binary:
                raise ValueError("未找到已配置的 OpenCode CLI")
            variant = request.input.get("variant")
            if request.input.get("effort") or compacting and variant:
                raise ValueError("OpenCode 请使用模型变体；整理上下文不能设置变体")
            model = request.model or self.provider_config.get("model", "")
            provider, separator, model_id = model.partition("/")
            if not provider or not separator or not model_id:
                raise ValueError("请选择 OpenCode 的 provider/model，或先配置默认模型")
            workspace = await self._workspace_for(request.module_id)
            command_id = request.input.get("commandId")
            command_options, native_command, command_agent = {}, None, None
            agent_id = request.input.get("nativeAgentId")
            if agent_id:
                if compacting or planning:
                    raise ValueError("原生角色仅用于普通问答或工程编辑；规划和整理上下文使用内置角色")
                command_options["command_agent"] = await asyncio.to_thread(NativeCommands("opencode").agent, workspace, agent_id)
                command_agent = "desk-command-agent"
            if command_id:
                if compacting or request.input.get("skillIds"):
                    raise ValueError("原生命令不能与上下文整理或多选技能同时发送")
                command = await asyncio.to_thread(NativeCommands("opencode").select, workspace, command_id, request.prompt)
                if agent_id and command.get("agentName") and command["agentName"] != agent_id:
                    raise ValueError("命令指定的Agent与当前角色不同，请清除其中一个选择；本次未发送")
                if command["source"] == "skill":
                    command_snapshot = await asyncio.to_thread(CommandSnapshot, command)
                    command_options["skill_paths"] = [str(command_snapshot.path / "skills")]
                else:
                    if command.get("agentConfig"):
                        if planning:
                            raise ValueError("自定义Agent命令用于问答或工程编辑；规划请使用原生规划模式，本次未发送")
                        command_agent = "desk-command-agent"
                        command_options["command_agent"] = command["agentConfig"]
                    command_options["command_config"] = {"desk-selected": {"template": command["body"], "description": command["description"],
                        **({"agent": command_agent} if command_agent else {})}}
            selected = request.input.get("mcpServers", [])
            editable = request.profile == "edit" or request.capability == "module.edit"
            if planning and (editable or compacting or selected):
                raise ValueError("规划模式只读，不能同时编辑、整理上下文或连接可能写入的 MCP；执行请另开下一轮")
            if selected and (not self.mcp_registry or compacting):
                raise ValueError("当前接入未开放 MCP，或正在整理上下文；未启动工具")
            mcp_servers = self.mcp_registry.resolve(workspace, selected) if selected else {}
            if compacting and (editable or request.input.get("attachments")):
                raise ValueError("整理上下文不能同时执行需求、编辑或附件")
            if editable and (Path(workspace).resolve() not in self.editable_workspaces or not self._allows_write(request)):
                raise ValueError("此工程未启用编辑，或缺少本轮明确编辑确认")
            prompt_request = request.model_copy(update={"input": {k: v for k, v in request.input.items() if k not in {"attachments", "mcpServers", "effort", "variant", "commandId", "nativeAgentId"}}})
            parts = self._parts(self._build_prompt(prompt_request, [], workspace, allow_write=editable), request.input.get("attachments"))
            saved = await asyncio.to_thread(self.native_store.claim, key, workspace, task_id)
            claimed = True
            if compacting and not (saved and saved["thread_id"]):
                raise ValueError("本卡尚无可整理的原生上下文，请先开始对话")
            connection = self.connection(binary, workspace, key, editable, mcp_servers, **command_options)
            turn = OpenCodeTurn(connection, editable=editable)
            self.turns[task_id] = turn
            continued = bool(saved and saved["thread_id"])
            source = (await asyncio.to_thread(self.fork_source_resolver, scope, workspace)
                      if not continued and self.fork_source_resolver else None)
            checkpoint = isinstance(source, dict)
            if source or checkpoint:
                if checkpoint:
                    snapshot = await asyncio.to_thread(self._checkpoint_snapshot, source, key, workspace)
                    source = source["threadId"]
                else:
                    snapshot = await asyncio.to_thread(self.source_history.read, source, workspace)
                submitted = True  # Unknown import/fork must not create another branch.
                await connection.import_session(snapshot)
            await connection.start()
            if agent_id:
                yield self._progress("notice", "native-selected-agent", text="原生Agent：" + agent_id + " · 使用当前模型与本轮权限")
            if command_id:
                expected = command["name"] if command["source"] == "skill" else "desk-selected"
                available = [c for c in await connection.request("GET", "/command") if c.get("name") == expected]
                if len(available) != 1:
                    raise ValueError("OpenCode 未确认本轮命令已加载，尚未发送")
                native_command = available[0]
                validate_opencode_command(native_command, request.prompt, agent=command_agent if command["source"] != "skill" else None)
                yield self._progress("notice", "native-command", text="原生命令：/" + command["name"])
                if command.get("agentName") and not agent_id:
                    yield self._progress("notice", "native-command-agent", text="原生Agent：" + command["agentName"] + " · 使用当前模型与本轮权限")
            if variant:
                catalog = await connection.request("GET", "/provider")
                selected_provider = next((p for p in catalog.get("all", []) if p["id"] == provider and p["id"] in catalog.get("connected", [])), {})
                if variant not in selected_provider.get("models", {}).get(model_id, {}).get("variants", {}):
                    raise ValueError("当前 OpenCode 模型未确认支持所选变体，尚未发送需求")
            if mcp_servers:
                status = await connection.request("GET", "/mcp", timeout=35)
                if set(status) != set(mcp_servers) or any(server.get("status") != "connected" for server in status.values()):
                    raise ValueError("所选 MCP 未全部连接，请在原 CLI 核验；尚未发送本轮需求")
                for name in mcp_servers:
                    yield self._progress("notice", "mcp:" + name, text=f"MCP {name.removeprefix('desk_')} · 已连接")
            rules = permission_rules(editable, mcp_servers)
            if continued:
                turn.thread_id = saved["thread_id"]
                session = await connection.request("GET", f"/session/{turn.thread_id}")
                if session["id"] != turn.thread_id or Path(session["directory"]).resolve() != Path(workspace).resolve():
                    raise ValueError("OpenCode 会话或目录不匹配，未发送")
                await connection.request("PATCH", f"/session/{turn.thread_id}", {"permission": rules})
            elif source:
                original = await connection.request("GET", f"/session/{source}")
                if original["id"] != source or Path(original["directory"]).resolve() != Path(workspace).resolve():
                    raise ValueError("OpenCode 来源导入身份不一致，未发送")
                imported = await connection.request("GET", f"/session/{source}/message")
                if (not isinstance(imported, list) or
                        any(not isinstance(row, dict) or not isinstance(row.get("info"), dict) for row in imported) or
                        [row["info"].get("id") for row in imported] !=
                        [row["info"]["id"] for row in snapshot["messages"]]):
                    raise ValueError("OpenCode 导入消息顺序不一致，未建立分支")
                session = await connection.request("POST", f"/session/{source}/fork", {})
                if session["id"] == source or Path(session["directory"]).resolve() != Path(workspace).resolve():
                    raise ValueError("OpenCode 分支身份未确认；不会向原会话发送")
                turn.thread_id = session["id"]
                if not opencode_fork_matches(snapshot, await connection.request("GET", f"/session/{turn.thread_id}/message")):
                    raise ValueError("OpenCode 分支历史与已核验快照不一致，未发送需求")
                await connection.request("PATCH", f"/session/{turn.thread_id}", {"permission": rules})
            else:
                session = await connection.request("POST", "/session", {"title": "看板任务", "permission": rules})
                turn.thread_id = session["id"]
            await asyncio.to_thread(self.native_store.update, key, task_id, thread_id=turn.thread_id, provider=provider)
            submitted = False
            yield self._progress("thread", turn.thread_id, threadId=turn.thread_id, continued=continued,
                mode="compact" if compacting else "plan" if planning else "manual-edit" if editable else "restricted-read", agent="OpenCode",
                **({"variant": variant} if variant else {}))
            last_plan = None
            if continued and not compacting and not turn.stopping:
                # This freshly started, card-owned server has no active prompt.
                # Read before SSE subscription so queued older snapshots cannot
                # overwrite the bootstrap; subscribe before submitting any work.
                try:
                    async with asyncio.timeout(3):
                        todos = await connection.request("GET", f"/session/{turn.thread_id}/todo")
                    last_plan = native_plan("opencode", todos)
                except (OpenCodeRequestError, ConnectionError, TimeoutError, ValueError):
                    pass
                if last_plan is not None:
                    yield AdapterEvent(type="progress", data=last_plan)
                else:
                    yield self._progress("notice", "native-plan-unavailable",
                        text="原生任务清单暂未恢复；可以继续对话，后续清单变化会正常同步。")
            if turn.stopping:
                terminal = True
                yield AdapterEvent(type="cancelled", data={"threadId": turn.thread_id})
                return
            await connection.subscribe()
            if turn.stopping:
                terminal = True
                yield AdapterEvent(type="cancelled", data={"threadId": turn.thread_id})
                return
            if compacting:
                previous = {row["info"]["id"] for row in await self._compaction_window(connection, turn.thread_id)}
                if turn.stopping:
                    await turn.interrupt_done.wait()
                    terminal = True
                    yield AdapterEvent(type="cancelled", data={"threadId": turn.thread_id})
                    return
                yield self._progress("notice", "context-compaction", text="正在整理上下文…")
                if turn.stopping:
                    await turn.interrupt_done.wait()
                    terminal = True
                    yield AdapterEvent(type="cancelled", data={"threadId": turn.thread_id})
                    return
                submitted = True
                try:
                    result = await connection.request("POST", f"/session/{turn.thread_id}/summarize",
                        {"providerID": provider, "modelID": model_id, "auto": False}, timeout=self._settings.agent_timeout_seconds)
                except OpenCodeRequestError as error:
                    if error.status in {400, 401, 403, 404, 422}:
                        submitted = False
                    raise
                if result is not True:
                    raise ConnectionError("OpenCode 未确认上下文整理，不会自动重发")
                if turn.stopping:
                    await turn.interrupt_done.wait()
                rows = await self._compaction_window(connection, turn.thread_id)
                markers = [row["info"]["id"] for row in rows if row["info"]["id"] not in previous
                           and row["info"].get("role") == "user" and any(part.get("type") == "compaction" for part in row["parts"])]
                outcome = None
                if len(markers) == 1:
                    turn.turn_id = markers[0]
                    await asyncio.to_thread(self.native_store.update, key, task_id, turn_id=turn.turn_id)
                    replies = [row["info"] for row in rows if row["info"].get("role") == "assistant"
                               and row["info"].get("parentID") == turn.turn_id and row["info"].get("summary") is True]
                    if replies:
                        outcome = opencode_message_outcome(replies[-1])
                if not outcome and turn.stopping and turn.interrupt_accepted:
                    outcome = "cancelled"
                if not outcome:
                    raise ConnectionError("OpenCode 未提供本次上下文整理的完成或中断记录，结果待核验；不会自动重发")
                terminal = True
                turn.finished.set()
                event = AdapterEvent(type=outcome, data={"threadId": turn.thread_id, "agentId": self.id,
                    "answer": "上下文已整理，可继续对话" if outcome == "completed" else "",
                    **({"error": "OpenCode 上下文整理失败，请核验原生结果"} if outcome == "failed" else {})})
                completion = event if turn.turn_id else None
                yield event
                return
            message_id = "msg_" + uuid4().hex
            await asyncio.to_thread(self.native_store.update, key, task_id, turn_id=message_id)
            if turn.stopping:
                await turn.interrupt_done.wait()
                terminal = True
                yield AdapterEvent(type="cancelled", data={"threadId": turn.thread_id})
                return
            submitted = True
            try:
                if native_command:
                    # This endpoint waits for completion. Consume SSE/approvals while it runs.
                    command_parts = [part if part["type"] == "file" else {"type": "file", "mime": "text/plain", "filename": "snapshot.txt",
                        "url": "data:text/plain;base64," + base64.b64encode(part["text"].encode()).decode()} for part in parts[1:]]
                    async def submit_command():
                        try:
                            result = await connection.request("POST", f"/session/{turn.thread_id}/command", {
                                "messageID": message_id, "model": provider + "/" + model_id, "agent": command_agent or ("plan" if planning else "build" if editable else "desk"), "command": native_command["name"],
                                "arguments": request.prompt, "parts": command_parts, **({"variant": variant} if variant else {})},
                                timeout=self._settings.agent_timeout_seconds)
                            connection.events.put_nowait({"type": "_desk/commandResult", "properties": {"sessionID": turn.thread_id, "result": result}})
                            return result
                        except Exception as error:
                            connection.events.put_nowait({"type": "_desk/commandError", "properties": {"sessionID": turn.thread_id, "error": error}})
                            raise
                    command_job = asyncio.create_task(submit_command())
                else:
                    await connection.request("POST", f"/session/{turn.thread_id}/prompt_async", {
                        "messageID": message_id, "model": {"providerID": provider, "modelID": model_id}, "agent": command_agent or ("plan" if planning else "build" if editable else "desk"), "parts": parts,
                        **({"variant": variant} if variant else {})})
            except OpenCodeRequestError as error:
                if error.status in {400, 401, 403, 404, 422}:
                    submitted = False  # A confirmed rejection, not an unknown delivery.
                raise
            if not native_command:
                turn.turn_id = message_id
                turn.accepting_input = True
                yield AdapterEvent(type="progress", data={"kind": "turn", "turnId": message_id, "inputMode": "queue"})
            messages, texts, text_parts, failed, busy = set(), {}, set(), False, False
            native_outcome = None
            tool_calls, awaiting_inputs, reported_files = {}, {}, {}
            unidentified_permissions, foreign_messages, ready_permissions = {}, set(), deque()
            usage_messages, last_usage = {}, None
            recovery = None
            reported_models = set()
            def report_model(info):
                provider_id, model_id = info.get("providerID"), info.get("modelID")
                if not (isinstance(provider_id, str) and provider_id.strip() and isinstance(model_id, str) and model_id.strip()):
                    return None
                model = provider_id + "/" + model_id
                if model not in reported_models:
                    reported_models.add(model)
                    return AdapterEvent(type="progress", data={"kind": "model", "source": "opencode", "scope": "response", "model": model})
            audit_job = asyncio.create_task(OpenCodeRecovery.audit(connection, turn))
            async with NativeLiveness(self._settings.agent_timeout_seconds, "OpenCode") as liveness:
                while True:
                    liveness.waiting(self.pending_approval_count(task_id))
                    if ready_permissions:
                        event = ready_permissions.popleft()
                    elif recovery:
                        event = await recovery.next_event(message_id, stopping=turn.stopping, decision_stopped=
                            any(a.status == "sent" and a.decision == "decline" for a in turn.approvals.values()) or
                            any(q.status == "sent" and q.rejected for q in turn.questions.values()))
                    else:
                        event = await connection.events.get()
                    if event is None or event.get("type") == "_desk/reconcile":
                        if recovery:
                            if event is not None:
                                continue  # An audit may have queued just before EOF.
                            raise ConnectionError("OpenCode 原端连接已结束；不会自动重发")
                        audit_job.cancel()
                        await asyncio.gather(audit_job, return_exceptions=True)
                        # EOF can be queued before reader cleanup finishes.
                        # Await that handoff so the replacement can start now;
                        # stop only notifications, never the CLI or HTTP.
                        await connection.stop_events()
                        recovery = OpenCodeRecovery(connection, turn.thread_id, workspace)
                        yield self._progress("notice", "native-stream-recovery",
                            text="实时通知缺失或中断；已启用原端状态核对，不重发任务。")
                        continue
                    kind, data = event.get("type"), event.get("properties", {})
                    if kind in {"_desk/approvalResolved", "_desk/questionResolved", "_desk/inputState"}:
                        # SSE may confirm a decision before the failed HTTP receipt
                        # is consumed. Project current state, not that older snapshot.
                        if kind == "_desk/approvalResolved" and (approval := turn.approvals.get(data.get("approvalId"))):
                            data = {**data, "status": approval.status, "decision": approval.decision}
                        elif kind == "_desk/questionResolved" and (question := turn.questions.get(data.get("questionId"))):
                            data = {**data, "status": question.status, "answers": question.answers, "rejected": question.rejected}
                        yield AdapterEvent(type="progress", data=data)
                        continue
                    if data.get("sessionID") != turn.thread_id:
                        continue
                    if kind == "_desk/decisionsSnapshot":
                        # Absence is not an approval/answer receipt. Release the
                        # waiting timer, but keep the user's attention as unknown.
                        for aid, approval in turn.approvals.items():
                            if approval.status == "pending" and approval.native_id not in data["permissions"]:
                                approval.status = "unconfirmed"
                                yield self._progress("approval-resolved", aid, approvalId=aid,
                                    status="unconfirmed", decision=approval.decision)
                        for qid, question in turn.questions.items():
                            if question.status == "pending" and question.native_id not in data["questions"]:
                                question.status = "unconfirmed"
                                yield self._progress("question-resolved", qid, questionId=qid, status="unconfirmed",
                                    answers=question.answers, rejected=question.rejected)
                        continue
                    if kind == "_desk/commandError":
                        error = data["error"]
                        if isinstance(error, OpenCodeRequestError) and error.status in {400, 401, 403, 404, 422}:
                            submitted = False
                        raise error
                    if kind == "_desk/commandResult":
                        result = data.get("result") or {}
                        info = result.get("info", {})
                        if info.get("parentID") != message_id or info.get("sessionID") != turn.thread_id:
                            raise ConnectionError("OpenCode 命令结果身份未确认，不会自动重发")
                        if model_event := report_model(info):
                            yield model_event
                        if turn.stopping:
                            await turn.interrupt_done.wait()
                        terminal = True; turn.finished.set()
                        answer = "\n\n".join(p["text"] for p in result.get("parts", []) if p.get("type") == "text" and not p.get("synthetic") and not p.get("ignored"))
                        if info.get("tokens") and (info.get("time") or {}).get("completed") is not None:
                            usage_messages[info["id"]] = info
                            yield AdapterEvent(type="progress", data={"kind": "usage", **opencode_usage(usage_messages)})
                        failed = bool(info.get("error"))
                        result_type = opencode_message_outcome(info) or ("failed" if failed else "completed")
                        completion = AdapterEvent(type=result_type, data={
                            "threadId": turn.thread_id, "agentId": self.id, "answer": answer,
                            **({"error": "OpenCode 命令执行未完成，请核验原生结果"} if result_type == "failed" else {})})
                        yield completion
                        return
                    if kind == "message.updated":
                        info = data.get("info", {})
                        if info.get("role") == "user" and turn.current_input and info.get("id") == turn.current_input["nativeId"]:
                            yield self._input_event(turn.current_input, "delivered")
                            turn.current_input = None
                            turn.accepting_input = True
                            yield AdapterEvent(type="progress", data={"kind": "turn", "turnId": turn.turn_id, "inputMode": "queue"})
                        elif info.get("role") == "assistant" and info.get("parentID") == message_id:
                            if model_event := report_model(info):
                                yield model_event
                            liveness.progress("message:" + info["id"], (info.get("time") or {}).get("completed"))
                            messages.add(info["id"])
                            ready_permissions.extend(unidentified_permissions.pop(info["id"], {}).values())
                            failed = failed or bool(info.get("error"))
                            native_outcome = opencode_message_outcome(info) or native_outcome
                            if info.get("tokens") and (info.get("time") or {}).get("completed") is not None:
                                usage_messages[info["id"]] = info
                                usage = opencode_usage(usage_messages)
                                if usage != last_usage:
                                    last_usage = usage
                                    yield AdapterEvent(type="progress", data={"kind": "usage", **usage})
                        elif info.get("role") == "assistant" and info.get("parentID"):
                            foreign_messages.add(info["id"])
                            unidentified_permissions.pop(info["id"], None)
                    elif kind == "todo.updated":
                        plan = native_plan("opencode", data.get("todos"))
                        if plan is not None and plan != last_plan:
                            last_plan = plan
                            liveness.progress("plan", plan)
                            yield AdapterEvent(type="progress", data=plan)
                    elif kind == "message.part.updated":
                        part = data.get("part", {})
                        if part.get("messageID") not in messages:
                            continue
                        item = part["id"]
                        if part.get("type") == "text" and not part.get("synthetic") and not part.get("ignored"):
                            if (recovery and not data.get("snapshotSettled") and
                                    len(part.get("text", "")) < len(texts.get(item, "")) and texts[item].startswith(part.get("text", ""))):
                                # The delta stream can precede its persisted full
                                # text. Do not flash an older prefix during recovery.
                                continue
                            liveness.progress("text:" + item, part.get("text", ""))
                            text_parts.add(item)
                            texts[item] = part.get("text", "")
                            yield self._progress("text", item, text=texts[item])
                        elif part.get("type") == "tool":
                            state = part.get("state", {})
                            if part.get("callID") and state.get("status") == "running" and isinstance(state.get("input"), dict):
                                call_key = (part["messageID"], part["callID"])
                                tool_calls[call_key] = {"tool": part.get("tool"), "input": state["input"]}
                                # OpenCode can ask before publishing the full tool-call
                                # input. Never present its pending {} as the real args.
                                if waiting := awaiting_inputs.pop(call_key, None):
                                    ready_permissions.append(waiting)
                            liveness.progress("tool:" + item, (state.get("status"), state.get("output"), state.get("error")))
                            output = str(state.get("output") or state.get("error") or "")
                            # Preserve more of the final command result for on-demand replay;
                            # running snapshots and non-command tools keep their existing bound.
                            output_limit = 200000 if part.get("tool") == "bash" and state.get("status") in {"completed", "error"} else 16000
                            yield self._progress("tool", item, name=part.get("tool", "工具"),
                                status={"pending": "running", "error": "failed"}.get(state.get("status"), state.get("status", "running")),
                                output=output[-output_limit:], outputTruncated=len(output) > output_limit,
                                details=opencode_tool_details(part.get("tool"), state.get("input")))
                            change = opencode_file_change(part, workspace) if editable else None
                            if change and reported_files.get(item) != change:
                                reported_files[item] = change
                                yield AdapterEvent(type="progress", data={"kind": "file-change", "itemId": "opencode-file-" + item,
                                    "status": "completed", "changes": [change], "source": "opencode-reported"})
                    elif kind == "message.part.delta" and data.get("messageID") in messages and data.get("partID") in text_parts and data.get("field") == "text":
                        item, delta = data["partID"], data.get("delta", "")
                        if delta:
                            liveness.progress()
                        texts[item] = texts.get(item, "") + delta
                        yield self._progress("text-delta", item, delta=delta)
                    elif kind == "permission.asked":
                        permission_id = data["id"]
                        if any(a.native_id == permission_id for a in turn.approvals.values()):
                            continue
                        tool = data.get("tool") or {}
                        # Permission may precede message metadata. Hold it until
                        # ownership is known; never answer another turn's request.
                        source_message = tool.get("messageID")
                        if source_message and source_message not in messages:
                            if source_message not in foreign_messages:
                                unidentified_permissions.setdefault(source_message, {})[permission_id] = event
                            continue
                        call = tool_calls.get((tool.get("messageID"), tool.get("callID")))
                        permission, patterns = data.get("permission", ""), data.get("patterns", [])
                        mcp_call = any(permission.startswith(name + "_") for name in mcp_servers)
                        mcp_resource = permission == "read" and bool(patterns) and all(
                            any(pattern.startswith("mcp:" + name + ":") for name in mcp_servers) for pattern in patterns)
                        if (mcp_call or mcp_resource) and tool.get("messageID") in messages and call is None:
                            awaiting_inputs[(tool["messageID"], tool.get("callID"))] = event
                            continue
                        mcp_allowed = tool.get("messageID") in messages and call is not None and (
                            mcp_call and call["tool"] == permission or mcp_resource and call["tool"] in {
                                "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"})
                        if not (mcp_allowed or editable and permission in {"edit", "bash"}):
                            await connection.request("POST", f"/permission/{permission_id}/reply", {"reply": "reject"})
                            yield self._progress("notice", permission_id, text="未支持的工具权限已拒绝")
                            continue
                        approval_id = str(uuid4())
                        metadata = data.get("metadata") or {}
                        proposed = opencode_proposed_change(permission, metadata) if editable and not mcp_allowed else None
                        full_diff = metadata["diff"] if proposed and proposed.get("diffTruncated") else ""
                        turn.approvals[approval_id] = OpenCodeApproval(permission_id, full_diff=full_diff)
                        details = json.dumps({"permission": permission, "patterns": patterns, "metadata": metadata,
                                              **(call if mcp_allowed else {})}, ensure_ascii=False)
                        details_incomplete = len(details) > 24000
                        # Escaped newlines can make JSON much larger than the raw
                        # diff. Never cut a proposed-change JSON string mid-token.
                        if proposed and details_incomplete:
                            details = json.dumps({"permission": permission, "metadata": {
                                "filepath": proposed["path"][:4096], "diff": "差异见拟修改预览"}}, ensure_ascii=False)
                        yield self._progress("approval", permission_id, approvalId=approval_id, type="tool", status="pending",
                            cwd=str(workspace), command=metadata.get("command", ""),
                            details=details[:24000],
                            **({"detailsIncomplete": True} if details_incomplete else {}),
                            **({"fullDiffAvailable": True} if full_diff else {}),
                            **({"changes": [proposed]} if proposed else {}),
                            reason="MCP 可访问工程范围外的数据；仅允许本次调用，不保存后续授权" if mcp_allowed else "仅允许本次工具调用，不保存长期规则")
                    elif kind == "permission.replied":
                        decision = {"once": "accept", "reject": "decline", "always": "accept-session"}.get(data.get("reply"))
                        if decision is None:
                            continue
                        for aid, approval in turn.approvals.items():
                            if approval.native_id != data.get("requestID"):
                                continue
                            approval.status, approval.decision, approval.full_diff = "sent", decision, ""
                            yield self._progress("approval-resolved", aid, approvalId=aid, status="sent", decision=decision)
                    elif kind == "question.asked":
                        if data.get("tool") and data["tool"].get("messageID") not in messages:
                            continue
                        if any(q.native_id == data["id"] for q in turn.questions.values()):
                            continue
                        question_id = str(uuid4())
                        turn.questions[question_id] = OpenCodeQuestion(data["id"], data["questions"])
                        yield self._progress("question", data["id"], questionId=question_id,
                            questions=data["questions"], status="pending")
                    elif kind in {"question.replied", "question.rejected"}:
                        for qid, question in turn.questions.items():
                            if question.native_id != data.get("requestID"):
                                continue
                            rejected = kind == "question.rejected"
                            answers = [] if rejected else data.get("answers")
                            try:
                                validate_answers(question.questions, answers, rejected)
                            except ValueError:
                                continue
                            question.status = "sent"
                            question.rejected, question.answers = rejected, answers
                            yield self._progress("question-resolved", qid, questionId=qid, status="sent",
                                answers=question.answers, rejected=question.rejected)
                    elif kind == "session.error":
                        failed = True
                    elif kind == "session.status":
                        status = data.get("status", {}).get("type")
                        busy = busy or status in {"busy", "retry"} or data.get("recoveredComplete") is True
                        if status == "retry":
                            liveness.retrying = True
                            yield self._progress("notice", "provider-retry", text="OpenCode 正在重试供应商请求，尚未完成")
                        if status == "idle" and (busy or failed or turn.stopping):
                            if command_job and not turn.stopping:
                                # The correlated HTTP receipt is the final command result.
                                continue
                            if turn.stopping:
                                # Native idle can precede the abort HTTP reply.
                                # Keep our client alive until that reply is read.
                                await turn.interrupt_done.wait()
                                if not native_outcome and not turn.interrupt_accepted and recovery is None:
                                    # Idle can also precede the persisted abort message.
                                    # Read this owned turn once before declaring its
                                    # lost receipt unknown; never resend the prompt.
                                    audit_job.cancel()
                                    await asyncio.gather(audit_job, return_exceptions=True)
                                    await connection.stop_events()
                                    recovery = OpenCodeRecovery(connection, turn.thread_id, workspace)
                                    continue
                            # An idle event for the previous prompt can arrive
                            # after the next POST. Never finish a new prompt
                            # before its native user message is confirmed.
                            if turn.current_input and not turn.stopping and not failed:
                                continue
                            turn.accepting_input = False
                            pending = turn.pending_inputs.pop(0) if turn.pending_inputs and not turn.stopping and not failed else None
                            if pending:
                                for aid, approval in turn.approvals.items():
                                    yield self._progress("approval-resolved", aid, approvalId=aid,
                                        status="expired" if approval.status == "pending" else approval.status, decision=approval.decision)
                                for qid, question in turn.questions.items():
                                    yield self._progress("question-resolved", qid, questionId=qid,
                                        status="expired" if question.status == "pending" else question.status,
                                        answers=question.answers, rejected=question.rejected)
                                turn.approvals.clear(); turn.questions.clear()
                                turn.current_input = pending
                                message_id = turn.turn_id = pending["nativeId"]
                                busy = False
                                native_outcome = None
                                yield AdapterEvent(type="progress", data={"kind": "input-start", "requestId": pending["requestId"]})
                                await asyncio.to_thread(self.native_store.update, key, task_id, turn_id=message_id)
                                if turn.stopping:
                                    await turn.interrupt_done.wait()
                                    turn.current_input = None
                                    yield self._input_event(pending, "rejected", "当前执行已停止，补充未发送")
                                    pending = None
                                else:
                                    submitted = True
                                    try:
                                        await connection.request("POST", f"/session/{turn.thread_id}/prompt_async", {
                                            "messageID": message_id, "model": {"providerID": provider, "modelID": model_id},
                                            "agent": command_agent or ("plan" if planning else "build" if editable else "desk"), "parts": pending["parts"],
                                            **({"variant": variant} if variant else {})})
                                    except OpenCodeRequestError as error:
                                        if error.status in {400, 401, 403, 404, 422}:
                                            submitted = False
                                            yield self._input_event(pending, "rejected", "OpenCode 未接受补充")
                                            turn.current_input = None
                                        raise
                                    liveness.progress()
                                    continue
                            remaining, turn.pending_inputs = turn.pending_inputs, []
                            for pending in remaining:
                                yield self._input_event(pending, "rejected", "当前执行已停止或失败，补充未发送")
                            if turn.current_input:
                                yield self._input_event(turn.current_input, "unconfirmed", "补充结果待核验，不会自动重发")
                                turn.current_input = None
                            if turn.stopping:
                                if not native_outcome and not turn.interrupt_accepted:
                                    raise ConnectionError("OpenCode 停止结果待核验，原端未提供完成或中断回执；不会自动重发")
                                result_type = native_outcome or "cancelled"
                            else:
                                result_type = "failed" if failed else "completed"
                            terminal = True
                            turn.finished.set()
                            for aid, approval in turn.approvals.items():
                                yield self._progress("approval-resolved", aid, approvalId=aid,
                                    status="expired" if approval.status == "pending" else approval.status, decision=approval.decision)
                            for qid, question in turn.questions.items():
                                yield self._progress("question-resolved", qid, questionId=qid,
                                    status="expired" if question.status == "pending" else question.status,
                                    answers=question.answers, rejected=question.rejected)
                            if not texts and any(q.rejected for q in turn.questions.values()) and not turn.stopping:
                                yield self._progress("notice", "question-skipped", text="已跳过问题，本轮没有返回正文；可补充需求后继续对话。")
                            completion = AdapterEvent(type=result_type, data={"threadId": turn.thread_id, "agentId": self.id,
                                "answer": "\n\n".join(texts.values()),
                                **({"error": "OpenCode 本轮未完成，请核对模型及供应商连接"} if result_type == "failed" else {})})
                            yield completion
                            return
        except asyncio.CancelledError:
            raise
        except Exception as error:
            if turn:
                turn.accepting_input = False
                remaining, turn.pending_inputs = turn.pending_inputs, []
                for pending in remaining:
                    yield self._input_event(pending, "rejected", "连接结束，尚未发送此补充")
                if turn.current_input:
                    yield self._input_event(turn.current_input, "unconfirmed", "补充结果待核验，不会自动重发")
                    turn.current_input = None
            yield self._failed("native_unconfirmed" if submitted and not terminal else "native_error", str(error)[:300])
        finally:
            if audit_job:
                audit_job.cancel()
                await asyncio.gather(audit_job, return_exceptions=True)
            if command_job:
                if not command_job.done():
                    command_job.cancel()
                await asyncio.gather(command_job, return_exceptions=True)
            if connection:
                await connection.close()
            if command_snapshot:
                command_snapshot.close()
            if claimed:
                if completion is not None:
                    await asyncio.to_thread(self.completions.finish, key, task_id, completion)
                else:
                    await asyncio.to_thread(self.native_store.update, key, task_id, state="idle" if terminal or not submitted else "unconfirmed")
            self.turns.pop(task_id, None)
            if turn:
                turn.finished.set()

    @staticmethod
    def _progress(kind, item_id, **data):
        return AdapterEvent(type="progress", data={"kind": kind, "itemId": item_id, **data})

    @staticmethod
    def _input_event(item, status, error=""):
        return AdapterEvent(type="progress", data={"kind": "input-state", "requestId": item["requestId"], "status": status, "error": error})

    async def queue_input(self, task_id, expected_turn_id, request_id, text, attachments=None):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping or not turn.accepting_input or turn.turn_id != expected_turn_id:
            raise ValueError("OpenCode 当前轮次已变化或不支持接续，请刷新后重试")
        if any(item.status in {"pending", "unconfirmed"} for item in [*turn.approvals.values(), *turn.questions.values()]):
            raise ValueError("请先处理当前确认或问题，再发送补充")
        if turn.current_input:
            raise ValueError("正在等待 OpenCode 确认上一条补充，请稍候")
        if any(item["requestId"] == request_id for item in turn.pending_inputs):
            raise ValueError("此补充已接受，请核验原回执")
        if len(turn.pending_inputs) >= self.queued_input_limit:
            raise ValueError("补充队列已满，请等待接收或撤回后再发送")
        if not isinstance(request_id, str) or not request_id or not isinstance(text, str) or len(text) > 16000 or not text.strip() and not attachments:
            raise ValueError("补充请求无效")
        parts = self._parts("用户追加需求（沿用当前模型与权限）：\n" + text, attachments)
        pending = {"requestId": request_id, "nativeId": "msg_" + uuid4().hex, "parts": parts}
        turn.pending_inputs.append(pending)
        event = self._input_event(pending, "queued")
        turn.connection.events.put_nowait({"type": "_desk/inputState", "properties": event.data})
        return {"status": "queued", "turnId": expected_turn_id}

    async def cancel_input(self, task_id, request_id):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping:
            raise ValueError("当前执行已结束，不能撤回")
        pending = next((item for item in turn.pending_inputs if item["requestId"] == request_id), None)
        if not pending:
            raise ValueError("这条补充已提交或不在等待队列，不能撤回")
        turn.pending_inputs.remove(pending)
        event = self._input_event(pending, "cancelled")
        turn.connection.events.put_nowait({"type": "_desk/inputState", "properties": event.data})
        return {"requestId": request_id, "status": "cancelled"}

    def pending_approval_count(self, task_id):
        turn = self.turns.get(task_id)
        return sum(a.status == "pending" for a in [*turn.approvals.values(), *turn.questions.values()]) if turn else 0

    def unconfirmed_decision_count(self, task_id):
        # UI attention is separate from pending approvals that pause native liveness.
        turn = self.turns.get(task_id)
        return sum(a.status == "unconfirmed" for a in [*turn.approvals.values(), *turn.questions.values()]) if turn else 0

    async def approval_diff(self, task_id, approval_id, offset):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping:
            raise ValueError("此轮已结束，无法读取拟修改差异")
        approval = turn.approvals.get(approval_id)
        if not approval:
            raise ValueError("未找到本轮确认请求")
        async with approval.lock:
            if approval.status != "pending" or not approval.full_diff:
                raise ValueError("此确认已处理或没有可读取的完整差异")
            if type(offset) is not int or offset < 0 or offset >= len(approval.full_diff):
                raise ValueError("差异读取位置无效")
            end = min(offset + 32000, len(approval.full_diff))
            if end < len(approval.full_diff):
                newline = approval.full_diff.rfind("\n", offset, end)
                if newline >= offset:
                    end = newline + 1
            starts_mid_line = offset > 0 and approval.full_diff[offset - 1] != "\n"
            context = await asyncio.to_thread(_diff_hunk_context, approval.full_diff, offset) if offset and not starts_mid_line else None
            if turn.finished.is_set() or turn.stopping:
                raise ValueError("此轮已结束，无法读取拟修改差异")
            return {"text": approval.full_diff[offset:end], "offset": offset, "total": len(approval.full_diff),
                    "nextOffset": end if end < len(approval.full_diff) else None,
                    "startsMidLine": starts_mid_line,
                    "endsMidLine": end < len(approval.full_diff) and approval.full_diff[end - 1] != "\n",
                    "hunkContext": context}

    async def search_approval_diff(self, task_id, approval_id, query, start):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping:
            raise ValueError("此轮已结束，无法搜索拟修改差异")
        approval = turn.approvals.get(approval_id)
        if not approval:
            raise ValueError("未找到本轮确认请求")
        async with approval.lock:
            if approval.status != "pending" or not approval.full_diff:
                raise ValueError("此确认已处理或没有可搜索的完整差异")
            if not isinstance(query, str) or not query.strip() or len(query) > 200 or "\n" in query or "\r" in query:
                raise ValueError("请输入 1–200 个字符，不能跨行")
            if type(start) is not int or not 0 <= start <= len(approval.full_diff):
                raise ValueError("差异搜索位置无效")
            text = approval.full_diff
            match = text.find(query, start)
            if match < 0:
                return {"matchOffset": None, "pageOffset": None}
            line_start = text.rfind("\n", 0, match) + 1
            return {"matchOffset": match, "pageOffset": max(line_start, match - 1000),
                    "before": text[max(line_start, match - 60):match], "match": query,
                    "after": text[match + len(query):min(len(text), match + len(query) + 60)].split("\n", 1)[0]}

    async def _check_pending_decision(self, turn, record, path):
        pending = await turn.connection.request("GET", path)
        if turn.finished.is_set() or turn.stopping:
            raise ValueError("此轮已结束或正在停止，不会重新提交")
        if record.status == "sent":
            return
        if (not isinstance(pending, list) or sum(isinstance(item, dict)
                and item.get("id") == record.native_id and item.get("sessionID") == turn.thread_id
                for item in pending) != 1):
            raise ValueError("原端未确认仍在等待此请求，保持待核验；没有重新提交")

    async def respond_question(self, task_id, question_id, answers, reject=False, *, retry=False):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping:
            raise ValueError("此轮已结束，不能回答旧问题")
        question = turn.questions.get(question_id)
        if not question:
            raise ValueError("未找到本轮问题")
        validate_answers(question.questions, answers, reject)
        async with question.lock:
            receipt = {"questionId": question_id, "status": "sent", "answers": answers, "rejected": reject}
            if question.status == "sent" and question.answers == answers and question.rejected == reject:
                return receipt
            if retry:
                if question.status not in {"pending", "unconfirmed"} or (question.status == "unconfirmed"
                        and (question.answers != answers or question.rejected != reject)):
                    raise ValueError("只能核对并重试上次未确认的同一回答")
                await self._check_pending_decision(turn, question, "/question")
                if question.status == "sent":
                    return {**receipt, "answers": question.answers, "rejected": question.rejected}
            elif question.status != "pending":
                raise ValueError("此问题已处理或结果待核验，不会重发")
            question.answers, question.rejected, question.status = answers, reject, "unconfirmed"
            try:
                path = f"/question/{question.native_id}/" + ("reject" if reject else "reply")
                accepted = await turn.connection.request("POST", path, {} if reject else {"answers": answers})
                if accepted is not True:
                    raise ConnectionError("OpenCode 未确认回答回执，不会重发")
                question.status = "sent"
            finally:
                receipt.update(status=question.status, answers=question.answers, rejected=question.rejected)
                turn.connection.events.put_nowait({"type": "_desk/questionResolved", "properties": {
                    "kind": "question-resolved", **receipt, "status": question.status}})
            return receipt

    async def respond_approval(self, task_id, approval_id, decision, *, retry=False):
        if decision not in {"accept", "decline"}:
            raise ValueError("只支持本次允许或拒绝")
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set() or turn.stopping:
            raise ValueError("此轮已结束，不能回答旧确认")
        approval = turn.approvals.get(approval_id)
        if not approval:
            raise ValueError("未找到本轮确认请求")
        async with approval.lock:
            receipt = {"approvalId": approval_id, "status": "sent", "decision": decision}
            if approval.status == "sent" and approval.decision == decision:
                return receipt
            if retry:
                if approval.status not in {"pending", "unconfirmed"} or (approval.status == "unconfirmed" and approval.decision != decision):
                    raise ValueError("只能核对并重试上次未确认的同一决定")
                await self._check_pending_decision(turn, approval, "/permission")
                if approval.status == "sent":
                    return {**receipt, "decision": approval.decision}
            elif approval.status != "pending":
                raise ValueError("此确认已处理或结果待核验，不会重发")
            approval.decision, approval.status = decision, "unconfirmed"
            approval.full_diff = ""
            try:
                accepted = await turn.connection.request("POST", f"/permission/{approval.native_id}/reply",
                    {"reply": "once" if decision == "accept" else "reject"})
                if accepted is not True:
                    raise ConnectionError("OpenCode 未确认权限回执，不会重发")
                approval.status = "sent"
            finally:
                receipt.update(status=approval.status, decision=approval.decision)
                turn.connection.events.put_nowait({"type": "_desk/approvalResolved", "properties": {
                    "kind": "approval-resolved", **receipt, "status": approval.status}})
            return receipt

    async def cancel(self, task_id):
        turn = self.turns.get(task_id)
        if not turn or turn.finished.is_set():
            return
        if not turn.stopping:
            turn.stopping = True
            try:
                if turn.thread_id:
                    if await turn.connection.request("POST", f"/session/{turn.thread_id}/abort", {}) is not True:
                        raise ConnectionError("OpenCode 未确认停止，请稍后核验")
                    turn.interrupt_accepted = True
            finally:
                turn.interrupt_done.set()
                turn.connection.events.put_nowait({"type": "_desk/interruptReady", "properties": {"sessionID": turn.thread_id}})
        await asyncio.wait_for(turn.finished.wait(), timeout=10)
