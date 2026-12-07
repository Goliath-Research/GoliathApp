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

        if schema_json.get("additionalProperties") is not False and action_name not in exempt_open:
            violations.append(
                f"{action_name}: output schema must set additionalProperties=false"
            )

        props = schema_json.get("properties") or {}
        if not isinstance(props, dict):
            continue
        for prop_name, prop_schema in sorted(props.items()):
            if not isinstance(prop_schema, dict):
                continue
            if prop_schema.get("type") != "string":
                continue
            has_bound = any(
                k in prop_schema for k in ("enum", "pattern", "maxLength", "format")
            )
            if has_bound:
                continue
            prop_key = f"{action_name}.{prop_name}"
            if prop_key not in exempt_map:
                violations.append(
                    f"{prop_key}: output string field lacks enum/pattern/maxLength/format or recorded exemption"
                )
    return violations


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
