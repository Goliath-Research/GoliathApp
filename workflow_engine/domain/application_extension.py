"""Optional science extensions via ``goliath.application_profiles`` entry points."""

from __future__ import annotations

import importlib
from importlib.metadata import entry_points
from pathlib import Path
from types import ModuleType
from typing import Any, Mapping

_GROUP = "goliath.application_profiles"


class _MissingApplicationProfiles:
    """Platform-only wheel: neutral pipeline scope without product presets."""

    def load_profile(self, name_or_path: str | Path) -> dict[str, Any]:
        from .pipeline_profiles import load_profile_file

        path = Path(name_or_path)
        if path.is_file():
            return load_profile_file(path)
        raise FileNotFoundError(
            f"Unknown pipeline profile {name_or_path!r} "
            "(install a goliath.application_profiles entry point)"
        )

    def load_procedure(self, name_or_path: str | Path) -> dict[str, Any]:
        path = Path(name_or_path)
        if path.is_file():
            from .pipeline_profiles import load_profile_file

            return load_profile_file(path)
        raise FileNotFoundError(
            f"Unknown pipeline procedure {name_or_path!r} "
            "(install a goliath.application_profiles entry point)"
        )

    def profile_action_config(self, profile: Mapping[str, Any]) -> dict[str, Any]:
        ac = profile.get("actionConfig") or profile.get("step_config_overrides") or {}
        return dict(ac) if isinstance(ac, dict) else {}


def get_application_profiles_module() -> ModuleType | _MissingApplicationProfiles:
    eps = entry_points().select(group=_GROUP)
    for ep in sorted(eps, key=lambda e: e.name):
        loaded = ep.load()
        if isinstance(loaded, str):
            return importlib.import_module(loaded)
        return loaded
    return _MissingApplicationProfiles()


# Stable extension surface: optional attributes a child application's
# ``goliath.application_profiles`` module may define. The platform reads only
# these names; adding one is a minor contract change, removing or changing the
# meaning of one is a major change (see docs/compatibility-and-inheritance.md).
EXTENSION_ATTRIBUTES: dict[str, str] = {
    "load_profile": "callable(name_or_path) -> dict: named pipeline profile",
    "load_procedure": "callable(name_or_path) -> dict: named pipeline procedure",
    "profile_action_config": "callable(profile) -> dict: actionConfig overlay of a profile",
    "seed_pipeline_scope_flags": "callable(scope) -> dict: application scope flag seeding",
    "PIPELINE_FLAG_DEFAULTS": "mapping[str, bool]: scope flag defaults",
    "apply_pipeline_profile": "callable(context, ...) -> dict: apply a named profile",
    "apply_pipeline_procedure": "callable(context, ...) -> dict: apply a named procedure",
    "context_modality": "callable(context) -> str | None: modality of a run context",
    "validate_procedure_analyte": "callable(context) -> None: reject incompatible procedures",
    "enrich_instance_context": "callable(...) -> dict: full instance context enrichment",
    "enrich_project_context": "callable(...) -> dict: project context enrichment",
    "load_site_manifest": "callable(...) -> dict: application site manifest loader",
    "REFERENCE_SELECTION_RESOLVERS": (
        "sequence of cfg.reference_selection.ReferenceSelectionResolver: "
        "claims site reference_selection keys, resolves and verifies them"
    ),
    "LIBRARY_PRESET_REGISTRY": "str: importable module exposing load_catalog() for sync-library-presets",
    "IMPORT_PATHS": "sequence[str]: repo-relative paths added to sys.path for application packages",
    "ACTION_OUTPUT_DIR_RULES": (
        "sequence[(needle, (comparison_key, ...))]: default outputDir for comparison-scoped "
        "actions; needle is an action-name substring or 'input.<key>'; first match wins"
    ),
    "verify_site_bake": "callable(site, action_config) -> list[Finding]: verify-workflow site checks",
    "DEFAULT_VERIFY_PROCEDURE": "str: repo-relative procedure JSON used by verify-workflow",
    "DEFAULT_SITE_EXAMPLE": "str: repo-relative example site manifest imported when none exists",
}


def application_extension_attr(name: str, default: Any = None) -> Any:
    """Return an optional extension attribute from the installed application module."""
    if name not in EXTENSION_ATTRIBUTES:
        raise KeyError(f"{name!r} is not part of the stable application extension surface")
    return getattr(get_application_profiles_module(), name, default)
