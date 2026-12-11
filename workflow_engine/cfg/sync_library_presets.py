"""Sync enrichment library presets from the committed registry into cfg.

Mirrors ``sync_actions``: the authored source of truth is an optional application
preset registry (the module named by the application extension attribute
``LIBRARY_PRESET_REGISTRY``, which exposes ``load_catalog()``); each
preset is upserted as one cfg object of kind ``enrichment_library_preset`` with its
resolved (default + preset) library list.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Dict, List

from .store import ConfigStore



def _ensure_paths(repo_root: Path) -> None:
    from domain.application_extension import application_extension_attr

    extra = application_extension_attr("IMPORT_PATHS", ()) or ()
    for p in (str(repo_root), *(str(repo_root / rel) for rel in extra)):
        if p not in sys.path:
            sys.path.insert(0, p)


def _preset_registry_module() -> str:
    from domain.application_extension import application_extension_attr

    name = application_extension_attr("LIBRARY_PRESET_REGISTRY")
    if not isinstance(name, str) or not name.strip():
        raise RuntimeError(
            "No application declares LIBRARY_PRESET_REGISTRY "
            "(install a goliath.application_profiles entry point that provides it)"
        )
    return name.strip()


def sync_library_presets_from_registry(
    store: ConfigStore,
    *,
    repo_root: Path | str,
    publish: bool = True,
) -> Dict[str, Any]:
    """Registry -> cfg: upsert each preset as an ``enrichment_library_preset`` object."""
    repo_root = Path(repo_root)
    _ensure_paths(repo_root)
    import importlib

    preset_registry = importlib.import_module(_preset_registry_module())
    catalog = preset_registry.load_catalog()
    status = "published" if publish else "draft"
    names: List[str] = []
    for name, preset in catalog.presets.items():
        doc = {
            "name": name,
            "description": preset.description,
            "include_default": preset.include_default,
            "libraries": catalog.resolve(name),
            "catalogVersion": catalog.version,
        }
        store.upsert("enrichment_library_preset", name, doc, status=status)
        names.append(name)
    return {
        "synced": names,
        "count": len(names),
        "direction": "registry_to_cfg",
        "defaultLibraries": list(catalog.default_libraries),
    }
