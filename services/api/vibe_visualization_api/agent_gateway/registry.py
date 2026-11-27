import asyncio

from vibe_visualization_api.agent_gateway.adapters.base import AgentAdapter


class AgentAdapterRegistryError(Exception):
    """Base error for Agent adapter discovery and routing."""


class UnknownAgentAdapterError(AgentAdapterRegistryError):
    """Raised when a requested Agent adapter is not registered."""


class AgentModelSelectionError(ValueError):
    """The selected adapter cannot accept a model override."""


class AgentAdapterRegistry:
    def __init__(self, adapters: list[AgentAdapter], default_id: str):
        self._adapters: dict[str, AgentAdapter] = {}
        for adapter in adapters:
            if adapter.id in self._adapters:
                raise ValueError(f"duplicate Agent adapter {adapter.id!r}")
            self._adapters[adapter.id] = adapter
        if default_id not in self._adapters:
            raise ValueError(f"default Agent adapter {default_id!r} is not registered")
        self._default_id = default_id

    def get(self, adapter_id: str | None = None) -> AgentAdapter:
        resolved_id = adapter_id or self._default_id
        try:
            return self._adapters[resolved_id]
        except KeyError as error:
            raise UnknownAgentAdapterError(
                f"Agent adapter {resolved_id!r} is not registered"
            ) from error

    @property
    def default_id(self) -> str:
        return self._default_id

    def validate_model_selection(self, adapter_id: str) -> None:
        if not getattr(self.get(adapter_id), "supports_model_selection", False):
            raise AgentModelSelectionError("此 Agent 的模型由上游管理，暂不支持在 Desk 指定")

    async def describe(self, *, refresh_models: bool = False) -> list[dict[str, object]]:
        async def describe_one(adapter: AgentAdapter) -> dict[str, object]:
            refresh = getattr(adapter, 'refresh_model_catalog', None)
            if refresh_models and callable(refresh):
                refresh()
            description: dict[str, object] = {
                "id": adapter.id,
                "capabilities": await adapter.capabilities(),
                "default": adapter.id == self._default_id,
                "supportsModelSelection": bool(getattr(adapter, "supports_model_selection", False)),
                "supportsConnectionTest": bool(getattr(adapter, "supports_connection_test", False)),
            }
            describe = getattr(adapter, "describe", None)
            if callable(describe):
                extra = await describe()
                if isinstance(extra, dict):
                    description.update(extra)
            return description

        return list(
            await asyncio.gather(
                *(describe_one(adapter) for adapter in self._adapters.values())
            )
        )
