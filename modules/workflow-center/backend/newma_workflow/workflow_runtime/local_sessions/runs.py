"""Board-owned Run mapping. Execution belongs exclusively to the injected Gateway."""
from __future__ import annotations

import asyncio
import json

from ..agent_gateway import AgentTaskCreate
from .tasks import ACTIVE_RUNS, now, opencode_checkpoint_has_ambiguous_inputs, file_restore_blocked
from .native_revert import NativeReverts


def project_run_event(event, tool_output_id=None, *, compact=True):
    payload = event.model_dump(by_alias=True)
    data = payload.get("data", {})
    if tool_output_id is not None:
        if event.type == "progress" and data.get("kind") in {"tool", "tool-output"} and data.get("itemId") == tool_output_id:
            payload["data"] = {key: data[key] for key in ("kind", "itemId", "output", "delta", "outputTruncated", "childMessageId", "childOutput", "childOutputTruncated") if key in data}
        else:
            payload["data"] = {}
        return payload
    if not compact:
        return payload
    if event.type == "progress" and data.get("kind") in {"tool", "tool-output"}:
        field = "output" if data["kind"] == "tool" else "delta"
        output = data.get(field)
        if isinstance(output, str) and len(output) > 16000:
            data[field] = output[-16000:]
            data["outputTruncated"] = True
    return payload


def opencode_after_messages(run, events):
    receipts = {key for key, value in run.get("inputs", {}).items() if value.get("status") == "delivered"}
    if opencode_checkpoint_has_ambiguous_inputs(run, receipts):
        raise ValueError("OpenCode 补充结果待核验，不能确定历史分支边界")
    messages, accepted, pending, delivered = [], [], None, False
    for event in events:
        data = event.data
        if data.get("kind") == "input-start":
            if pending is not None or data.get("requestId") not in receipts or data["requestId"] in accepted:
                raise ValueError("OpenCode 补充事件不匹配，不能确定历史分支边界")
            pending, delivered = data["requestId"], False
        elif data.get("kind") == "input-state" and data.get("status") == "delivered":
            if pending != data.get("requestId") or delivered:
                raise ValueError("OpenCode 补充回执不匹配，不能确定历史分支边界")
            delivered = True
        elif data.get("kind") == "turn":
            identity = data.get("turnId")
            if not isinstance(identity, str) or not identity or identity in messages:
                raise ValueError("OpenCode 消息身份不唯一，不能确定历史分支边界")
            if messages:
                if pending is None or not delivered:
                    raise ValueError("OpenCode 补充消息缺少回执，不能确定历史分支边界")
                accepted.append(pending)
                pending, delivered = None, False
            elif pending is not None:
                raise ValueError("OpenCode 首条消息位置不确定")
            messages.append(identity)
    if not messages or pending is not None or set(accepted) != receipts:
        raise ValueError("OpenCode 补充消息不完整，不能确定历史分支边界")
    return {"turnId": messages[-1], "messageIds": messages, "receiptIds": accepted} if accepted else messages[0]


class BoardRuns:
    def __init__(self, store, gateway, targets, adapters, *, poll_seconds=1, attachments=None, source_validator=None, codex_profile="default", on_change=None):
        self.store, self.gateway = store, gateway
        # Server-owned IDs -> allowed module/workspace. Never accept browser cwd.
        self.targets, self.adapters = targets, adapters
        self.poll_seconds = poll_seconds
        self.attachments = attachments
        self.source_validator = source_validator
        self.codex_profile = codex_profile
        self.on_change = on_change
        self.jobs = {}
        self.lock = asyncio.Lock()
        self.native_reverts = NativeReverts(self, opencode_after_messages)

    def options(self):
        return {"enabled": True, "targets": [{"id": key, "label": value["label"], "editable": bool(value.get("editable"))}
                for key, value in self.targets.items()], "adapters": self.adapters, "attachments": bool(self.attachments),
                "note": ("原生模式保留本卡上下文、实时输出；Codex支持运行中追加。不接管已有IDE。OpenClaw工具权限由其自身配置决定，可能执行操作，看板不能逐次审批；其他Agent的工具权限也不是操作系统沙箱。"
                         if any(a.get("id") == "openclaw-native" for a in self.adapters) else
                         "原生模式保留本卡上下文、实时输出，模型在下一轮生效；Codex支持运行中追加。默认只读，编辑与额外工具逐次确认，不接管已有IDE。Claude/OpenCode工具权限不是操作系统沙箱。"
                         if any(a.get("conversation") for a in self.adapters) else "新建独立分析执行，不接管原会话；不执行返回的页面动作。")}

    async def connection_info(self, adapter_id):
        if not any(a['id'] == adapter_id and a.get('connectionInfo') for a in self.adapters) or not hasattr(self.gateway, 'connection_info'):
            raise ValueError('当前 Agent 未开放 CLI 连接信息')
        return await self.gateway.connection_info(adapter_id)

    async def inspect_unconfirmed(self, task_id, run_id):
        run = self.store.run(run_id)
        if not run or run['taskId'] != task_id or not self.store.get(task_id):
            raise ValueError('未找到本卡执行记录')
        target = self.targets.get(run['request']['targetId'])
        if (run['status'] != 'unconfirmed' or run['request']['adapter'] not in {'openclaw-native', 'claude-native', 'opencode-native', 'codex-native'}
                or not run.get('gatewayTaskId') or not target or not hasattr(self.gateway, 'inspect_unconfirmed')):
            raise ValueError('当前执行不可进行原会话核验')
        result = await self.gateway.inspect_unconfirmed(run['gatewayTaskId'], task_id, target['moduleId'])
        current = self.store.run(run_id)
        if not current or current['status'] != 'unconfirmed' or current.get('gatewayTaskId') != run['gatewayTaskId']:
            raise ValueError('执行状态已变化，请重新读取')
        agent = run['request']['adapter'].removesuffix('-native')
        supported = agent == 'codex' or agent in {'claude', 'opencode'} and result.get('canReconcile') is True
        operation = run['request'].get('operation')
        return {**result, 'canReconcile': bool(supported and (not operation or agent == 'opencode' and operation == 'compact')
            and hasattr(self.gateway, 'reconcile_' + agent))}

    async def reconcile(self, task_id, run_id):
        run = self.store.run(run_id)
        agent = run['request']['adapter'].removesuffix('-native') if run else ''
        if agent not in {'codex', 'claude', 'opencode'}:
            raise ValueError('当前 Agent 尚未启用恢复续聊')
        return await self._reconcile_native(task_id, run_id, agent)

    async def reconcile_codex(self, task_id, run_id):
        return await self._reconcile_native(task_id, run_id, 'codex')

    async def _reconcile_native(self, task_id, run_id, agent):
        async with self.lock:
            run, card = self.store.run(run_id), self.store.get(task_id)
            if not run or run['taskId'] != task_id or not card or card['disposition'] != 'active':
                raise ValueError('未找到可恢复的本卡执行')
            if run.get('nativeRecovery'):
                return run
            target = self.targets.get(run['request']['targetId'])
            if (run['status'] != 'unconfirmed' or run['request']['adapter'] != agent + '-native'
                    or run['request'].get('operation') and not (agent == 'opencode' and run['request']['operation'] == 'compact')
                    or not target or not run.get('gatewayTaskId')
                    or not hasattr(self.gateway, 'reconcile_' + agent)
                    or any(item.get('status') in {'queued', 'unconfirmed'}
                           for field in ('inputs', 'childInputs') for item in run.get(field, {}).values())
                    or file_restore_blocked(run)
                    or any(other['id'] != run_id and other['status'] in ACTIVE_RUNS | {'unconfirmed'}
                           for other in self.store.runs(task_id))):
                raise ValueError('当前轮次不可恢复续聊，请核对其他在途执行')
            task = await getattr(self.gateway, 'reconcile_' + agent)(run['gatewayTaskId'], task_id, target['moduleId'])
            receipt = (task.result or {}).get('nativeRecovery')
            if task.status not in {'completed', 'failed', 'cancelled'} or not receipt:
                raise ValueError('原轮次终态未确认，保持待核验')
            result = self.store.update_run(run_id, status=task.status, answer=task.result.get('answer', ''),
                error=task.error or '', nativeThreadId=receipt['threadId'], nativeRecovery=receipt,
                pendingApprovals=0, unconfirmedDecisions=0, completedAt=now())
            if self.on_change:
                self.on_change()
            return result

    async def mcp_options(self, target_id, adapter_id):
        if target_id not in self.targets or adapter_id not in {a["id"] for a in self.adapters}:
            raise ValueError("请选择服务端已配置的工程与 Agent")
        if not hasattr(self.gateway, "mcp_options"):
            return {"supported": False, "servers": [], "note": "当前服务尚未开放显式 MCP 接入"}
        return await self.gateway.mcp_options(self.targets[target_id].get("workspace"), adapter_id)

    async def checkpoint_options(self, task_id, run_id, position):
        task, run = self.store.get(task_id), self.store.run(run_id)
        if not task or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡历史轮次")
        if position not in {"before", "after"}:
            raise ValueError("分支位置无效")
        if (task["disposition"] != "active" or any(item["status"] in ACTIVE_RUNS | {"unconfirmed"} for item in self.store.runs(task_id))
                or run["status"] not in {"completed", "failed", "cancelled"}):
            raise ValueError("请等待本卡执行结束并核验投递结果，再建立历史分支")
        adapter = run["request"]["adapter"]
        if (adapter not in {"codex-native", "claude-native", "opencode-native"} or run["request"].get("operation")
                or not any(a["id"] == adapter and a.get("checkpointBranching") for a in self.adapters)):
            raise ValueError("当前 Agent 尚未启用历史轮次分支")
        if adapter == "opencode-native" and position == "after" and run["status"] != "completed":
            raise ValueError("OpenCode 此轮未正常完成，无法确定回复后的边界")
        target = self.targets.get(run["request"]["targetId"])
        if not target or not target.get("workspace") or not run.get("gatewayTaskId") or not run.get("nativeThreadId"):
            raise ValueError("来源工程或原生轮次尚未确认")
        events = await self.gateway.list_events(run["gatewayTaskId"])
        threads = {event.data.get("threadId") for event in events if event.data.get("kind") == "thread"}
        if adapter == "opencode-native" and position == "after":
            anchor = opencode_after_messages(run, events)
            turns = {anchor["turnId"] if isinstance(anchor, dict) else anchor}
        elif adapter == "claude-native":
            field = "requestMessageId" if position == "before" else "lastMessageId"
            turns = {event.data.get(field) for event in events if event.data.get("kind") == "checkpoint"}
        elif adapter == "opencode-native" and position == "before":
            # The first submitted message defines the start even when this run
            # later accepted supplements. Gateway events are ordered by sequence.
            first = next((event.data.get("turnId") for event in events if event.data.get("kind") == "turn"), None)
            turns = {first}
        else:
            turns = {event.data.get("turnId") for event in events if event.data.get("kind") == "turn"}
        if threads != {run["nativeThreadId"]} or len(turns) != 1 or not next(iter(turns)):
            raise ValueError("无法从原执行记录确定唯一历史位置；不会改用最新会话")
        existing = self.store.get(self.store.checkpoint_branch_id(task_id, run_id, position))
        return {"supported": True, "revision": task["revision"], "position": position, "targetLabel": target["label"],
                **({"existingTaskId": existing["id"]} if existing else {})}, anchor if adapter == "opencode-native" and position == "after" else next(iter(turns))

    async def branch_checkpoint(self, task_id, run_id, position, revision):
        async with self.lock:
            _, turn_id = await self.checkpoint_options(task_id, run_id, position)
            return self.store.branch_checkpoint(task_id, run_id, position, turn_id, revision)

    def _file_checkpoint_context(self, task_id, run_id):
        task, run = self.store.get(task_id), self.store.run(run_id)
        if not task or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        target = self.targets.get(run["request"]["targetId"])
        if (task["disposition"] != "active" or run["status"] not in {"completed", "failed", "cancelled"} or run["request"].get("mode") != "edit"
                or run["request"]["adapter"] != "claude-native" or run["request"].get("operation")
                or not target or not target.get("editable") or not run.get("gatewayTaskId")
                or not any(a["id"] == "claude-native" and a.get("fileCheckpointPreview") for a in self.adapters)
                or not hasattr(self.gateway, "preview_file_checkpoint")):
            raise ValueError("当前轮次不支持原生文件检查点预览")
        if any(item["id"] != run_id for item in self.store.runs(task_id)[:1]):
            raise ValueError("请先核对本卡最新轮次；旧轮次暂不开放文件回退预览")
        if any(item["status"] in ACTIVE_RUNS | {"unconfirmed"} for item in self.store.runs(task_id)):
            raise ValueError("请先等待执行结束并核验投递结果")
        if file_restore_blocked(run):
            raise ValueError("文件回退正在执行或结果待核验，请回读回执；不会重新恢复")
        return task, run, target

    async def preview_file_checkpoint(self, task_id, run_id):
        _, run, target = self._file_checkpoint_context(task_id, run_id)
        result = await self.gateway.preview_file_checkpoint(run["gatewayTaskId"], task_id, target["moduleId"])
        current = self.store.run(run_id)
        if (not current or current.get("gatewayTaskId") != run["gatewayTaskId"] or current["status"] != run["status"]
                or self.store.runs(task_id)[0]["id"] != run_id or self.store.get(task_id)["disposition"] != "active"):
            raise ValueError("任务状态已变化，请重新读取检查点")
        return {**result, "targetLabel": target["label"]}

    def _same_project(self, first, second):
        left, right = self.targets.get(first, {}), self.targets.get(second, {})
        return first == second or bool(left.get("workspace") and left.get("workspace") == right.get("workspace"))

    async def restore_file_checkpoint(self, task_id, run_id, request):
        async with self.lock:
            old = self.store.run(run_id)
            receipt = (old or {}).get("fileRestore")
            if old and old["taskId"] == task_id and receipt and receipt["requestId"] == request["requestId"]:
                if receipt["previewToken"] != request["previewToken"]:
                    raise ValueError("此确认请求已使用，请回读原回执")
                return receipt
            _, run, target = self._file_checkpoint_context(task_id, run_id)
            if (not any(a["id"] == "claude-native" and a.get("fileCheckpointRestore") for a in self.adapters)
                    or not hasattr(self.gateway, "restore_file_checkpoint")):
                raise ValueError("当前连接尚未开放文件检查点恢复")
            if any(self._same_project(item["request"]["targetId"], run["request"]["targetId"])
                   and (item["status"] in ACTIVE_RUNS | {"unconfirmed"} or file_restore_blocked(item)) for item in self.store.runs()):
                raise ValueError("同工程还有执行或待核验操作，请先结束并核验")
            receipt, created = self.store.reserve_file_restore(task_id, run_id, request)
            if created:
                self._watch("file-restore:" + request["requestId"], self._restore_file_checkpoint(run, target, receipt))
            return receipt

    async def _restore_file_checkpoint(self, run, target, receipt):
        result = {**receipt}
        try:
            value = await self.gateway.restore_file_checkpoint(run["gatewayTaskId"], run["taskId"],
                target["moduleId"], receipt["previewToken"])
            result.update(status="restored", files=value["files"])
        except ValueError as error:
            result.update(status="rejected", error=str(error))
        except BaseException as error:
            result.update(status="unconfirmed", error="文件回退结果待核验；请在原 CLI 核验，不要重复提交")
            if isinstance(error, asyncio.CancelledError):
                raise
        finally:
            self.store.update_run(run["id"], fileRestore={**result, "completedAt": now()})
            if self.on_change:
                self.on_change()

    async def skill_options(self, target_id, adapter_id):
        if target_id not in self.targets or adapter_id not in {a["id"] for a in self.adapters}:
            raise ValueError("请选择服务端已配置的工程与 Agent")
        if not self.targets[target_id].get("workspace"):
            raise ValueError("所选工程尚未配置原生工作目录")
        if not hasattr(self.gateway, "skill_options"):
            return {"supported": False, "skills": [], "unavailable": 0, "note": "当前服务尚未接入原生技能"}
        return await self.gateway.skill_options(self.targets[target_id].get("workspace"), adapter_id)

    async def prewarm(self, target_id, adapter_id):
        adapter = next((item for item in self.adapters if item['id'] == adapter_id), None)
        target = self.targets.get(target_id)
        if (adapter_id != 'codex-native' or not adapter or not target or not target.get('workspace')
                or adapter.get('targetIds') is not None and target_id not in adapter['targetIds']):
            raise ValueError('请选择已接入 Codex 的执行目录')
        if not hasattr(self.gateway, 'prewarm'):
            return False
        return await self.gateway.prewarm(target['workspace'], adapter_id)

    async def command_options(self, target_id, adapter_id):
        if target_id not in self.targets or adapter_id not in {a["id"] for a in self.adapters}:
            raise ValueError("请选择服务端已配置的工程与 Agent")
        if not self.targets[target_id].get("workspace"):
            raise ValueError("所选工程尚未配置原生工作目录")
        if not hasattr(self.gateway, "command_options"):
            return {"supported": False, "commands": [], "note": "当前服务尚未接入原生命令"}
        return await self.gateway.command_options(self.targets[target_id]["workspace"], adapter_id)

    async def agent_options(self, target_id, adapter_id):
        adapter = next((item for item in self.adapters if item["id"] == adapter_id), None)
        target = self.targets.get(target_id)
        if (not adapter or not target or not target.get("workspace")
                or adapter.get("targetIds") is not None and target_id not in adapter["targetIds"]):
            raise ValueError("请选择当前Agent已接入的工程")
        if not adapter.get("nativeAgents") or not hasattr(self.gateway, "agent_options"):
            return {"supported": False, "agents": [], "note": "当前服务尚未接入原生角色"}
        return await self.gateway.agent_options(target["workspace"], adapter_id)

    async def start(self, task_id, request):
        async with self.lock:
            if any(file_restore_blocked(item) and self._same_project(item["request"]["targetId"], request["targetId"])
                   for item in self.store.runs()):
                raise ValueError("此工程有文件回退或原生撤销正在执行或结果待核验，请先回读回执")
            if request["targetId"] not in self.targets or request["adapter"] not in {a["id"] for a in self.adapters}:
                raise ValueError("请选择服务端已配置的执行目录和 Agent")
            adapter = next(a for a in self.adapters if a["id"] == request["adapter"])
            if request.get("webSearch") is not None and (adapter["id"] != "codex-native" or not adapter.get("webSearch")
                    or request.get("operation") or not isinstance(request["webSearch"], str) or request["webSearch"] not in {"disabled", "cached", "live"}):
                raise ValueError("网页检索配置仅支持已接入 Codex 的普通轮次")
            if request.get("requestPermissions") and (adapter["id"] != "codex-native" or not adapter.get("permissionRequests") or request.get("mode") != "edit" or request.get("operation")):
                raise ValueError("额外权限申请仅支持 Codex 工程编辑轮次")
            if request.get("webTools") and (adapter["id"] != "claude-native" or not adapter.get("webTools") or request.get("mode") == "plan" or request.get("operation")):
                raise ValueError("网页工具仅支持已接入 Claude 的普通轮次；规划和上下文整理不开放")
            if adapter.get("targetIds") is not None and request["targetId"] not in adapter["targetIds"]:
                raise ValueError("当前 Agent 不支持所选工程，尚未启动")
            reviewing = request.get("operation") == "review"
            if request.get("nativeAgentId") and (adapter["id"] not in {"opencode-native", "claude-native"} or not adapter.get("nativeAgents")
                    or request.get("operation") or request.get("mode") == "plan"):
                raise ValueError("原生角色仅支持已接入Claude或OpenCode的普通问答或工程编辑轮次")
            if reviewing:
                if adapter["id"] != "codex-native" or not adapter.get("review") or not request.get("reviewTarget"):
                    raise ValueError("当前 Agent 尚未开放原生代码审查，或未选择审查范围")
                if request.get("mode", "read") != "read" or any(request.get(k) for k in ("text", "attachmentIds", "mcpServers", "skillIds", "commandId", "variant")):
                    raise ValueError("代码审查只读，不能同时发送草稿、附件、命令、MCP或编辑请求")
            elif request.get("reviewTarget"):
                raise ValueError("审查范围只能用于代码审查")
            if request.get("commandId") and (not adapter.get("commands") or request.get("operation") == "compact" or request.get("skillIds")):
                raise ValueError("当前 Agent 或操作不支持该原生命令；命令与多选技能不能同时发送")
            skills = request.get("skillIds", [])
            if skills and (not adapter.get("skills") or request.get("operation") == "compact" or
                           len(skills) > 8 or len(set(skills)) != len(skills)):
                raise ValueError("当前 Agent 或操作不支持所选技能；每轮最多8个不同技能")
            model = next((m for m in adapter.get("models", []) if request.get("model") and request["model"] in {m["id"], m.get("resolvedModel")}), {})
            for field, capability, allowed in (("effort", "reasoningEfforts", {"codex-native", "claude-native", "qoder-native"}),
                                                ("variant", "variants", {"opencode-native"})):
                if field in request and (request.get("operation") == "compact" or adapter["id"] not in allowed
                        or request[field] not in {item["id"] for item in model.get(capability, [])}):
                    raise ValueError("所选模型运行参数不可用，请重新选择；整理上下文不接受推理强度或变体")
            if request.get("mode") == "edit" and (not self.targets[request["targetId"]].get("editable") or
                    not next(a for a in self.adapters if a["id"] == request["adapter"]).get("editing")):
                raise ValueError("此目录或 Agent 尚未开放工程编辑，请选择只读模式")
            if request.get("mode") == "plan" and not next(a for a in self.adapters if a["id"] == request["adapter"]).get("planning"):
                raise ValueError("此 Agent 尚未开放原生规划模式")
            task = self.store.get(task_id)
            if task and request["adapter"] == "codex-native" and not self.store.run(request["requestId"]):
                if self.store.codex_profile_mismatch(task_id, request["targetId"], self.codex_profile):
                    raise ValueError("本卡 Codex 上下文属于其他配置；请切回原配置或新建任务")
                source = task.get("nativeSource") or task.get("branchSource")
                if source and source.get("tool") == "codex":
                    session_id, thread = source.get("sessionId"), source.get("threadId")
                    expected = f"codex:{thread}" if self.codex_profile == "default" else f"codex:{self.codex_profile}:{thread}"
                    if session_id and session_id != expected:
                        raise ValueError("原会话属于其他 Codex 配置；请切回原配置")
                    checkpoint = source.get("checkpoint") or {}
                    origin = self.store.run(checkpoint.get("runId")) if checkpoint.get("runId") else None
                    if checkpoint and (not origin or (origin.get("codexProfile") or "default") != self.codex_profile):
                        raise ValueError("历史分支属于其他 Codex 配置；请切回原配置")
            if task and task.get("nativeSource") and not self.store.run(request["requestId"]):
                if not self.source_validator:
                    raise ValueError("当前服务未启用原会话接入，请恢复原接入配置后再发送")
                # Recheck before reservation, then the native Adapter checks again
                # immediately before opening its execution connection.
                await asyncio.to_thread(self.source_validator, task_id, request)
            selected = request.get("mcpServers", [])
            if selected:
                available = await self.mcp_options(request["targetId"], request["adapter"])
                if (request.get("operation") == "compact" or not available["supported"] or len(set(selected)) != len(selected)
                        or any(name not in {s["id"] for s in available["servers"]} for name in selected)):
                    raise ValueError("所选 MCP 当前不可用，请刷新选择；整理上下文不能启动 MCP")
            if request.get("operation") == "compact":
                if not next(a for a in self.adapters if a["id"] == request["adapter"]).get("compaction"):
                    raise ValueError("此 Agent 尚未开放原生上下文整理")
                if request.get("text") or request.get("attachmentIds") or request.get("mode", "read") != "read":
                    raise ValueError("上下文整理不能同时发送需求、附件或编辑请求")
                if not any(run.get("nativeThreadId") and run["request"]["targetId"] == request["targetId"]
                           and run["request"]["adapter"] == request["adapter"] for run in self.store.runs(task_id)):
                    raise ValueError("本卡在所选工程和 Agent 中尚无原生上下文")
            if request.get("operation") not in {"compact", "review"} and task and (task.get("branchSource") or task.get("nativeSource")) and not request.get("text", "").strip() and not request.get("attachmentIds") and not request.get("commandId"):
                raise ValueError("请输入要接续的需求")
            self._attachments(task_id, request)
            run, created = self.store.reserve_run(task_id, request, codex_profile=self.codex_profile if request["adapter"] == "codex-native" else None)
            if created:
                # Detached from the HTTP/page lifetime; reservation is already durable.
                self._watch(run["id"], self._submit(run))
            return run

    def _attachments(self, task_id, request):
        ids = request.get("attachmentIds", [])
        if not ids:
            return []
        adapter = request.get("adapter", "codex-native")
        if (not self.attachments or adapter not in {"codex-native", "claude-native", "opencode-native", "openclaw-native", "hermes-native", "qoder-native"}
                or (adapter in {"openclaw-native", "hermes-native", "qoder-native"} and not any(a["id"] == adapter and a.get("attachments") for a in self.adapters))):
            raise ValueError("当前接入仅支持给看板原生任务添加附件")
        if adapter in {"openclaw-native", "hermes-native", "qoder-native"}:
            return self.attachments.resolve(task_id, ids, image_max_bytes=6 * 1024 * 1024, images_max_bytes=16 * 1024 * 1024,
                                            image_limit_label={"hermes-native": "Hermes", "openclaw-native": "OpenClaw", "qoder-native": "Qoder"}[adapter])
        return self.attachments.resolve(task_id, ids)

    def _watch(self, run_id, work):
        job = asyncio.create_task(work, name="board-run:" + run_id)
        self.jobs[run_id] = job
        job.add_done_callback(lambda _: self.jobs.pop(run_id, None))

    async def _submit(self, run):
        request = run["request"]
        target = self.targets[request["targetId"]]
        native = next(a for a in self.adapters if a["id"] == request["adapter"]).get("conversation", False)
        editing = request.get("mode") == "edit"
        card = self.store.get(run["taskId"])
        branch = (card.get("branchSource") or {}) if card else {}
        checkpoint = branch.get("checkpoint") or branch.get("historyCheckpoint")
        # The copied source prompt is an editable draft, not extra instructions for the new branch.
        board_context = {"taskId": run["taskId"], "runId": run["id"], "title": run["title"]}
        if not checkpoint:
            board_context["description"] = run["description"]
        try:
            attachments = self._attachments(run["taskId"], request)
        except ValueError as error:
            self.store.update_run(run["id"], status="failed", error=str(error), completedAt=now())
            return
        payload = AgentTaskCreate(user_id="kanban-local", module_id=target["moduleId"],
            capability="module.edit" if editing else "module.analyze", profile="edit" if editing else "batch", command_profile="batch",
            memory_scope="task", research_scope=None if native else "page-only", adapter=request["adapter"],
            model=request.get("model") or None,
            prompt="只读审查所选代码范围，不执行原任务需求" if request.get("operation") == "review" else "整理当前会话上下文，不执行任务" if request.get("operation") == "compact" else request.get("text", "") if request.get("commandId") else request.get("text") or run["title"] + "\n\n" + run["description"],
            input={"conversationId": run["taskId"], **({"attachments": attachments} if attachments else {}),
                   **({"interactionMode": "plan"} if request.get("mode") == "plan" else {}),
                   **({"mcpServers": request["mcpServers"]} if request.get("mcpServers") else {}),
                   **({"skillIds": request["skillIds"]} if request.get("skillIds") else {}),
                   **({"commandId": request["commandId"]} if request.get("commandId") else {}),
                   **({"nativeAgentId": request["nativeAgentId"]} if request.get("nativeAgentId") else {}),
                   **({"requestPermissions": True} if request.get("requestPermissions") else {}),
                   **({"webTools": True} if request.get("webTools") else {}),
                   **{k: request[k] for k in ("effort", "variant", "webSearch") if k in request},
                   **({"operation": request["operation"]} if request.get("operation") in {"compact", "review"} else {}),
                   **({"reviewTarget": request["reviewTarget"]} if request.get("operation") == "review" else {})} if native else {},
            context={"vibedesk": {"mode": "edit" if editing else "ask"}, "board": board_context})
        try:
            task = await self.gateway.create(payload, workspace_id="kanban-local")
            self.store.update_run(run["id"], gatewayTaskId=task.id)
            await self._observe(run["id"])
        except asyncio.CancelledError:
            raise
        except Exception:
            # create may have reached the Gateway. Do not issue it a second time.
            self.store.update_run(run["id"], status="unconfirmed", error="执行结果待核验；不会自动重新启动")

    async def _observe(self, run_id):
        run = self.store.run(run_id)
        task_id = run.get("gatewayTaskId") if run else None
        queue = None
        if task_id and hasattr(self.gateway, "subscribe_status") and hasattr(self.gateway, "unsubscribe_status"):
            try:
                queue = await asyncio.wait_for(self.gateway.subscribe_status(task_id), timeout=1)
            except Exception:
                pass  # Periodic authoritative reads remain available.
        try:
            await self._observe_loop(run_id, queue)
        finally:
            if queue is not None:
                try:
                    await self.gateway.unsubscribe_status(task_id, queue)
                except Exception:
                    pass

    async def _observe_loop(self, run_id, queue):
        cursor = required_through = 0
        thread_event = failed_event = uncertain_event = None
        input_events = {}
        while True:
            run = self.store.run(run_id)
            if not run or run["status"] not in ACTIVE_RUNS | {"unconfirmed"}:
                return
            previous_run = run
            status = run["status"]
            terminal = False
            try:
                task = await self.gateway.get(run["gatewayTaskId"])
                run = self.store.run(run_id)  # Inputs may arrive while the Gateway read is pending.
                events = []
                queued_inputs = run["request"]["adapter"] in {"claude-native", "opencode-native"} and any(
                    item["status"] in {"queued", "unconfirmed"} for item in run.get("inputs", {}).values())
                if hasattr(self.gateway, "list_events") and (not run.get("nativeThreadId") or task.status == "failed" or queued_inputs):
                    if hasattr(self.gateway, "list_events_page"):
                        while True:
                            page = await self.gateway.list_events_page(task.id, cursor, 64)
                            for event in page:
                                if event.task_id != task.id:
                                    raise ValueError("执行记录不连续")
                                if event.sequence != cursor + 1:
                                    required_through = max(required_through, event.sequence)
                                    raise ValueError("执行记录不连续")
                                cursor = event.sequence
                                data = event.data
                                if data.get("kind") == "thread" and thread_event is None:
                                    thread_event = event
                                if event.type == "failed":
                                    failed_event = event
                                if data.get("code") == "native_unconfirmed":
                                    uncertain_event = event
                                if data.get("kind") == "input-state" and isinstance(data.get("requestId"), str):
                                    input_events[data["requestId"]] = event
                            if len(page) < 64:
                                break
                        if cursor < required_through:
                            raise ValueError("执行记录缺口尚未补齐")
                        events = [e for e in (thread_event, failed_event, uncertain_event) if e is not None] + list(input_events.values())
                    else:
                        events = await self.gateway.list_events(task.id)
                    thread = next((e.data.get("threadId") for e in events if e.data.get("kind") == "thread"), None)
                    if thread:
                        self.store.update_run(run_id, nativeThreadId=thread)
                terminal = task.status in {"completed", "failed", "cancelled"}
                if queued_inputs:
                    self._settle_queued_inputs(run, events, terminal=terminal)
                answer = (task.result or {}).get("answer", "") if terminal else ""
                recovery = (task.result or {}).get("nativeRecovery")
                uncertain = not recovery and (any(e.data.get("code") == "native_unconfirmed" for e in events)
                    or task.status == "failed" and run["request"]["adapter"].endswith("-native") and not any(e.type == "failed" for e in events))
                status = "unconfirmed" if uncertain else task.status
                error = task.error or ""
                if uncertain and "待核验" not in error:
                    error = (error + "；" if error else "") + "原生执行结果待核验，不会自动重发"
                attention = await self._decision_attention(task.id) if not terminal else {"pendingApprovals": 0, "unconfirmedDecisions": 0}
                self.store.update_run(run_id, status=status, answer=answer if isinstance(answer, str) else "",
                    error=error, **attention, **({"nativeRecovery": recovery} if recovery else {}),
                    completedAt=(run["completedAt"] or now()) if terminal else None)
            except asyncio.CancelledError:
                raise
            except Exception:
                if run["request"]["adapter"] in {"claude-native", "opencode-native"}:
                    self._settle_queued_inputs(run, [], terminal=True)
                self.store.update_run(run_id, status="unconfirmed", pendingApprovals=0, error="网关暂不可读；仅核验已有执行，不重新启动")
                status = "unconfirmed"
                terminal = False
            if self.on_change and self.store.run(run_id) != previous_run:
                self.on_change()
            if terminal:
                return
            if queue is None:
                await asyncio.sleep(self.poll_seconds)
                continue
            deadline = asyncio.get_running_loop().time() + self.poll_seconds
            while True:
                remaining = deadline - asyncio.get_running_loop().time()
                if remaining <= 0:
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), remaining)
                except TimeoutError:
                    break
                queue.task_done()
                if event.task_id != run["gatewayTaskId"]:
                    continue
                data = event.data
                if (status in {"queued", "submitting"} or event.type in {"completed", "failed", "cancelled"}
                    or data.get("kind") in {"thread", "turn", "input-state", "approval", "approval-resolved", "question", "question-resolved"}
                    or data.get("code") == "native_unconfirmed"):
                    break

    def _settle_queued_inputs(self, run, events, *, terminal=False):
        states = {event.data.get("requestId"): event.data for event in events if event.data.get("kind") == "input-state"}
        for identifier, receipt in run.get("inputs", {}).items():
            if receipt["status"] not in {"queued", "unconfirmed"}:
                continue
            state = states.get(identifier, {})
            status = state.get("status", receipt["status"])
            if status not in {"queued", "unconfirmed", "delivered", "rejected", "cancelled"}:
                continue
            error = state.get("error", receipt.get("error", ""))
            if terminal and status in {"queued", "unconfirmed"}:
                status, error = "unconfirmed", "执行连接已结束，补充结果待核验；不会自动重发"
            updated = {**receipt, "status": status, "error": error}
            if updated != receipt:
                self.store.save_run_input(run["id"], updated)

    async def events(self, task_id, run_id, after=0, tool_output_id=None, compact=True):
        # Replay durable Gateway events, not CLI logs; closing a view never cancels work.
        synced = False
        while True:
            run = self.store.run(run_id)
            if not run or run["taskId"] != task_id:
                return
            if run["gatewayTaskId"] and hasattr(self.gateway, "list_events"):
                paged = hasattr(self.gateway, "list_events_page")
                previous_after = after
                try:
                    events = await self.gateway.list_events_page(run["gatewayTaskId"], after, 64) if paged else await self.gateway.list_events(run["gatewayTaskId"], after)
                except Exception:
                    yield 'event: unavailable\ndata: {}\n\n'
                    return
                for event in events:
                    if event.task_id != run["gatewayTaskId"] or event.sequence > after + 1:
                        yield 'event: unavailable\ndata: {}\n\n'
                        return
                    if event.sequence <= after:
                        continue
                    after = event.sequence
                    yield "event: run\ndata: " + json.dumps(project_run_event(event, tool_output_id, compact=compact), ensure_ascii=False) + "\n\n"
                    if event.type in {"completed", "failed", "cancelled"} and not (
                            run.get("nativeRecovery") and event.sequence < run["nativeRecovery"]["sequence"]):
                        yield 'event: end\ndata: {}\n\n'
                        return
                if paged and len(events) >= 64:
                    if after == previous_after:
                        yield 'event: unavailable\ndata: {}\n\n'
                        return
                    continue
                # This boundary confirms the durable replay, not just an HTTP
                # connection. Clients must not act on cached pending requests before it.
                if not synced:
                    yield 'event: synced\ndata: {}\n\n'
                    synced = True
            if run["status"] in {"completed", "failed", "cancelled"}:
                yield 'event: end\ndata: {}\n\n'
                return
            if run["gatewayTaskId"] and hasattr(self.gateway, "watch_events"):
                try:
                    # watch_events replays from this cursor before subscribing live;
                    # events arriving between the two reads are not skipped.
                    async for event in self.gateway.watch_events(run["gatewayTaskId"], after):
                        if event is None:
                            yield ': keepalive\n\n'
                        else:
                            if event.task_id != run["gatewayTaskId"] or event.sequence > after + 1:
                                yield 'event: unavailable\ndata: {}\n\n'
                                return
                            if event.sequence <= after:
                                continue
                            after = event.sequence
                            yield "event: run\ndata: " + json.dumps(project_run_event(event, tool_output_id, compact=compact), ensure_ascii=False) + "\n\n"
                    yield 'event: end\ndata: {}\n\n'
                except Exception:
                    yield 'event: unavailable\ndata: {}\n\n'
                return
            if run["status"] not in ACTIVE_RUNS:
                yield 'event: end\ndata: {}\n\n'
                return
            yield ': keepalive\n\n'
            await asyncio.sleep(0.1)

    async def recover(self):
        for run in self.store.runs():
            if run["status"] not in ACTIVE_RUNS | {"unconfirmed"}:
                continue
            if run["gatewayTaskId"]:
                self._watch(run["id"], self._observe(run["id"]))
            else:
                self.store.update_run(run["id"], status="unconfirmed", error="上次提交中断；请核验网关记录，不能自动重发")

    async def cancel(self, task_id, run_id):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        if not run["gatewayTaskId"]:
            raise ValueError("尚无可确认的网关任务，不能冒充已停止")
        if run["status"] not in ACTIVE_RUNS | {"unconfirmed"}:
            return run
        try:
            task = await self.gateway.cancel(run["gatewayTaskId"])
        except Exception:
            raise ValueError("停止结果未确认，请等待状态回读；不会再次启动") from None
        if task.status not in {"completed", "failed", "cancelled"}:
            raise ValueError("停止结果待核验，请等待状态回读；不会再次启动")
        # A quick stop can beat the observer. Settle identity and queued input
        # receipts before marking the run terminal (which ends polling).
        run = self.store.run(run_id)
        identity, note, events = {}, "", []
        native = run["request"]["adapter"].endswith("-native")
        needs_identity = native and not run.get("nativeThreadId")
        needs_outcome = native and task.status == "failed"
        needs_inputs = run["request"]["adapter"] in {"claude-native", "opencode-native"} and any(
            item["status"] in {"queued", "unconfirmed"} for item in run.get("inputs", {}).values())
        if (needs_identity or needs_outcome or needs_inputs) and hasattr(self.gateway, "list_events"):
            try:
                events = await self.gateway.list_events(task.id)
                thread = next((e.data.get("threadId") for e in events if e.data.get("kind") == "thread"), None)
                if thread and needs_identity:
                    identity["nativeThreadId"] = thread
            except Exception:
                if needs_outcome:
                    note = "停止结果待核验；原生事件暂不可读"
                elif needs_identity:
                    note = "停止已确认；原生会话标识暂未读回，原历史事件仍保留"
        if needs_inputs:
            self._settle_queued_inputs(self.store.run(run_id), events, terminal=True)
        status = task.status
        if needs_outcome and (not any(e.type == "failed" for e in events) or any(e.data.get("code") == "native_unconfirmed" for e in events)):
            status = "unconfirmed"
            note = note or "原生执行结果待核验，不会自动重发"
        error = task.error or note
        if status == "unconfirmed" and note and "待核验" not in error:
            error = f"{error}；{note}" if error else note
        return self.store.update_run(run_id, status=status, error=error,
                                     answer=(task.result or {}).get("answer", ""), pendingApprovals=0, completedAt=now(), **identity)

    async def read_codex_child(self, task_id, run_id, item_id, child_id, cursor=None, *, message_id=None, text_cursor=None):
        run = self.store.run(run_id)
        if not self.store.get(task_id) or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        target = self.targets.get(run["request"]["targetId"])
        if (run["request"]["adapter"] != "codex-native" or not target or not run.get("gatewayTaskId")
                or not run.get("nativeThreadId") or not hasattr(self.gateway, "read_codex_child")):
            raise ValueError("当前执行没有可读取的子会话")
        result = await self.gateway.read_codex_child(run["gatewayTaskId"], task_id, target["moduleId"],
                                                     run["nativeThreadId"], item_id, child_id, **({"cursor": cursor} if cursor is not None else {}),
                                                     **({"message_id": message_id, "text_cursor": text_cursor} if message_id is not None else {}))
        current = self.store.run(run_id)
        if (not self.store.get(task_id) or not current or current["taskId"] != task_id
                or current.get("gatewayTaskId") != run["gatewayTaskId"] or current.get("nativeThreadId") != run["nativeThreadId"]):
            raise ValueError("执行身份已变化，请重新读取")
        return result

    async def _verify_completed_codex_child(self, task_id, run_id, item_id, child_id):
        run = self.store.run(run_id)
        if not self.store.get(task_id) or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        target = self.targets.get(run["request"]["targetId"])
        if (run["status"] not in {"completed", "failed", "cancelled"} or run["request"]["adapter"] != "codex-native"
                or not target or not run.get("gatewayTaskId") or not run.get("nativeThreadId")
                or not hasattr(self.gateway, "verify_codex_child")):
            raise ValueError("父任务尚未结束或子会话暂不可核验")
        await self.gateway.verify_codex_child(run["gatewayTaskId"], task_id, target["moduleId"], run["nativeThreadId"], item_id, child_id)
        return run

    async def review_codex_child_input(self, task_id, run_id, item_id, child_id, request_id, note):
        run = await self._verify_completed_codex_child(task_id, run_id, item_id, child_id)
        return self.store.review_child_input(task_id, run_id, item_id, child_id, request_id, note, run["gatewayTaskId"], run["nativeThreadId"])

    async def review_missing_codex_child_input(self, task_id, run_id, item_id, child_id, request, note):
        run = await self._verify_completed_codex_child(task_id, run_id, item_id, child_id)
        stamp = now()
        receipt = {**request, "itemId": item_id, "childId": child_id, "source": "local-unreserved",
                   "status": "reviewed", "createdAt": stamp, "reviewedAt": stamp, "reviewNote": note,
                   "error": "客户端报告请求，服务端无预留；用户已核验，系统未确认投递结果"}
        return self.store.review_missing_child_input(task_id, run_id, run["gatewayTaskId"], run["nativeThreadId"], receipt)

    async def append_codex_child_input(self, task_id, run_id, item_id, child_id, request):
        async with self.lock:
            run = self.store.run(run_id)
            if not self.store.get(task_id) or not run or run["taskId"] != task_id:
                raise ValueError("未找到本卡执行记录")
            identity = {**request, "itemId": item_id, "childId": child_id}
            previous = run.get("childInputs", {}).get(request["requestId"])
            if previous:
                if any(previous.get(key) != value for key, value in identity.items()):
                    raise ValueError("此补充请求已使用，请核验原回执")
                return previous
            target = self.targets.get(run["request"]["targetId"])
            if (run["status"] != "running" or run["request"]["adapter"] != "codex-native" or not target
                    or not run.get("gatewayTaskId") or not run.get("nativeThreadId")
                    or not hasattr(self.gateway, "steer_codex_child")):
                raise ValueError("当前执行不能向子会话追加需求")
            if any(r["status"] == "unconfirmed" for r in run.get("childInputs", {}).values()):
                raise ValueError("上一条子会话补充仍待核验，不能重复投递")
            receipt = {**identity, "status": "unconfirmed", "error": "投递结果待核验，不会自动重发", "createdAt": now()}
            receipt, created = self.store.reserve_child_input(run_id, task_id, run["gatewayTaskId"], run["nativeThreadId"], receipt)
            if not created:
                return receipt
        try:
            result = await self.gateway.steer_codex_child(run["gatewayTaskId"], task_id, target["moduleId"],
                run["nativeThreadId"], item_id, child_id, request["expectedTurnId"], request["requestId"], request["text"])
            if result.get("status") != "delivered" or result.get("turnId") != request["expectedTurnId"]:
                raise RuntimeError("Unexpected child turn receipt")
            receipt = {**receipt, "status": "delivered", "error": ""}
        except ValueError as error:
            receipt = {**receipt, "status": "rejected", "error": str(error)}
        except asyncio.CancelledError:
            raise
        except Exception:
            pass
        return self.store.save_child_input(run_id, receipt)

    async def approval_diff(self, task_id, run_id, approval_id, offset):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        if run["status"] not in ACTIVE_RUNS or not run["gatewayTaskId"] or run["request"]["adapter"] != "opencode-native" or not hasattr(self.gateway, "approval_diff"):
            raise ValueError("当前执行没有可读取的拟修改差异")
        result = await self.gateway.approval_diff(run["gatewayTaskId"], approval_id, offset)
        current = self.store.run(run_id)
        if not current or current["taskId"] != task_id or current["status"] not in ACTIVE_RUNS or current["gatewayTaskId"] != run["gatewayTaskId"]:
            raise ValueError("此轮状态已变化，请重新核验")
        return result

    async def search_approval_diff(self, task_id, run_id, approval_id, query, start):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        if run["status"] not in ACTIVE_RUNS or not run["gatewayTaskId"] or run["request"]["adapter"] != "opencode-native" or not hasattr(self.gateway, "search_approval_diff"):
            raise ValueError("当前执行没有可搜索的拟修改差异")
        result = await self.gateway.search_approval_diff(run["gatewayTaskId"], approval_id, query, start)
        current = self.store.run(run_id)
        if not current or current["taskId"] != task_id or current["status"] not in ACTIVE_RUNS or current["gatewayTaskId"] != run["gatewayTaskId"]:
            raise ValueError("此轮状态已变化，请重新核验")
        return result

    async def _decision_attention(self, gateway_id):
        if hasattr(self.gateway, "decision_attention"):
            return await self.gateway.decision_attention(gateway_id)
        return {"pendingApprovals": await self.gateway.pending_approvals(gateway_id)
                if hasattr(self.gateway, "pending_approvals") else 0, "unconfirmedDecisions": 0}

    async def respond_approval(self, task_id, run_id, approval_id, decision, *, retry=False):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        if run["status"] not in ACTIVE_RUNS or not run["gatewayTaskId"] or not hasattr(self.gateway, "respond_approval"):
            raise ValueError("当前执行没有可回答的确认请求")
        if retry and run["request"]["adapter"] != "opencode-native":
            raise ValueError("此 Agent 尚不支持原端确认核对重试")
        result = await self.gateway.respond_approval(run["gatewayTaskId"], approval_id, decision, **({"retry": True} if retry else {}))
        self.store.update_run(run_id, **await self._decision_attention(run["gatewayTaskId"]))
        return result

    def background_tasks(self):
        return self.gateway.background_tasks() if hasattr(self.gateway, "background_tasks") else set()

    def _background_run(self, task_id, run_id):
        run = self.store.run(run_id)
        if not self.store.get(task_id) or not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        target = self.targets.get(run["request"]["targetId"])
        adapter = next((a for a in self.adapters if a["id"] == "codex-native"), {})
        allowed = run["status"] == "running" or run["status"] == "completed" and adapter.get("backgroundTerminalsAfterTurn")
        if (not target or not adapter.get("backgroundTerminals") or not allowed or not run.get("gatewayTaskId")
                or run["request"]["adapter"] != "codex-native"):
            raise ValueError("此轮已结束或当前连接不支持后台命令管理")
        return run, target

    async def background_terminals(self, task_id, run_id, cursor=None):
        run, target = self._background_run(task_id, run_id)
        if not hasattr(self.gateway, "background_terminals"):
            raise ValueError("当前连接不支持后台命令管理")
        try:
            page = await self.gateway.background_terminals(run["gatewayTaskId"], task_id, target["moduleId"], cursor)
        except ValueError:
            raise
        except Exception:
            raise ValueError("后台命令暂不可读，请稍后手动重试") from None
        current, _ = self._background_run(task_id, run_id)
        if current["gatewayTaskId"] != run["gatewayTaskId"]:
            raise ValueError("执行身份已变化，请重新读取")
        return page

    async def background_terminal_output(self, task_id, run_id, item_id, process_id, cursor=None):
        run, target = self._background_run(task_id, run_id)
        if (not any(a["id"] == "codex-native" and a.get("backgroundTerminalOutput") for a in self.adapters)
                or not hasattr(self.gateway, "background_terminal_output")):
            raise ValueError("当前连接不支持读取后台命令输出")
        try:
            result = await self.gateway.background_terminal_output(run["gatewayTaskId"], task_id, target["moduleId"], item_id, process_id, cursor)
        except ValueError:
            raise
        except Exception:
            raise ValueError("后台命令输出暂不可读，请手动重试") from None
        current, _ = self._background_run(task_id, run_id)
        if current["gatewayTaskId"] != run["gatewayTaskId"]:
            raise ValueError("执行身份已变化，请重新读取")
        return result

    async def stop_background_terminal(self, task_id, run_id, item_id, process_id, cursor=None):
        run, target = self._background_run(task_id, run_id)
        if not hasattr(self.gateway, "stop_background_terminal"):
            raise ValueError("当前连接不支持停止后台命令")
        try:
            return await self.gateway.stop_background_terminal(run["gatewayTaskId"], task_id, target["moduleId"], item_id, process_id, cursor)
        except ValueError:
            raise
        except Exception:
            raise ValueError("后台命令停止结果待核验，请重新读取；不会自动重发") from None

    async def refresh_background_tasks(self, task_id, run_id):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        supported = any(a["id"] == run["request"]["adapter"] and a.get("backgroundTaskRefresh") for a in self.adapters)
        if run["status"] != "running" or not run["gatewayTaskId"] or not supported or not hasattr(self.gateway, "refresh_background_tasks"):
            raise ValueError("当前连接不支持核对原生后台清单")
        try:
            result = await self.gateway.refresh_background_tasks(run["gatewayTaskId"])
        except ValueError:
            raise
        except Exception:
            raise ValueError("后台状态未确认，请在原端核验；不会重新执行任务") from None
        current = self.store.run(run_id)
        if not current or current["gatewayTaskId"] != run["gatewayTaskId"] or current["status"] != "running":
            raise ValueError("本轮已变化，核对结果不再代表当前状态")
        return result

    async def stop_subtask(self, task_id, run_id, subtask_id, *, item_id=None, subtask_run_id=None):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        supported = any(a["id"] == run["request"]["adapter"] and a.get("subtaskStop") for a in self.adapters)
        if run["status"] != "running" or not run["gatewayTaskId"] or not supported or not hasattr(self.gateway, "stop_subtask"):
            raise ValueError("当前执行不支持停止子任务")
        try:
            identity = {k: v for k, v in {"item_id": item_id, "subtask_run_id": subtask_run_id}.items() if v is not None}
            return await self.gateway.stop_subtask(run["gatewayTaskId"], subtask_id, **identity)
        except ValueError:
            raise
        except Exception:
            raise ValueError("子任务停止结果待核验，请等待状态回读；不会自动重发") from None

    async def append_input(self, task_id, run_id, request):
        async with self.lock:
            run = self.store.run(run_id)
            if not run or run["taskId"] != task_id:
                raise ValueError("未找到本卡执行记录")
            if run["request"].get("operation") in {"compact", "review"}:
                raise ValueError("整理上下文或代码审查期间不能追加需求，请等待结束")
            previous = run.get("inputs", {}).get(request["requestId"])
            if previous:
                if any(previous.get(k) != request.get(k) for k in ("text", "expectedTurnId", "attachmentIds")):
                    raise ValueError("此补充请求已使用，请核验原回执")
                return previous
            adapter_id = run["request"]["adapter"]
            queued = adapter_id in {"claude-native", "opencode-native"}
            supported = (any(a["id"] == adapter_id and a.get("queuedInput") for a in self.adapters)
                         and hasattr(self.gateway, "queue_input")) if queued else (
                             run["request"]["adapter"] == "codex-native" and hasattr(self.gateway, "steer"))
            if run["status"] != "running" or not supported or queued and run["request"].get("commandId"):
                raise ValueError("当前执行不支持运行中追加，请等待结果后继续对话")
            if any(r["status"] == "unconfirmed" for r in run.get("inputs", {}).values()):
                raise ValueError("上一条补充仍待核验，不能重复投递")
            if queued:
                limit = next(a for a in self.adapters if a["id"] == adapter_id).get("queuedInputLimit", 1)
                limit = limit if type(limit) is int and 1 <= limit <= 5 else 1
                if sum(r["status"] == "queued" for r in run.get("inputs", {}).values()) >= limit:
                    raise ValueError("补充队列已满，请等待 Agent 接收或撤回后再发送")
            attachments = self._attachments(task_id, request)
            receipt = {**request, "status": "unconfirmed", "error": "投递结果待核验，不会自动重发", "createdAt": now()}
            self.store.save_run_input(run_id, receipt)  # Reserve durably before any RPC.
        try:
            if queued:
                result = await self.gateway.queue_input(run["gatewayTaskId"], request["expectedTurnId"], request["requestId"], request["text"],
                                                       **({"attachments": attachments} if attachments else {}))
            else:
                result = await self.gateway.steer(run["gatewayTaskId"], request["expectedTurnId"], request["text"],
                                                 request_id=request["requestId"],
                                                 **({"attachments": attachments} if attachments else {}))
            if result.get("status") != ("queued" if queued else "delivered") or result.get("turnId") != request["expectedTurnId"]:
                raise RuntimeError("Unexpected turn receipt")
            receipt = {**receipt, "status": result["status"], "error": ""}
            if queued and self.store.run(run_id)["status"] not in ACTIVE_RUNS:
                receipt = {**receipt, "status": "unconfirmed", "error": "执行已结束，请核验补充结果；不会自动重发"}
        except ValueError as error:
            receipt = {**receipt, "status": "rejected", "error": str(error)}
        except asyncio.CancelledError:
            raise  # Durable unconfirmed reservation prevents a restart from resending.
        except Exception:
            pass
        saved = self.store.save_run_input(run_id, receipt)
        current = self.store.run(run_id)
        if queued and current["status"] not in ACTIVE_RUNS and saved["status"] in {"queued", "unconfirmed"}:
            try:
                events = await self.gateway.list_events(current["gatewayTaskId"])
                self._settle_queued_inputs(current, events, terminal=True)
            except Exception:
                pass  # Keep unknown; never retry a write to learn its outcome.
            return self.store.run(run_id)["inputs"][request["requestId"]]
        return saved

    async def cancel_input(self, task_id, run_id, request_id):
        async with self.lock:
            run = self.store.run(run_id)
            if not run or run["taskId"] != task_id:
                raise ValueError("未找到本卡执行记录")
            receipt = run.get("inputs", {}).get(request_id)
            if not receipt:
                raise ValueError("未找到该补充需求")
            if receipt["status"] == "cancelled":
                return receipt
            supported = (run["request"]["adapter"] in {"claude-native", "opencode-native"}
                and any(a["id"] == run["request"]["adapter"] and a.get("cancelQueuedInput") for a in self.adapters)
                and hasattr(self.gateway, "cancel_input"))
            if not supported or run["status"] != "running" or receipt["status"] != "queued":
                raise ValueError("这条补充当前不可撤回，请核验执行状态")
            result = await self.gateway.cancel_input(run["gatewayTaskId"], request_id)
            if result.get("status") != "cancelled" or result.get("requestId") != request_id:
                raise ValueError("撤回结果待核验，请等待状态回读")
            return self.store.save_run_input(run_id, {**receipt, "status": "cancelled", "error": ""})

    async def respond_question(self, task_id, run_id, question_id, answers, reject=False, *, retry=False):
        run = self.store.run(run_id)
        if not run or run["taskId"] != task_id:
            raise ValueError("未找到本卡执行记录")
        if run["status"] not in ACTIVE_RUNS or not run["gatewayTaskId"] or not hasattr(self.gateway, "respond_question"):
            raise ValueError("当前执行没有可回答的问题")
        if retry and run["request"]["adapter"] != "opencode-native":
            raise ValueError("此 Agent 尚不支持原端问题核对重试")
        result = await self.gateway.respond_question(run["gatewayTaskId"], question_id, answers, reject, **({"retry": True} if retry else {}))
        self.store.update_run(run_id, **await self._decision_attention(run["gatewayTaskId"]))
        return result

    async def close(self):
        # Stop observing, not the underlying Gateway task. Restart only re-reads.
        jobs = list(self.jobs.values())
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
