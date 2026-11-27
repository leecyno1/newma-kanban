import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import cast

from starlette.concurrency import run_in_threadpool

from vibe_visualization_api.agent_gateway.adapters.base import AgentAdapter
from vibe_visualization_api.agent_gateway.event_bus import TaskEventBus
from vibe_visualization_api.agent_gateway.models import (
    AdapterEvent,
    AgentTask,
    AgentTaskCreate,
    AGENT_PROBE_PROMPT,
    TaskEvent,
)
from vibe_visualization_api.ai_context.market_explain import (
    build_market_explain_prompt,
)
from vibe_visualization_api.ai_context.finance_capabilities import (
    FinanceCapabilityContextEnricher,
)
from vibe_visualization_api.ai_context.light_research import (
    LightResearchContextEnricher,
)
from vibe_visualization_api.ai_context.research_receipt import research_receipt
from vibe_visualization_api.agent_gateway.registry import AgentAdapterRegistry, AgentModelSelectionError
from vibe_visualization_api.agent_gateway.research_scope import apply_research_scope
from vibe_visualization_api.agent_gateway.preferences import AgentPreferenceStore
from vibe_visualization_api.agent_gateway.store import (
    InvalidTaskStateError,
    TaskStore,
)
from vibe_visualization_api.control_plane.context_store import ModContextStore
from vibe_visualization_api.snapshots.store import (
    SnapshotNotFoundError,
    SnapshotStore,
)


TERMINAL_EVENT_TYPES = {"completed", "failed", "cancelled"}


@dataclass(frozen=True)
class ActiveTask:
    adapter: AgentAdapter
    handle: asyncio.Task[None]
    cancel_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


class AgentTaskService:
    def __init__(
        self,
        store: TaskStore,
        event_bus: TaskEventBus,
        registry: AgentAdapterRegistry,
        snapshot_store: SnapshotStore | None = None,
        preference_store: AgentPreferenceStore | None = None,
        context_store: ModContextStore | None = None,
        research_enricher: LightResearchContextEnricher | None = None,
        finance_capability_enricher: (
            FinanceCapabilityContextEnricher | None
        ) = None,
    ):
        self._store = store
        self._event_bus = event_bus
        self._registry = registry
        self._snapshot_store = snapshot_store
        self._preference_store = preference_store
        self._context_store = context_store
        self._research_enricher = research_enricher
        self._finance_capability_enricher = finance_capability_enricher
        self._active: dict[str, ActiveTask] = {}
        self._cancel_lock = asyncio.Lock()
        self._recovery_lock = asyncio.Lock()

    async def create(
        self,
        request: AgentTaskCreate,
        *,
        workspace_id: str = "local-workspace",
    ) -> AgentTask:
        if request.connection_test:
            if not request.adapter or not request.module_id:
                raise AgentModelSelectionError("连通测试必须指定 Agent 和 Mod")
            if not getattr(self._registry.get(request.adapter), "supports_connection_test", False):
                raise AgentModelSelectionError("此 Agent 暂不支持独立连通测试")
            # A probe never inherits production context, history, tools or routing.
            request = AgentTaskCreate(
                user_id=request.user_id, module_id=request.module_id,
                adapter=request.adapter, model=request.model,
                prompt=AGENT_PROBE_PROMPT, profile="batch", memory_scope="task",
                connection_test=True,
            )
        # Financial evidence belongs to the current workbook. Module-wide chat
        # history may describe another issuer or reporting period.
        if request.module_id == "earnings-workbench" and request.capability != "module.edit":
            request = request.model_copy(update={"memory_scope": "task"})
        adapter_id = request.adapter
        model = request.model
        if self._preference_store is not None and (adapter_id is None or "model" not in request.model_fields_set):
            adapter_id, model = await run_in_threadpool(
                self._preference_store.resolve_agent,
                request.user_id,
                request.module_id,
                request.profile,
                self._registry.default_id,
                adapter_id,
                model,
                "model" not in request.model_fields_set,
            )
        adapter = self._registry.get(adapter_id)
        if model is not None and request.model is None:
            self._registry.validate_model_selection(adapter.id)
        request = request.model_copy(update={"adapter": adapter.id, "model": model})
        if not request.connection_test:
            request = await self._attach_mod_context(request, workspace_id)
        prepared_request = await self._prepare_request(request)
        prepared_request = apply_research_scope(prepared_request)
        task = await run_in_threadpool(self._store.create, prepared_request, workspace_id=workspace_id)
        register = getattr(adapter, "register_pending_task", None)
        if register:
            register(task.id)
        handle = asyncio.create_task(
            self._run_adapter(task.id, prepared_request, adapter),
            name=f"agent-task:{task.id}",
        )
        release = getattr(adapter, "release_pending_task", None)
        if release:
            handle.add_done_callback(lambda _: release(task.id))
        self._active[task.id] = ActiveTask(adapter=adapter, handle=handle)
        return task

    async def _attach_mod_context(
        self,
        request: AgentTaskCreate,
        workspace_id: str,
    ) -> AgentTaskCreate:
        if request.module_id is None or self._context_store is None:
            return request
        stored = await run_in_threadpool(
            self._context_store.get,
            user_id=request.user_id,
            workspace_id=workspace_id,
            module_id=request.module_id,
        )
        if stored is None:
            return request
        existing_context = dict(request.context)
        existing_vibedesk = existing_context.get("vibedesk")
        vibedesk_context = (
            dict(existing_vibedesk)
            if isinstance(existing_vibedesk, dict)
            else {}
        )
        existing_mod = vibedesk_context.get("mod")
        mod_context = dict(existing_mod) if isinstance(existing_mod, dict) else {}
        mod_context.update(
            {"id": request.module_id, "revision": stored["revision"]}
        )
        existing_workspace = vibedesk_context.get("workspace")
        workspace_context = (
            dict(existing_workspace)
            if isinstance(existing_workspace, dict)
            else {}
        )
        workspace_context["id"] = workspace_id
        vibedesk_context["mod"] = mod_context
        vibedesk_context["workspace"] = workspace_context
        if not isinstance(vibedesk_context.get("page"), dict):
            vibedesk_context["page"] = stored["context"]
            vibedesk_context["contextUpdatedAt"] = stored["updatedAt"]
        else:
            vibedesk_context["storedContextUpdatedAt"] = stored["updatedAt"]
        existing_context["vibedesk"] = vibedesk_context
        return request.model_copy(update={"context": existing_context})

    async def _prepare_request(self, request: AgentTaskCreate) -> AgentTaskCreate:
        if request.research_scope == "page-only":
            return request
        if request.capability != "market.explain":
            return request
        if request.module_id is None or self._snapshot_store is None:
            raise SnapshotNotFoundError("module snapshot was not found")
        snapshot = await run_in_threadpool(
            self._snapshot_store.latest_success,
            request.module_id,
        )
        input_prompt = request.input.get("prompt")
        user_prompt = (
            request.prompt
            or (input_prompt if isinstance(input_prompt, str) else "")
        )
        return request.model_copy(
            update={
                "prompt": build_market_explain_prompt(
                    snapshot=snapshot.data,
                    user_prompt=user_prompt,
                ),
            }
        )

    async def get(self, task_id: str) -> AgentTask:
        return await run_in_threadpool(self._store.get, task_id)

    async def get_scoped(self, task_id: str, *, user_id: str, workspace_id: str) -> AgentTask:
        return await run_in_threadpool(self._store.get_scoped, task_id,
                                      user_id=user_id, workspace_id=workspace_id)

    async def list_scoped(self, *, user_id: str, workspace_id: str, module_id: str,
                          capability: str, limit: int = 20) -> list[dict[str, object]]:
        return await run_in_threadpool(self._store.list_scoped, user_id=user_id,
                                      workspace_id=workspace_id, module_id=module_id,
                                      capability=capability, limit=limit)

    async def list_events(self, task_id: str, after: int = 0) -> list[TaskEvent]:
        return await run_in_threadpool(self._store.list_events, task_id, after)

    async def list_events_page(self, task_id: str, after: int = 0, limit: int = 64) -> list[TaskEvent]:
        return await run_in_threadpool(self._store.list_events_page, task_id, after, limit)

    async def subscribe(self, task_id: str) -> asyncio.Queue[TaskEvent]:
        return await self._event_bus.subscribe(task_id)

    async def unsubscribe(
        self,
        task_id: str,
        queue: asyncio.Queue[TaskEvent],
    ) -> None:
        await self._event_bus.unsubscribe(task_id, queue)

    async def describe_adapters(self, *, refresh_models: bool = False) -> list[dict[str, object]]:
        return await self._registry.describe(refresh_models=refresh_models)

    async def get_preferences(self, user_id: str):
        if self._preference_store is None:
            raise RuntimeError("Agent preferences are unavailable")
        return await run_in_threadpool(
            self._preference_store.get,
            user_id,
            self._registry.default_id,
        )

    async def set_preferences(
        self,
        user_id: str,
        default_adapter: str,
        module_overrides: dict[str, str],
        profile_targets: dict[str, str],
        module_profile_overrides: dict[str, dict[str, str]],
        agent_models: dict[str, str] | None = None,
    ):
        self._registry.get(default_adapter)
        for adapter_id in agent_models or {}:
            self._registry.validate_model_selection(adapter_id)
        for adapter_id in module_overrides.values():
            self._registry.get(adapter_id)
        for profile, adapter_id in profile_targets.items():
            if profile != "quick":
                self._registry.get(adapter_id)
        for targets in module_profile_overrides.values():
            for profile, adapter_id in targets.items():
                if profile != "quick":
                    self._registry.get(adapter_id)
        if self._preference_store is None:
            raise RuntimeError("Agent preferences are unavailable")
        return await run_in_threadpool(
            self._preference_store.set,
            user_id,
            default_adapter,
            module_overrides,
            profile_targets,
            module_profile_overrides,
            agent_models,
        )

    async def reconcile_codex(self, task_id: str, *, user_id: str, workspace_id: str) -> AgentTask:
        return await self._reconcile_native(task_id, user_id=user_id, workspace_id=workspace_id, agent='codex')

    async def reconcile_claude(self, task_id: str, *, user_id: str, workspace_id: str) -> AgentTask:
        return await self._reconcile_native(task_id, user_id=user_id, workspace_id=workspace_id, agent='claude')

    async def reconcile_opencode(self, task_id: str, *, user_id: str, workspace_id: str) -> AgentTask:
        return await self._reconcile_native(task_id, user_id=user_id, workspace_id=workspace_id, agent='opencode')

    async def _reconcile_native(self, task_id: str, *, user_id: str, workspace_id: str, agent: str) -> AgentTask:
        async with self._recovery_lock:
            task = await self.get_scoped(task_id, user_id=user_id, workspace_id=workspace_id)
            if task.request.adapter != agent + '-native':
                raise ValueError("此 Agent 尚未启用核验后续聊")
            active = self._active.get(task_id)
            if active and not active.handle.done():
                raise ValueError("原执行仍在运行，请等待结束")
            if (task.result or {}).get("nativeRecovery"):
                return task  # Durable retry, including a lost HTTP response.
            adapter = self._registry.get(task.request.adapter)
            if not hasattr(adapter, "verify_recovery"):
                raise ValueError("当前接入尚未启用核验后续聊")
            async with adapter.verify_recovery(task_id, task.request) as (binding, outcome):
                try:
                    commit = getattr(self._store, 'reconcile_' + agent)
                    event = await run_in_threadpool(commit, task_id, binding, outcome)
                except InvalidTaskStateError as error:
                    raise ValueError(str(error)) from None
            await self._event_bus.publish(event)
            return await self.get_scoped(task_id, user_id=user_id, workspace_id=workspace_id)

    async def cancel(self, task_id: str) -> AgentTask:
        active = self._active.get(task_id)
        # A slow native interrupt must not queue stops for unrelated cards.
        lock = active.cancel_lock if active is not None else self._cancel_lock
        async with lock:
            before = await self.get(task_id)
            if before.request.adapter in {"codex-native", "claude-native", "opencode-native"}:
                if before.status in TERMINAL_EVENT_TYPES:
                    return before
                active = self._active.get(task_id)
                if active is None:
                    raise InvalidTaskStateError("原生执行连接不可用，停止结果待核验；不会伪报已停止")
                if task_id in active.adapter.turns:
                    # Native cancel waits for its interrupt receipt. Keep the
                    # reader alive to persist that outcome, including a reply
                    # which completes naturally while the stop is in flight.
                    try:
                        await asyncio.wait_for(active.adapter.cancel(task_id), timeout=15)
                        await asyncio.wait_for(asyncio.shield(active.handle), timeout=5)
                    except Exception:
                        pass
                    current = await self.get(task_id)
                    if current.status in TERMINAL_EVENT_TYPES:
                        return current
                    raise InvalidTaskStateError("停止结果待核验，请继续读取本轮状态；不会自动重试或重新执行")
                # All three adapters register a turn before submitting input.
                # Cancel preparation synchronously before yielding control, so
                # it cannot race ahead and send after a local stop is recorded.
                active.handle.cancel()
                await asyncio.gather(active.handle, return_exceptions=True)
                if self._active.get(task_id) is active:
                    self._active.pop(task_id)
                current = await self.get(task_id)
                if current.status in TERMINAL_EVENT_TYPES:
                    return current
            cancelled = await run_in_threadpool(self._store.cancel, task_id)
            if before.status == "cancelled":
                return cancelled

            events = await self.list_events(task_id)
            cancellation_event = events[-1]
            await self._event_bus.publish(cancellation_event)

            active = self._active.get(task_id)
            if active is not None:
                try:
                    await asyncio.wait_for(active.adapter.cancel(task_id), timeout=5.0)
                except Exception:
                    pass
                active.handle.cancel()
            return cancelled

    async def shutdown(self, *, cancel_task: Callable[[str], Awaitable[AgentTask]] | None = None) -> None:
        active_task_ids = list(self._active)
        for task_id in active_task_ids:
            try:
                await (cancel_task or self.cancel)(task_id)
            except Exception:
                active = self._active.get(task_id)
                if active is not None:
                    active.handle.cancel()
        handles = [active.handle for active in self._active.values()]
        if handles:
            await asyncio.gather(*handles, return_exceptions=True)
        self._active.clear()

    async def _run_adapter(
        self,
        task_id: str,
        request: AgentTaskCreate,
        adapter: AgentAdapter,
    ) -> None:
        terminal_seen = False
        receipt = None
        try:
            # A receipt describes this Gateway run, never client/adapter assertions.
            context = dict(request.context)
            if isinstance(context.get("vibedesk"), dict):
                context["vibedesk"] = dict(context["vibedesk"])
                context["vibedesk"].pop("research", None)
            request = request.model_copy(update={"context": context})
            if self._finance_capability_enricher is not None and not request.connection_test:
                request = await self._finance_capability_enricher.enrich(request)
            if self._research_enricher is not None and not request.connection_test:
                request = await self._research_enricher.enrich(request)
            if request.capability == "module.explain" or request.research_scope is not None:
                vibedesk = request.context.get("vibedesk")
                receipt = research_receipt(request.research_scope,
                    vibedesk.get("research") if isinstance(vibedesk, dict) else None)
            async for adapter_event in adapter.run(task_id, request):
                data = dict(adapter_event.data)
                data.pop("researchReceipt", None)
                if receipt is not None and adapter_event.type in {"completed", "failed"}:
                    data["researchReceipt"] = receipt
                adapter_event = adapter_event.model_copy(update={"data": data})
                event = await self._persist_event(task_id, adapter_event)
                await self._event_bus.publish(event)
                if event.type in TERMINAL_EVENT_TYPES:
                    terminal_seen = True
                    break
            if not terminal_seen:
                event = await self._persist_event(
                    task_id,
                    AdapterEvent(
                        type="failed",
                        data={
                            "code": "adapter_incomplete",
                            "error": "Agent adapter ended without a result",
                            **({"researchReceipt": receipt} if receipt is not None else {}),
                        },
                    ),
                )
                await self._event_bus.publish(event)
        except asyncio.CancelledError:
            raise
        except InvalidTaskStateError:
            return
        except Exception:
            try:
                event = await self._persist_event(
                    task_id,
                    AdapterEvent(
                        type="failed",
                        data={
                            "code": "adapter_error",
                            "error": "Agent adapter failed",
                            **({"researchReceipt": receipt} if receipt is not None else {}),
                        },
                    ),
                )
            except InvalidTaskStateError:
                return
            except Exception:
                return
            await self._event_bus.publish(event)
        finally:
            current = asyncio.current_task()
            active = self._active.get(task_id)
            if active is not None and active.handle is current:
                self._active.pop(task_id, None)

    async def _persist_event(
        self,
        task_id: str,
        adapter_event: AdapterEvent,
    ) -> TaskEvent:
        data = cast(dict[str, object], adapter_event.data)
        return await run_in_threadpool(
            self._store.append_event,
            task_id,
            adapter_event.type,
            data,
        )
