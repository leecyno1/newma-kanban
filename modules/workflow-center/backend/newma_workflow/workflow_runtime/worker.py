from __future__ import annotations

import asyncio
import logging

from starlette.concurrency import run_in_threadpool

from newma_workflow.workflow_runtime.engine import WorkflowRuntimeEngine

logger = logging.getLogger(__name__)


class WorkflowRuntimeWorker:
    """Keeps persisted workflow executions moving independently of the UI."""

    def __init__(
        self,
        engine: WorkflowRuntimeEngine,
        *,
        poll_seconds: float = 0.5,
        batch_size: int = 100,
        max_concurrency: int = 4,
        max_per_organization: int = 2,
    ):
        if max_concurrency < 1 or not 1 <= max_per_organization <= max_concurrency:
            raise ValueError("invalid workflow worker concurrency limits")
        self._engine = engine
        self._poll_seconds = poll_seconds
        self._batch_size = batch_size
        self._max_concurrency = max_concurrency
        self._max_per_organization = max_per_organization
        self._stop_event = asyncio.Event()
        self._task: asyncio.Task[None] | None = None
        self._active: dict[tuple[str, str], asyncio.Task[None]] = {}

    async def start(self) -> None:
        if self._task is not None and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        if self._task is None:
            return
        self._stop_event.set()
        await self._task
        self._task = None

    async def tick(self) -> None:
        self._active = {key: task for key, task in self._active.items() if not task.done()}
        if self._stop_event.is_set():
            return
        await run_in_threadpool(
            self._engine.dispatch_due_schedules,
            limit=self._batch_size,
        )
        timestamp = self._engine.current_timestamp()
        saturated = {org for org, _ in self._active if sum(active_org == org for active_org, _ in self._active) >= self._max_per_organization}
        refs = await run_in_threadpool(
            self._engine.repository.list_runnable_execution_refs,
            timestamp,
            limit=max(self._batch_size, self._max_concurrency) + len(self._active),
            excluded_organizations=saturated,
        )
        for ref in refs:
            if self._stop_event.is_set() or len(self._active) >= self._max_concurrency:
                break
            key = (ref["organizationId"], ref["executionId"])
            if key in self._active or sum(org == key[0] for org, _ in self._active) >= self._max_per_organization:
                continue
            self._active[key] = asyncio.create_task(self._run_execution(*key))

    async def _run_execution(self, organization_id: str, execution_id: str) -> None:
        try:
            await run_in_threadpool(self._engine.tick, organization_id=organization_id, execution_id=execution_id)
        except Exception as error:
            logger.error("Workflow execution tick failed (organization=%s, execution=%s, error_type=%s)",
                         organization_id, execution_id, type(error).__name__)

    async def _run_loop(self) -> None:
        try:
            while not self._stop_event.is_set():
                try:
                    await self.tick()
                except Exception as error:
                    logger.error("Workflow worker polling failed (error_type=%s)", type(error).__name__)
                try:
                    await asyncio.wait_for(self._stop_event.wait(), timeout=self._poll_seconds)
                except TimeoutError:
                    continue
        finally:
            if self._active:
                await asyncio.gather(*self._active.values())
                self._active.clear()
