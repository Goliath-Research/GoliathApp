"""Resolve site ``reference_selection`` pins through application resolvers.

The platform owns the generic mechanics: matching a pin to a published
``cfg.reference_asset`` by inventory prefix, binding pins to
``cfg.site_reference_asset`` roles, and reporting which concrete files exist.
What a pin *means* (file names, index siblings, action-config bakes) belongs to
the child application, which supplies one or more resolvers:

* the application extension attribute ``REFERENCE_SELECTION_RESOLVERS``
  (see ``domain.application_extension.EXTENSION_ATTRIBUTES``), or
* :func:`register_reference_selection_resolver` at import time.

A ``reference_selection`` key that no resolver claims is an error, never a
silent no-op, so a site manifest cannot quietly lose its pins when an
application is not installed.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
from pathlib import Path
from typing import (
    Any,
    Callable,
    Dict,
    Iterable,
    List,
    Mapping,
    Optional,
    Protocol,
    Sequence,
    Union,
    runtime_checkable,
)

PublishedAssets = Union[
    Sequence[Any],
    Mapping[str, Mapping[str, Any]],
    Iterable[Any],
]


@runtime_checkable
class ReferenceSelectionResolver(Protocol):
    """Application contract for one family of ``reference_selection`` keys."""

    @property
    def name(self) -> str:
        """Unique resolver name."""
        ...

    @property
    def selection_keys(self) -> Sequence[str]:
        """Keys under ``reference_selection`` this resolver owns, in link order."""
        ...

    @property
    def asset_roles(self) -> Mapping[str, str]:
        """selection key -> ``cfg.site_reference_asset.asset_role`` (registered in
        ``cfg.reference_asset_role``). Keys absent here are resolved but not linked."""
        ...

    def apply(
        self,
        site_doc: Dict[str, Any],
        *,
        inventory_root: Path,
        overwrite: bool,
    ) -> Dict[str, Any]:
        """Return ``site_doc`` with concrete paths filled from its pins."""
        ...

    def required_paths(
        self,
        site_doc: Mapping[str, Any],
        resolved: Mapping[str, Any],
    ) -> Sequence[Path]:
        """Files that must exist for the pins in ``site_doc`` to be usable."""
        ...


@dataclass(frozen=True)
class SimpleReferenceSelectionResolver:
    """Resolver built from plain callables (handy for small applications and tests)."""

    name: str
    selection_keys: Sequence[str]
    asset_roles: Mapping[str, str] = field(default_factory=dict)
    apply_fn: Optional[Callable[..., Dict[str, Any]]] = None
    required_paths_fn: Optional[Callable[..., Sequence[Path]]] = None

    def apply(
        self,
        site_doc: Dict[str, Any],
        *,
        inventory_root: Path,
        overwrite: bool,
    ) -> Dict[str, Any]:
        if self.apply_fn is None:
            return site_doc
        return self.apply_fn(site_doc, inventory_root=inventory_root, overwrite=overwrite)

    def required_paths(
        self,
        site_doc: Mapping[str, Any],
        resolved: Mapping[str, Any],
    ) -> Sequence[Path]:
        if self.required_paths_fn is None:
            return ()
        return self.required_paths_fn(site_doc, resolved)


class UnclaimedReferenceSelectionError(ValueError):
    """A ``reference_selection`` key has no installed resolver."""


_REGISTERED: List[ReferenceSelectionResolver] = []


def register_reference_selection_resolver(resolver: ReferenceSelectionResolver) -> None:
    """Register ``resolver`` (idempotent by ``name``; later registration replaces)."""
    if not isinstance(resolver, ReferenceSelectionResolver):
        raise TypeError(f"{resolver!r} does not implement ReferenceSelectionResolver")
    _REGISTERED[:] = [r for r in _REGISTERED if r.name != resolver.name]
    _REGISTERED.append(resolver)


def clear_registered_resolvers() -> None:
    """Drop explicitly registered resolvers (tests)."""
    _REGISTERED.clear()


def reference_selection_resolvers() -> List[ReferenceSelectionResolver]:
    """Application-declared resolvers followed by explicitly registered ones."""
    from domain.application_extension import application_extension_attr

    declared = list(application_extension_attr("REFERENCE_SELECTION_RESOLVERS", ()) or ())
    out: List[ReferenceSelectionResolver] = []
    seen: set[str] = set()
    for resolver in [*declared, *_REGISTERED]:
        if not isinstance(resolver, ReferenceSelectionResolver):
            raise TypeError(f"{resolver!r} does not implement ReferenceSelectionResolver")
        if resolver.name in seen:
            out = [r for r in out if r.name != resolver.name]
        seen.add(resolver.name)
        out.append(resolver)
    owners: Dict[str, str] = {}
    for resolver in out:
        for key in resolver.selection_keys:
            if key in owners:
                raise ValueError(
                    f"reference_selection.{key} is claimed by both "
                    f"{owners[key]!r} and {resolver.name!r}"
                )
            owners[key] = resolver.name
    return out


def selection_keys() -> List[str]:
    """Every claimed ``reference_selection`` key, in resolver/link order."""
    return [key for r in reference_selection_resolvers() for key in r.selection_keys]


def selection_asset_roles() -> Dict[str, str]:
    """selection key -> site asset role across all resolvers."""
    roles: Dict[str, str] = {}
    for resolver in reference_selection_resolvers():
        roles.update({k: v for k, v in resolver.asset_roles.items() if k in resolver.selection_keys})
    return roles


def inventory_root(work_root: Path | str) -> Path:
    """Reference asset inventory directory under the shared work root."""
    return Path(work_root) / "genomes"


def _pins(site_doc: Mapping[str, Any]) -> Dict[str, Any]:
    sel = site_doc.get("reference_selection") or {}
    if not isinstance(sel, Mapping):
        raise ValueError("reference_selection must be an object")
    return {str(k): v for k, v in sel.items() if v not in (None, "")}


def _require_claimed(site_doc: Mapping[str, Any], resolvers: Sequence[ReferenceSelectionResolver]) -> None:
    claimed = {key for r in resolvers for key in r.selection_keys}
    unclaimed = sorted(set(_pins(site_doc)) - claimed)
    if unclaimed:
        raise UnclaimedReferenceSelectionError(
            "reference_selection keys with no installed resolver: "
            + ", ".join(unclaimed)
            + " (install the application that provides REFERENCE_SELECTION_RESOLVERS "
            "or remove the pins)"
        )


def normalize_inventory_prefix(value: str) -> str:
    """Normalize pin / inventoryPrefix / recipe key for comparison."""
    return str(value or "").strip().strip("/")


def asset_inventory_prefix(document: Mapping[str, Any]) -> Optional[str]:
    """Return inventory prefix from a reference_asset document (or recipe key)."""
    raw = document.get("inventoryPrefix") or document.get("inventory_prefix")
    if raw:
        return normalize_inventory_prefix(str(raw))
    recipe = document.get("recipe") or {}
    for step in recipe.get("steps") or []:
        if not isinstance(step, Mapping):
            continue
        op = str(step.get("op") or "").strip().lower()
        if op not in ("s3_sync", "download"):
            continue
        key = step.get("key") or step.get("prefix")
        if key:
            # download keys may include a filename; use parent dir as prefix when needed
            key_s = normalize_inventory_prefix(str(key))
            if op == "download" and "." in Path(key_s).name:
                parent = str(Path(key_s).parent).replace("\\", "/")
                if parent and parent != ".":
                    return normalize_inventory_prefix(parent)
            return key_s
    return None


def apply_reference_selection(
    site_doc: Dict[str, Any],
    *,
    work_root: Path | str = "/work",
    overwrite: bool = False,
) -> Dict[str, Any]:
    """Fill concrete paths from ``reference_selection`` pins via the resolvers.

    Missing concrete paths are filled (or always, with ``overwrite``). Raises
    :class:`UnclaimedReferenceSelectionError` for pins no resolver owns.
    """
    resolvers = reference_selection_resolvers()
    _require_claimed(site_doc, resolvers)
    out = deepcopy(site_doc)
    pins = _pins(out)
    root = inventory_root(work_root)
    for resolver in resolvers:
        if not any(key in pins for key in resolver.selection_keys):
            continue
        out = resolver.apply(out, inventory_root=root, overwrite=overwrite)
    return out


def _iter_published_assets(
    published_assets: PublishedAssets,
) -> Iterable[tuple[str, Mapping[str, Any]]]:
    if isinstance(published_assets, Mapping):
        for name, doc in published_assets.items():
            yield str(name), doc
        return
    for rec in published_assets:
        if hasattr(rec, "name") and hasattr(rec, "document"):
            yield str(rec.name), rec.document or {}
        elif isinstance(rec, Mapping) and "name" in rec:
            body = {k: v for k, v in rec.items() if k != "name"}
            yield str(rec["name"]), body
        else:
            raise TypeError(
                f"Unsupported published asset entry: {type(rec)!r}; "
                "expected store record or name→document mapping"
            )


def resolve_asset_name_for_prefix(
    pin: str,
    published_assets: PublishedAssets,
) -> Optional[str]:
    """Find published reference_asset name whose inventory prefix matches ``pin``."""
    want = normalize_inventory_prefix(pin)
    if not want:
        return None
    matches: list[str] = []
    for name, doc in _iter_published_assets(published_assets):
        prefix = asset_inventory_prefix(doc)
        if prefix and prefix == want:
            matches.append(name)
    if not matches:
        return None
    if len(matches) > 1:
        raise ValueError(
            f"multiple reference_asset rows match inventory prefix {want!r}: {matches}"
        )
    return matches[0]


def selected_asset_names(
    site_doc: Dict[str, Any],
    published_assets: PublishedAssets,
) -> Dict[str, str]:
    """Return selection_key -> reference_asset name by matching pin path to inventoryPrefix.

    Each claimed pin must match exactly one published asset's ``inventoryPrefix``
    (or recipe ``s3_sync``/``download`` key); otherwise ``ValueError``.
    """
    resolvers = reference_selection_resolvers()
    _require_claimed(site_doc, resolvers)
    pins = _pins(site_doc)
    out: Dict[str, str] = {}
    for key in [k for r in resolvers for k in r.selection_keys]:
        pin = pins.get(key)
        if not pin:
            continue
        name = resolve_asset_name_for_prefix(str(pin), published_assets)
        if name is None:
            raise ValueError(
                f"reference_selection.{key}={pin!r} does not match any published "
                "reference_asset inventoryPrefix (publish the asset or fix the pin)."
            )
        out[key] = name
    return out


def verify_selected_paths(
    site_doc: Dict[str, Any],
    *,
    work_root: Path | str = "/work",
) -> Dict[str, Any]:
    """Check that every file the resolvers require for the pinned assets exists."""
    resolved = apply_reference_selection(site_doc, work_root=work_root, overwrite=False)
    pins = _pins(site_doc)
    present: list[str] = []
    missing: list[str] = []
    seen: set[str] = set()
    for resolver in reference_selection_resolvers():
        if not any(key in pins for key in resolver.selection_keys):
            continue
        for path in resolver.required_paths(site_doc, resolved):
            path_s = str(path)
            if path_s in seen:
                continue
            seen.add(path_s)
            (present if Path(path_s).is_file() else missing).append(path_s)
    return {
        "ok": not missing,
        "present": present,
        "missing": missing,
        "reference_selection": resolved.get("reference_selection") or {},
    }
