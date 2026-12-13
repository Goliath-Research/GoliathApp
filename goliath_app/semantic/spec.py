"""Semantic registry metadata (Pydantic v2)."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping, Optional, Sequence, Type

from pydantic import BaseModel

from goliath_app.semantic.filters import FilterTemplate

ATTRIBUTE_SENSITIVITIES = frozenset({"none", "internal", "sensitive", "restricted"})
RELATION_CARDINALITIES = frozenset({"one_to_one", "one_to_many", "many_to_one", "many_to_many"})
RELATION_NAVIGATION_ROLES = frozenset({"parent", "child", "related", "lookup", "workflow_transition"})
RELATION_HINT_KEY = "x-goliath-relation"
RELATIONS_HINT_KEY = "x-goliath-relations"
SENSITIVITY_HINT_KEY = "x-goliath-sensitivity"

_IDENT_RE = re.compile(r"^[a-z][a-z0-9_]{0,62}$")


@dataclass(frozen=True)
class SemanticAttributeSpec:
    code: str
    column_name: str
    json_type: str
    role: str
    filterable_ops: Sequence[str] = ()
    sensitivity: str = "none"


@dataclass(frozen=True)
class SemanticEntitySpec:
    namespace: str
    code: str
    display_name: str
    description: str
    schema_version: str
    row_model: Type[BaseModel]
    storage_relation: Optional[str] = None
    meta_class_id: Optional[int] = None
    meta_class_name: Optional[str] = None
    attributes: Sequence[SemanticAttributeSpec] = ()
    # Meta class the rows are instances of, when they are not stored as Meta objects. It sets
    # portal.semantic_entity.meta_class_id (action ownership and class read checks) and leaves
    # storage_relation and the generated row types unchanged. meta_class_name implies Meta storage.
    owner_class_name: Optional[str] = None


@dataclass(frozen=True)
class SemanticRelationSpec:
    namespace: str
    source_entity: str
    target_entity: str
    code: str
    display_name: str
    description: str = ""
    inverse_code: Optional[str] = None
    cardinality: str = "one_to_many"
    min_card: int = 0
    max_card: Optional[int] = None
    is_hierarchical: bool = False
    source_attribute_code: Optional[str] = None
    target_attribute_code: Optional[str] = None
    navigation_role: str = "related"
    allowed_transitions: Sequence[str] = ()
    meta_link_name: Optional[str] = None


@dataclass(frozen=True)
class SemanticRequestSpec:
    request_code: str
    version: str
    namespace: str
    entity_code: str
    target_kind: str
    target_name: str
    params_model: Type[BaseModel]
    result_row_model: Type[BaseModel]
    filter_template: Optional[FilterTemplate] = None
    required_permission: Optional[str] = None
    max_rows: int = 500
    base_namespace: Optional[str] = None


def _snake_ident(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_]+", "_", raw.strip()).strip("_").lower()
    if not cleaned:
        raise ValueError(f"invalid relation identifier: {raw!r}")
    if not cleaned[0].isalpha():
        cleaned = f"r_{cleaned}"
    return cleaned[:63]


def _default_relation_code_from_prop(prop_name: str, target_entity: str) -> str:
    if prop_name.endswith("_id") and len(prop_name) > 3:
        return _snake_ident(prop_name[:-3])
    if "." in target_entity:
        return _snake_ident(target_entity.split(".", 1)[1])
    return _snake_ident(prop_name)


def _display_from_code(code: str) -> str:
    return code.replace("_", " ").strip().capitalize() or code


def _default_cardinality_bounds(
    cardinality: str,
    *,
    required: bool,
) -> tuple[int, Optional[int]]:
    if cardinality == "one_to_one":
        return (1 if required else 0, 1)
    if cardinality == "many_to_one":
        return (1 if required else 0, 1)
    return (0, None)


def _qualify_entity(raw_target: str, default_namespace: str) -> str:
    target = raw_target.strip()
    if not target:
        raise ValueError("x-goliath-relation target entity must not be empty")
    if "." in target:
        return target
    return f"{default_namespace}.{target}"


def normalize_relation_hint(
    source_entity: str,
    prop_name: str,
    hint: Any,
    *,
    namespace: Optional[str] = None,
    prop_required: bool = False,
) -> SemanticRelationSpec:
    """Normalize a property-level ``x-goliath-relation`` hint into a ``SemanticRelationSpec``."""
    src_ns = namespace or (source_entity.split(".", 1)[0] if "." in source_entity else "core")
    if isinstance(hint, str):
        target_entity = _qualify_entity(hint, src_ns)
        code = _default_relation_code_from_prop(prop_name, target_entity)
        cardinality = "many_to_one"
        min_card, max_card = _default_cardinality_bounds(cardinality, required=prop_required)
        return SemanticRelationSpec(
            namespace=src_ns,
            source_entity=source_entity,
            target_entity=target_entity,
            code=code,
            display_name=_display_from_code(code),
            description="",
            inverse_code=None,
            cardinality=cardinality,
            min_card=min_card,
            max_card=max_card,
            is_hierarchical=False,
            source_attribute_code=prop_name,
            target_attribute_code=prop_name,
            navigation_role="parent" if prop_name.endswith("_id") else "related",
            allowed_transitions=(),
            meta_link_name=None,
        )

    if not isinstance(hint, Mapping):
        raise ValueError(f"unsupported x-goliath-relation hint on {source_entity}.{prop_name}: {hint!r}")

    raw_target = hint.get("target_entity") or hint.get("target") or hint.get("entity")
    if not isinstance(raw_target, str) or not raw_target.strip():
        raise ValueError(f"x-goliath-relation on {source_entity}.{prop_name} requires a target entity")
    target_entity = _qualify_entity(raw_target, src_ns)

    raw_code = hint.get("code") or hint.get("name")
    code = (
        _snake_ident(raw_code)
        if isinstance(raw_code, str) and raw_code.strip()
        else _default_relation_code_from_prop(prop_name, target_entity)
    )
    if not _IDENT_RE.match(code):
        raise ValueError(f"invalid relation code {code!r} on {source_entity}.{prop_name}")

    cardinality = str(hint.get("cardinality") or "many_to_one").strip().lower()
    if cardinality not in RELATION_CARDINALITIES:
        raise ValueError(f"invalid relation cardinality {cardinality!r} on {source_entity}.{code}")

    default_min, default_max = _default_cardinality_bounds(cardinality, required=prop_required)
    raw_min = hint.get("min_card")
    min_card = int(raw_min) if raw_min is not None else default_min
    raw_max = hint.get("max_card")
    max_card: Optional[int] = int(raw_max) if raw_max is not None else default_max

    raw_inverse = hint.get("inverse_code") or hint.get("inverse")
    inverse_code = (
        _snake_ident(raw_inverse)
        if isinstance(raw_inverse, str) and raw_inverse.strip()
        else None
    )

    is_hierarchical = bool(hint.get("is_hierarchical", False))
    default_nav = "child" if is_hierarchical else ("parent" if cardinality == "many_to_one" else "related")
    navigation_role = str(hint.get("navigation_role") or default_nav).strip().lower()
    if navigation_role not in RELATION_NAVIGATION_ROLES:
        raise ValueError(f"invalid navigation_role {navigation_role!r} on {source_entity}.{code}")

    raw_src_attr = hint.get("source_attribute_code") or hint.get("source_attribute")
    source_attr = (
        raw_src_attr.strip()
        if isinstance(raw_src_attr, str) and raw_src_attr.strip()
        else (prop_name or None)
    )
    raw_tgt_attr = hint.get("target_attribute_code") or hint.get("target_attribute")
    target_attr = (
        raw_tgt_attr.strip()
        if isinstance(raw_tgt_attr, str) and raw_tgt_attr.strip()
        else source_attr
    )

    raw_transitions = hint.get("allowed_transitions") or ()
    transitions: tuple[str, ...] = tuple(
        item.strip() for item in raw_transitions if isinstance(item, str) and item.strip()
    )

    raw_meta_link = hint.get("meta_link_name")
    meta_link_name = (
        raw_meta_link.strip()
        if isinstance(raw_meta_link, str) and raw_meta_link.strip()
        else None
    )

    raw_ns = hint.get("namespace")
    rel_ns = raw_ns.strip() if isinstance(raw_ns, str) and raw_ns.strip() else src_ns

    raw_display = hint.get("display_name")
    display_name = (
        raw_display.strip()
        if isinstance(raw_display, str) and raw_display.strip()
        else _display_from_code(code)
    )

    return SemanticRelationSpec(
        namespace=rel_ns,
        source_entity=source_entity,
        target_entity=target_entity,
        code=code,
        display_name=display_name,
        description=str(hint.get("description") or ""),
        inverse_code=inverse_code,
        cardinality=cardinality,
        min_card=min_card,
        max_card=max_card,
        is_hierarchical=is_hierarchical,
        source_attribute_code=source_attr,
        target_attribute_code=target_attr,
        navigation_role=navigation_role,
        allowed_transitions=transitions,
        meta_link_name=meta_link_name,
    )


def normalize_relation_hints(
    source_entity: str,
    row_schema: Mapping[str, Any],
    *,
    namespace: Optional[str] = None,
) -> list[SemanticRelationSpec]:
    """Extract and normalize ``x-goliath-relation`` hints from an entity JSON Schema."""
    results: list[SemanticRelationSpec] = []
    seen_codes: set[str] = set()

    required_fields = {
        k for k in row_schema.get("required", ()) if isinstance(k, str)
    }
    properties = row_schema.get("properties")
    if isinstance(properties, Mapping):
        for prop_name in sorted(properties.keys()):
            prop_schema = properties[prop_name]
            if not isinstance(prop_schema, Mapping):
                continue
            hint = prop_schema.get(RELATION_HINT_KEY)
            if hint is None:
                continue
            rel = normalize_relation_hint(
                source_entity,
                str(prop_name),
                hint,
                namespace=namespace,
                prop_required=str(prop_name) in required_fields,
            )
            if rel.code not in seen_codes:
                seen_codes.add(rel.code)
                results.append(rel)

    top_hints = row_schema.get(RELATIONS_HINT_KEY)
    if isinstance(top_hints, Sequence) and not isinstance(top_hints, (str, bytes)):
        for item in top_hints:
            if not isinstance(item, Mapping):
                continue
            prop_name = str(item.get("source_attribute_code") or item.get("source_attribute") or "")
            rel = normalize_relation_hint(
                source_entity,
                prop_name,
                item,
                namespace=namespace,
                prop_required=bool(prop_name and prop_name in required_fields),
            )
            if rel.code not in seen_codes:
                seen_codes.add(rel.code)
                results.append(rel)

    return results
