"""Local Gateway configuration for the migration package, not the full Desk."""
from pathlib import Path

from .config import Settings

_NOT_BUNDLED = Path(__file__).resolve().parents[3] / "runtime" / "not-bundled"
_UNUSED_ORIGIN = "http://127.0.0.1:1"


class KanbanSettings(Settings):
    # These modules are not bundled. Suppress their full-Desk discovery defaults.
    creator_studio_workspace: Path = _NOT_BUNDLED
    creator_studio_dist: Path = _NOT_BUNDLED
    deepsee_workspace: Path = _NOT_BUNDLED
    seven_cycle_workspace: Path = _NOT_BUNDLED
    instock_workspace: Path = _NOT_BUNDLED
    fund_analysis_workspace: Path = _NOT_BUNDLED
    orchestra_frontend_workspace: Path = _NOT_BUNDLED
    orchestra_backend_workspace: Path = _NOT_BUNDLED
    world_intel_workspace: Path = _NOT_BUNDLED
    crucix_workspace: Path = _NOT_BUNDLED
    seven_cycle_web_url: str = _UNUSED_ORIGIN
    deepsee_web_url: str = _UNUSED_ORIGIN
    instock_web_url: str = _UNUSED_ORIGIN
    fund_research_web_url: str = _UNUSED_ORIGIN
    fund_analysis_api_url: str = _UNUSED_ORIGIN
    orchestra_web_url: str = _UNUSED_ORIGIN
    orchestra_api_url: str = _UNUSED_ORIGIN
    world_intel_url: str = _UNUSED_ORIGIN
    crucix_url: str = _UNUSED_ORIGIN
