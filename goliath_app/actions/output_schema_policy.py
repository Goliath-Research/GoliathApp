"""Closed output JSON Schema policy validator (W17) — zero heavy runtime dependencies."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Mapping, Sequence


def validate_output_schema_policy(
    catalog_doc: Mapping[str, Any],
    exemptions_doc: Mapping[str, Any] | None = None,
) -> list[str]:
    """
    Ensure every registered action output schema sets ``additionalProperties: false``
    and bounds every string property with ``enum``, ``pattern``, ``maxLength``, or
    ``format`` (unless explicitly listed in ``exemptions_doc`` with a reason).

    The check is deep (G5): nested objects (properties and array items, at any depth) must be
    closed as well, and nested strings bounded.
    """
    exempt_map: dict[str, str] = {}
    if exemptions_doc and isinstance(exemptions_doc.get("exempt_properties"), dict):
        for key, entry in exemptions_doc["exempt_properties"].items():
            if isinstance(entry, dict) and isinstance(entry.get("reason"), str) and entry["reason"].strip():
                exempt_map[str(key)] = entry["reason"].strip()

    exempt_open: dict[str, str] = {}
    if exemptions_doc and isinstance(exemptions_doc.get("exempt_open_outputs"), dict):
        for key, entry in exemptions_doc["exempt_open_outputs"].items():
            if isinstance(entry, dict) and isinstance(entry.get("reason"), str) and entry["reason"].strip():
                exempt_open[str(key)] = entry["reason"].strip()

    violations: list[str] = []
    actions = catalog_doc.get("actions") or {}
    if not isinstance(actions, dict):
        return ["catalog_doc['actions'] must be a mapping"]

    for action_name, spec in sorted(actions.items()):
        if not isinstance(spec, dict):
            continue
        schemas = spec.get("schemas") or {}
        out_entry = schemas.get("output") if isinstance(schemas, dict) else None
        schema_json = out_entry.get("schema_json") if isinstance(out_entry, dict) else None
        if not isinstance(schema_json, dict):
            violations.append(f"{action_name}: missing output schema_json")
            continue
        raw_defs = schema_json.get("$defs")
        if not isinstance(raw_defs, dict):
            raw_defs = schema_json.get("definitions")
        root_defs = raw_defs if isinstance(raw_defs, dict) else {}
        _check_node(
            schema_json,
            str(action_name),
            violations,
            exempt_map=exempt_map,
            open_allowed=str(action_name) in exempt_open,
            depth=0,
            root_defs=root_defs,
            seen_refs=frozenset(),
        )
    return violations


# Nested output schemas deeper than this are refused rather than walked (G5).
MAX_SCHEMA_DEPTH = 16


def _resolve_local_ref(ref: str, root_defs: Mapping[str, Any]) -> Mapping[str, Any] | None:
    for prefix in ("#/$defs/", "#/definitions/"):
        if ref.startswith(prefix):
            name = ref[len(prefix) :]
            target = root_defs.get(name)
            if isinstance(target, dict):
                return target
    return None


def _is_pure_null_branch(branch: Mapping[str, Any]) -> bool:
    if branch.get("type") != "null":
        return False
    return not any(
        k in branch for k in ("properties", "items", "$ref", "anyOf", "oneOf", "allOf")
    )


def _check_node(
    node: Mapping[str, Any],
    path: str,
    violations: list[str],
    *,
    exempt_map: Mapping[str, str],
    open_allowed: bool,
    depth: int,
    root_defs: Mapping[str, Any] = {},
    seen_refs: frozenset[str] = frozenset(),
) -> None:
    """Walk one schema node; every nested object is closed and every nested string is bounded (G5).

    ``path`` is ``action.prop.sub`` for object properties and ``action.prop[]`` for array items. Exemption
    keys use the same form, so existing top-level keys (``action.prop``) keep working.
    """
    if depth > MAX_SCHEMA_DEPTH:
        violations.append(f"{path}: output schema nests deeper than {MAX_SCHEMA_DEPTH} levels")
        return

    ref = node.get("$ref")
    if isinstance(ref, str):
        target = _resolve_local_ref(ref, root_defs)
        if target is None:
            violations.append(f"{path}: unresolved output schema $ref {ref!r}")
            return
        if ref not in seen_refs:
            _check_node(
                target,
                path,
                violations,
                exempt_map=exempt_map,
                open_allowed=open_allowed,
                depth=depth + 1,
                root_defs=root_defs,
                seen_refs=seen_refs | {ref},
            )
        return

    for kw in ("anyOf", "oneOf", "allOf"):
        branches = node.get(kw)
        if isinstance(branches, list):
            for branch in branches:
                if not isinstance(branch, dict) or _is_pure_null_branch(branch):
                    continue
                _check_node(
                    branch,
                    path,
                    violations,
                    exempt_map=exempt_map,
                    open_allowed=open_allowed,
                    depth=depth + 1,
                    root_defs=root_defs,
                    seen_refs=seen_refs,
                )

    node_type = node.get("type")
    types = set(node_type) if isinstance(node_type, list) else {node_type}
    props = node.get("properties")
    is_object = "object" in types or isinstance(props, dict)
    if is_object:
        # Top-level objects may be opened by exempt_open_outputs; nested ones only by exempt_properties.
        if node.get("additionalProperties") is not False:
            nested_exempt = depth > 0 and path in exempt_map
            if not (open_allowed and depth == 0) and not nested_exempt:
                violations.append(
                    f"{path}: output schema must set additionalProperties=false"
                    if depth == 0
                    else f"{path}: nested output object must set additionalProperties=false"
                )
        if isinstance(props, dict):
            for prop_name, prop_schema in sorted(props.items()):
                if isinstance(prop_schema, dict):
                    _check_node(
                        prop_schema,
                        f"{path}.{prop_name}",
                        violations,
                        exempt_map=exempt_map,
                        open_allowed=open_allowed,
                        depth=depth + 1,
                        root_defs=root_defs,
                        seen_refs=seen_refs,
                    )
    if "array" in types:
        items = node.get("items")
        if isinstance(items, dict):
            _check_node(
                items,
                f"{path}[]",
                violations,
                exempt_map=exempt_map,
                open_allowed=open_allowed,
                depth=depth + 1,
                root_defs=root_defs,
                seen_refs=seen_refs,
            )
    if "string" in types and depth > 0:
        has_bound = any(k in node for k in ("enum", "const", "pattern", "maxLength", "format"))
        if not has_bound and path not in exempt_map:
            violations.append(
                f"{path}: output string field lacks enum/pattern/maxLength/format or recorded exemption"
            )


def load_exemptions_file(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    return json.loads(path.read_text(encoding="utf-8"))


def default_exemptions_path() -> Path:
    return Path(__file__).resolve().parents[2] / "schemas" / "actions" / "output_schema_exemptions.json"


def check_catalog_output_policy(
    catalog_doc: Mapping[str, Any],
    *,
    exemptions_path: Path | None = None,
) -> Sequence[str]:
    path = exemptions_path or default_exemptions_path()
    return validate_output_schema_policy(catalog_doc, load_exemptions_file(path))
