"""Deterministic catalog-driven Exograph (.exo + Deno/TS) generator.

Generates Exograph schema (``src/index.exo``) and Deno runtime module
(``src/semantic.ts``) from one or more exported semantic catalog JSON files
(for example ``schemas/semantic/catalog.json`` or a child app's exported
catalog).

Security & HIPAA invariants preserved in generated output:
- Every runtime query and mutation requires a non-empty JWT ``session_token``
  via ``@access(PortalAuthContext.session_token != "")`` and forwards that
  token to ``portal.sp_*`` PostgreSQL procedures (preserving RLS, tenant
  scoping, active-role checks, God Architect checks, and audit logging).
- Attributes marked ``sensitivity == "restricted"`` (G1) are annotated with
  ``@access(false)`` on Exograph entity DTOs, scrubbed from all runtime query
  responses, and rejected from plaintext Exograph mutations so ciphertext is
  never leaked and step-up/vault encryption boundaries cannot be bypassed.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence

_TOKEN_SPLIT_RE = re.compile(r"[^A-Za-z0-9]+")


@dataclass(frozen=True)
class GeneratedField:
    source_name: str
    graphql_name: str
    exo_type: str
    nullable: bool
    sensitivity: str


@dataclass(frozen=True)
class GeneratedRelationField:
    relation_key: str
    code: str
    graphql_name: str
    source_entity: str
    target_entity: str
    target_type_name: str
    cardinality: str
    is_many: bool
    source_attribute_code: Optional[str]
    target_attribute_code: Optional[str]
    navigation_role: str
    is_hierarchical: bool
    query_name: Optional[str]
    target_request_code: Optional[str]
    target_request_version: Optional[str]
    target_filter_param: Optional[str]


@dataclass(frozen=True)
class GeneratedEntity:
    entity_key: str
    namespace: str
    code: str
    display_name: str
    type_name: str
    meta_class_name: Optional[str]
    fields: tuple[GeneratedField, ...]
    relations: tuple[GeneratedRelationField, ...]
    restricted_fields: tuple[str, ...]


@dataclass(frozen=True)
class GeneratedRequest:
    request_code: str
    version: str
    namespace: str
    entity_key: str
    entity_type_name: str
    query_name: str
    param_names: tuple[str, ...]


def _pascal_case(raw: str) -> str:
    parts = [p for p in _TOKEN_SPLIT_RE.split(raw) if p]
    if not parts:
        return "Item"
    return "".join(p[:1].upper() + p[1:] for p in parts)


def _camel_case(raw: str) -> str:
    pascal = _pascal_case(raw)
    return pascal[:1].lower() + pascal[1:]


def _entity_type_name(namespace: str, code: str) -> str:
    return f"{_pascal_case(namespace)}{_pascal_case(code)}Entity"


def _resolve_json_type(prop_schema: Mapping[str, Any]) -> tuple[str, bool]:
    """Map a JSON Schema property dict to ``(exo_type, nullable)``."""
    nullable = False
    base: Mapping[str, Any] = prop_schema
    any_of = prop_schema.get("anyOf")
    if isinstance(any_of, list) and any_of:
        non_null = [
            item for item in any_of if isinstance(item, Mapping) and item.get("type") != "null"
        ]
        if len(non_null) < len(any_of):
            nullable = True
        if non_null:
            base = non_null[0]

    raw_type = base.get("type")
    if isinstance(raw_type, list):
        if "null" in raw_type:
            nullable = True
        non_null_types = [t for t in raw_type if t != "null"]
        raw_type = non_null_types[0] if non_null_types else "string"

    return _exo_type_from_json_type(str(raw_type or "string")), nullable


def _exo_type_from_json_type(json_type: str) -> str:
    normalized = json_type.strip().lower()
    if normalized == "integer":
        return "Int"
    if normalized == "number":
        return "Float"
    if normalized == "boolean":
        return "Boolean"
    if normalized == "string":
        return "String"
    if normalized in ("object", "array"):
        return "Json"
    return "Json"


def merge_catalog_documents(catalogs: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    """Merge one or more exported semantic catalog JSON dicts deterministically."""
    merged_entities: dict[str, Any] = {}
    merged_relations: dict[str, Any] = {}
    merged_requests: dict[str, Any] = {}

    for doc in catalogs:
        entities = doc.get("entities")
        if isinstance(entities, Mapping):
            for key, value in entities.items():
                if isinstance(value, Mapping):
                    merged_entities[str(key)] = dict(value)
        relations = doc.get("relations")
        if isinstance(relations, Mapping):
            for key, value in relations.items():
                if isinstance(value, Mapping):
                    merged_relations[str(key)] = dict(value)
        requests = doc.get("requests")
        if isinstance(requests, Mapping):
            for key, value in requests.items():
                if isinstance(value, Mapping):
                    merged_requests[str(key)] = dict(value)

    return {
        "entities": dict(sorted(merged_entities.items())),
        "relations": dict(sorted(merged_relations.items())),
        "requests": dict(sorted(merged_requests.items())),
    }


def _find_target_request_for_relation(
    rel: Mapping[str, Any],
    requests_by_entity: Mapping[str, list[Mapping[str, Any]]],
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Find a registered semantic request on the target entity that can resolve this relation."""
    target_entity = str(rel.get("target_entity") or "")
    candidates = requests_by_entity.get(target_entity, [])
    if not candidates:
        return None, None, None

    target_attr = rel.get("target_attribute_code")
    target_attr_str = target_attr.strip() if isinstance(target_attr, str) and target_attr.strip() else None

    for req in candidates:
        params_schema = req.get("params_schema")
        props = params_schema.get("properties") if isinstance(params_schema, Mapping) else None
        if not isinstance(props, Mapping):
            continue
        if target_attr_str and target_attr_str in props:
            return str(req["request_code"]), str(req.get("version") or "1"), target_attr_str
        # Also match conventional `<entity_code>_id` parameter when target_attr is `id`.
        if target_attr_str == "id":
            target_code = target_entity.split(".", 1)[1] if "." in target_entity else target_entity
            alt = f"{target_code}_id"
            if alt in props:
                return str(req["request_code"]), str(req.get("version") or "1"), alt

    # Fall back to the first request on the target entity (client-side join filter in semantic.ts).
    first = candidates[0]
    return str(first["request_code"]), str(first.get("version") or "1"), None


def _build_ir(catalog: Mapping[str, Any]) -> tuple[
    tuple[GeneratedEntity, ...],
    tuple[GeneratedRequest, ...],
    tuple[GeneratedRelationField, ...],
]:
    raw_entities = catalog.get("entities") or {}
    raw_relations = catalog.get("relations") or {}
    raw_requests = catalog.get("requests") or {}

    if not isinstance(raw_entities, Mapping):
        raise ValueError("catalog 'entities' must be a JSON object")
    if not isinstance(raw_relations, Mapping):
        raise ValueError("catalog 'relations' must be a JSON object")
    if not isinstance(raw_requests, Mapping):
        raise ValueError("catalog 'requests' must be a JSON object")

    entity_types: dict[str, str] = {}
    for entity_key in sorted(raw_entities.keys()):
        ent = raw_entities[entity_key]
        if not isinstance(ent, Mapping):
            continue
        ns = str(ent.get("namespace") or entity_key.split(".", 1)[0])
        code = str(ent.get("code") or (entity_key.split(".", 1)[1] if "." in entity_key else entity_key))
        entity_types[str(entity_key)] = _entity_type_name(ns, code)

    requests_by_entity: dict[str, list[Mapping[str, Any]]] = {}
    generated_requests: list[GeneratedRequest] = []
    seen_query_names: set[str] = {
        "runSemanticRequest",
        "semanticCatalog",
        "semanticRelations",
        "traverseSemanticRelation",
    }

    for req_code in sorted(raw_requests.keys()):
        req = raw_requests[req_code]
        if not isinstance(req, Mapping):
            continue
        ns = str(req.get("namespace") or req_code.split(".", 1)[0])
        entity_code = str(req.get("entity_code") or "")
        entity_key = f"{ns}.{entity_code}" if "." not in entity_code else entity_code
        if entity_key not in entity_types:
            # Fallback match by bare code across namespaces.
            matched = [k for k in entity_types if k.endswith(f".{entity_code}")]
            if not matched:
                raise ValueError(f"request {req_code!r} references unknown entity {entity_key!r}")
            entity_key = matched[0]
        requests_by_entity.setdefault(entity_key, []).append(req)

        query_name = _camel_case(req_code)
        if query_name in seen_query_names:
            query_name = f"{query_name}Query"
        seen_query_names.add(query_name)

        params_schema = req.get("params_schema")
        props = params_schema.get("properties") if isinstance(params_schema, Mapping) else {}
        param_names = tuple(sorted(str(k) for k in props.keys())) if isinstance(props, Mapping) else ()

        generated_requests.append(
            GeneratedRequest(
                request_code=str(req.get("request_code") or req_code),
                version=str(req.get("version") or "1"),
                namespace=ns,
                entity_key=entity_key,
                entity_type_name=entity_types[entity_key],
                query_name=query_name,
                param_names=param_names,
            )
        )

    # First pass: collect entity fields so relation field names avoid collisions.
    entity_fields_map: dict[str, tuple[GeneratedField, ...]] = {}
    entity_restricted_map: dict[str, tuple[str, ...]] = {}

    for entity_key in sorted(raw_entities.keys()):
        ent = raw_entities[entity_key]
        if not isinstance(ent, Mapping):
            continue
        row_schema = ent.get("row_schema")
        schema_props = row_schema.get("properties") if isinstance(row_schema, Mapping) else None
        raw_required = row_schema.get("required") if isinstance(row_schema, Mapping) else None
        required_props = (
            {x for x in raw_required if isinstance(x, str)}
            if isinstance(raw_required, list)
            else set()
        )

        fields_by_source: dict[str, GeneratedField] = {}
        restricted: list[str] = []

        # Registered semantic attributes first (carry explicit sensitivity metadata).
        raw_attrs = ent.get("attributes") or []
        if isinstance(raw_attrs, list):
            for attr in raw_attrs:
                if not isinstance(attr, Mapping) or not isinstance(attr.get("code"), str):
                    continue
                src_name = attr["code"]
                prop_schema = (
                    schema_props.get(src_name)
                    if isinstance(schema_props, Mapping) and isinstance(schema_props.get(src_name), Mapping)
                    else None
                )
                if prop_schema is not None:
                    exo_type, nullable = _resolve_json_type(prop_schema)
                    if src_name not in required_props:
                        nullable = True
                else:
                    exo_type = _exo_type_from_json_type(str(attr.get("json_type") or "string"))
                    nullable = src_name not in required_props
                sensitivity = str(attr.get("sensitivity") or "none").strip().lower()
                if sensitivity == "none" and prop_schema is not None:
                    hinted = prop_schema.get("x-goliath-sensitivity")
                    if isinstance(hinted, str) and hinted.strip():
                        sensitivity = hinted.strip().lower()
                if sensitivity == "restricted":
                    restricted.append(src_name)
                    nullable = True
                fields_by_source[src_name] = GeneratedField(
                    source_name=src_name,
                    graphql_name=_camel_case(src_name),
                    exo_type=exo_type,
                    nullable=nullable,
                    sensitivity=sensitivity,
                )

        # Include remaining properties from row_schema so typed queries return complete rows.
        if isinstance(schema_props, Mapping):
            for src_name in sorted(schema_props.keys()):
                if src_name in fields_by_source:
                    continue
                prop_schema = schema_props[src_name]
                if not isinstance(prop_schema, Mapping):
                    continue
                exo_type, nullable = _resolve_json_type(prop_schema)
                if src_name not in required_props:
                    nullable = True
                sensitivity = "none"
                hinted = prop_schema.get("x-goliath-sensitivity")
                if isinstance(hinted, str) and hinted.strip():
                    sensitivity = hinted.strip().lower()
                if sensitivity == "restricted":
                    restricted.append(src_name)
                    nullable = True
                fields_by_source[src_name] = GeneratedField(
                    source_name=src_name,
                    graphql_name=_camel_case(src_name),
                    exo_type=exo_type,
                    nullable=nullable,
                    sensitivity=sensitivity,
                )

        if not fields_by_source:
            # Ensure valid Exograph type even for Meta-backed entities whose row_schema is a $ref.
            fields_by_source["obj_id"] = GeneratedField(
                source_name="obj_id",
                graphql_name="objId",
                exo_type="Int",
                nullable=True,
                sensitivity="none",
            )
            fields_by_source["document"] = GeneratedField(
                source_name="document",
                graphql_name="document",
                exo_type="Json",
                nullable=True,
                sensitivity="none",
            )

        entity_fields_map[str(entity_key)] = tuple(
            fields_by_source[k] for k in sorted(fields_by_source.keys())
        )
        entity_restricted_map[str(entity_key)] = tuple(sorted(set(restricted)))

    # Second pass: collect relation fields per source entity and traversal queries.
    relations_by_source: dict[str, list[GeneratedRelationField]] = {}
    all_relations: list[GeneratedRelationField] = []

    for rel_key in sorted(raw_relations.keys()):
        rel = raw_relations[rel_key]
        if not isinstance(rel, Mapping):
            continue
        src_key = str(rel.get("source_entity") or "")
        tgt_key = str(rel.get("target_entity") or "")
        if src_key not in entity_types or tgt_key not in entity_types:
            raise ValueError(
                f"relation {rel_key!r} references unknown entity ({src_key!r} -> {tgt_key!r})"
            )
        code = str(rel.get("code") or "")
        cardinality = str(rel.get("cardinality") or "many_to_one").strip().lower()
        is_many = cardinality in ("one_to_many", "many_to_many")

        existing_gql_names = {f.graphql_name for f in entity_fields_map.get(src_key, ())}
        gql_name = _camel_case(code)
        if gql_name in existing_gql_names:
            gql_name = f"{gql_name}Rel"

        tgt_req_code, tgt_req_ver, tgt_filter_param = _find_target_request_for_relation(
            rel, requests_by_entity
        )
        query_name: Optional[str] = None
        if tgt_req_code is not None:
            candidate_q = _camel_case(f"{src_key}_{code}")
            if candidate_q in seen_query_names:
                candidate_q = f"{candidate_q}Relation"
            seen_query_names.add(candidate_q)
            query_name = candidate_q

        raw_src_attr = rel.get("source_attribute_code")
        raw_tgt_attr = rel.get("target_attribute_code")
        gen_rel = GeneratedRelationField(
            relation_key=str(rel_key),
            code=code,
            graphql_name=gql_name,
            source_entity=src_key,
            target_entity=tgt_key,
            target_type_name=entity_types[tgt_key],
            cardinality=cardinality,
            is_many=is_many,
            source_attribute_code=raw_src_attr if isinstance(raw_src_attr, str) and raw_src_attr else None,
            target_attribute_code=raw_tgt_attr if isinstance(raw_tgt_attr, str) and raw_tgt_attr else None,
            navigation_role=str(rel.get("navigation_role") or "related"),
            is_hierarchical=bool(rel.get("is_hierarchical", False)),
            query_name=query_name,
            target_request_code=tgt_req_code,
            target_request_version=tgt_req_ver,
            target_filter_param=tgt_filter_param,
        )
        relations_by_source.setdefault(src_key, []).append(gen_rel)
        all_relations.append(gen_rel)

    generated_entities: list[GeneratedEntity] = []
    for entity_key in sorted(raw_entities.keys()):
        ent = raw_entities[entity_key]
        if not isinstance(ent, Mapping):
            continue
        ns = str(ent.get("namespace") or entity_key.split(".", 1)[0])
        code = str(ent.get("code") or (entity_key.split(".", 1)[1] if "." in entity_key else entity_key))
        raw_meta = ent.get("meta_class_name")
        meta_class_name = raw_meta.strip() if isinstance(raw_meta, str) and raw_meta.strip() else None
        generated_entities.append(
            GeneratedEntity(
                entity_key=str(entity_key),
                namespace=ns,
                code=code,
                display_name=str(ent.get("display_name") or code),
                type_name=entity_types[str(entity_key)],
                meta_class_name=meta_class_name,
                fields=entity_fields_map[str(entity_key)],
                relations=tuple(relations_by_source.get(str(entity_key), [])),
                restricted_fields=entity_restricted_map[str(entity_key)],
            )
        )

    return tuple(generated_entities), tuple(generated_requests), tuple(all_relations)


def render_index_exo(catalog: Mapping[str, Any]) -> str:
    """Render deterministic ``src/index.exo`` from a merged semantic catalog."""
    entities, requests, relations = _build_ir(catalog)
    lines: list[str] = [
        "// Generated by goliath-exograph-gen. Do not edit by hand.",
        "// Regenerate with: goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo",
        "",
        "context PortalAuthContext {",
        "  @jwt session_token: String",
        "}",
        "",
        '@postgres(schema="portal", managed=false)',
        "module GoliathPortalRegistry {",
        "  @access(query=true, mutation=false)",
        "  type SemanticNamespace {",
        "    @pk code: String",
        '    @column("display_name") displayName: String',
        '    @column("owner_app") ownerApp: String',
        '    @column("created_at_utc") createdAtUtc: Instant',
        "  }",
        "",
        "  @access(query=true, mutation=false)",
        "  type SemanticEntity {",
        "    @pk id: Int",
        "    namespace: String",
        "    code: String",
        '    @column("display_name") displayName: String',
        "    description: String",
        '    @column("meta_class_id") metaClassId: Int?',
        '    @column("storage_relation") storageRelation: String?',
        '    @column("schema_id") schemaId: String',
        '    @column("schema_version") schemaVersion: String',
        '    @column("content_hash") contentHash: String',
        '    @column("created_at_utc") createdAtUtc: Instant',
        "  }",
        "",
        "  @access(query=true, mutation=false)",
        "  type SemanticAttribute {",
        "    @pk id: Int",
        '    @column("entity_id") entityId: Int',
        "    code: String",
        '    @column("column_name") columnName: String',
        '    @column("json_type") jsonType: String',
        "    role: String",
        '    @column("filterable_ops") filterableOps: Vector<String>',
        "    sensitivity: String",
        "  }",
        "",
        "  @access(query=true, mutation=false)",
        "  type SemanticRelation {",
        "    @pk id: Int",
        "    namespace: String",
        '    @column("source_entity_id") sourceEntityId: Int',
        '    @column("target_entity_id") targetEntityId: Int',
        "    code: String",
        '    @column("display_name") displayName: String',
        "    description: String",
        '    @column("inverse_code") inverseCode: String?',
        "    cardinality: String",
        '    @column("min_card") minCard: Int',
        '    @column("max_card") maxCard: Int?',
        '    @column("is_hierarchical") isHierarchical: Boolean',
        '    @column("source_attribute_code") sourceAttributeCode: String?',
        '    @column("target_attribute_code") targetAttributeCode: String?',
        '    @column("navigation_role") navigationRole: String',
        '    @column("allowed_transitions") allowedTransitions: Vector<String>',
        '    @column("meta_link_id") metaLinkId: Int?',
        '    @column("content_hash") contentHash: String',
        '    @column("created_at_utc") createdAtUtc: Instant',
        "  }",
        "",
        "  @access(query=true, mutation=false)",
        "  type SemanticRequest {",
        "    @pk id: Int",
        '    @column("request_code") requestCode: String',
        "    version: String",
        "    namespace: String",
        '    @column("base_namespace") baseNamespace: String?',
        '    @column("entity_id") entityId: Int',
        '    @column("target_kind") targetKind: String',
        '    @column("target_name") targetName: String',
        '    @column("required_permission") requiredPermission: String?',
        '    @column("max_rows") maxRows: Int',
        '    @column("created_at_utc") createdAtUtc: Instant',
        "  }",
        "}",
        "",
        '@deno("semantic.ts")',
        "module SemanticRuntime {",
        "  type SemanticCatalogEntry {",
        "    requestCode: String",
        "    version: String",
        "    namespace: String",
        "    entityCode: String",
        "    displayName: String",
        "    description: String",
        "    maxRows: Int",
        "    requiredPermission: String?",
        "  }",
        "",
        "  type SemanticRelationEdge {",
        "    id: Int",
        "    namespace: String",
        "    sourceEntityId: Int",
        "    sourceNamespace: String",
        "    sourceEntityCode: String",
        "    targetEntityId: Int",
        "    targetNamespace: String",
        "    targetEntityCode: String",
        "    code: String",
        "    displayName: String",
        "    description: String",
        "    inverseCode: String?",
        "    cardinality: String",
        "    minCard: Int",
        "    maxCard: Int?",
        "    isHierarchical: Boolean",
        "    sourceAttributeCode: String?",
        "    targetAttributeCode: String?",
        "    navigationRole: String",
        "    allowedTransitions: Vector<String>",
        "    metaLinkId: Int?",
        "  }",
        "",
        "  type MetaMutationResult {",
        "    objId: Int",
        "    className: String",
        "    operation: String",
        "  }",
    ]

    # Per-entity DTO types with G1 restricted field guards and relation traversal fields.
    for ent in entities:
        lines.append("")
        lines.append(f"  type {ent.type_name} {{")
        for fld in ent.fields:
            opt = "?" if fld.nullable else ""
            if fld.sensitivity == "restricted":
                lines.append(f"    @access(false) {fld.graphql_name}: {fld.exo_type}{opt}")
            else:
                lines.append(f"    {fld.graphql_name}: {fld.exo_type}{opt}")
        for rel in ent.relations:
            rel_type = f"Vector<{rel.target_type_name}>?" if rel.is_many else f"{rel.target_type_name}?"
            lines.append(f"    {rel.graphql_name}: {rel_type}")
        lines.append("  }")

    # Compatibility + generic session-scoped runtime operations.
    lines.extend(
        [
            "",
            '  @access(PortalAuthContext.session_token != "")',
            "  query runSemanticRequest(",
            "    requestCode: String,",
            "    params: Json,",
            "    version: String,",
            "    @inject auth: PortalAuthContext",
            "  ): Json",
            "",
            '  @access(PortalAuthContext.session_token != "")',
            "  query semanticCatalog(",
            "    @inject auth: PortalAuthContext",
            "  ): Vector<SemanticCatalogEntry>",
            "",
            '  @access(PortalAuthContext.session_token != "")',
            "  query semanticRelations(",
            "    entityId: Int?,",
            "    @inject auth: PortalAuthContext",
            "  ): Vector<SemanticRelationEdge>",
            "",
            '  @access(PortalAuthContext.session_token != "")',
            "  query traverseSemanticRelation(",
            "    sourceEntity: String,",
            "    relationCode: String,",
            "    sourceRecord: Json,",
            "    limit: Int?,",
            "    @inject auth: PortalAuthContext",
            "  ): Json",
            "",
            '  @access(PortalAuthContext.session_token != "")',
            "  mutation saveMetaEntityObject(",
            "    className: String,",
            "    objId: Int?,",
            "    document: Json,",
            "    @inject auth: PortalAuthContext",
            "  ): MetaMutationResult",
        ]
    )

    # Per-request typed queries.
    for req in requests:
        lines.extend(
            [
                "",
                '  @access(PortalAuthContext.session_token != "")',
                f"  query {req.query_name}(",
                "    params: Json?,",
                "    @inject auth: PortalAuthContext",
                f"  ): Vector<{req.entity_type_name}>",
            ]
        )

    # Per-relation typed traversal queries.
    for rel in relations:
        if rel.query_name is None:
            continue
        ret_type = f"Vector<{rel.target_type_name}>" if rel.is_many else f"{rel.target_type_name}?"
        lines.extend(
            [
                "",
                '  @access(PortalAuthContext.session_token != "")',
                f"  query {rel.query_name}(",
                "    sourceValue: Json,",
                "    limit: Int?,",
                "    @inject auth: PortalAuthContext",
                f"  ): {ret_type}",
            ]
        )

    # Per-Meta-backed entity create/update mutations.
    for ent in entities:
        if ent.meta_class_name is None:
            continue
        base = _pascal_case(f"{ent.namespace}_{ent.code}")
        lines.extend(
            [
                "",
                '  @access(PortalAuthContext.session_token != "")',
                f"  mutation create{base}(",
                "    document: Json,",
                "    @inject auth: PortalAuthContext",
                "  ): MetaMutationResult",
                "",
                '  @access(PortalAuthContext.session_token != "")',
                f"  mutation update{base}(",
                "    objId: Int,",
                "    document: Json,",
                "    @inject auth: PortalAuthContext",
                "  ): MetaMutationResult",
            ]
        )

    lines.append("}")
    lines.append("")
    return "\n".join(lines)


def render_semantic_ts(catalog: Mapping[str, Any]) -> str:
    """Render deterministic ``src/semantic.ts`` Deno runtime from a merged semantic catalog."""
    entities, requests, relations = _build_ir(catalog)

    restricted_by_entity: dict[str, list[str]] = {
        ent.entity_key: list(ent.restricted_fields)
        for ent in entities
        if ent.restricted_fields
    }
    restricted_by_class: dict[str, list[str]] = {
        ent.meta_class_name: list(ent.restricted_fields)
        for ent in entities
        if ent.meta_class_name and ent.restricted_fields
    }
    field_map_by_entity: dict[str, dict[str, str]] = {
        ent.entity_key: {
            fld.source_name: fld.graphql_name
            for fld in ent.fields
            if fld.sensitivity != "restricted"
        }
        for ent in entities
    }
    request_entity_map: dict[str, str] = {
        req.request_code: req.entity_key for req in requests
    }
    relation_dispatch: dict[str, dict[str, Any]] = {
        f"{rel.source_entity}.{rel.code}": {
            "sourceEntity": rel.source_entity,
            "targetEntity": rel.target_entity,
            "code": rel.code,
            "cardinality": rel.cardinality,
            "isMany": rel.is_many,
            "sourceAttributeCode": rel.source_attribute_code,
            "targetAttributeCode": rel.target_attribute_code,
            "targetRequestCode": rel.target_request_code,
            "targetRequestVersion": rel.target_request_version or "1",
            "targetFilterParam": rel.target_filter_param,
        }
        for rel in relations
    }

    lines: list[str] = [
        "// Generated by goliath-exograph-gen. Do not edit by hand.",
        "// Regenerate with: goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo",
        "",
        'import postgres from "npm:postgres@3.4.5";',
        "",
        'import type { PortalAuthContext } from "./exograph";',
        "",
        "type SemanticRow = { result: unknown };",
        "",
        "interface SemanticCatalogSqlRow {",
        "  request_code: string;",
        "  version: string;",
        "  namespace: string;",
        "  entity_code: string;",
        "  display_name: string;",
        "  description: string;",
        "  max_rows: number;",
        "  required_permission: string | null;",
        "}",
        "",
        "interface SemanticRelationSqlRow {",
        "  id: number;",
        "  namespace: string;",
        "  source_entity_id: number;",
        "  source_namespace: string;",
        "  source_entity_code: string;",
        "  target_entity_id: number;",
        "  target_namespace: string;",
        "  target_entity_code: string;",
        "  code: string;",
        "  display_name: string;",
        "  description: string;",
        "  inverse_code: string | null;",
        "  cardinality: string;",
        "  min_card: number;",
        "  max_card: number | null;",
        "  is_hierarchical: boolean;",
        "  source_attribute_code: string | null;",
        "  target_attribute_code: string | null;",
        "  navigation_role: string;",
        "  allowed_transitions: string[];",
        "  meta_link_id: number | null;",
        "}",
        "",
        "interface RelationDispatchSpec {",
        "  sourceEntity: string;",
        "  targetEntity: string;",
        "  code: string;",
        "  cardinality: string;",
        "  isMany: boolean;",
        "  sourceAttributeCode: string | null;",
        "  targetAttributeCode: string | null;",
        "  targetRequestCode: string | null;",
        "  targetRequestVersion: string;",
        "  targetFilterParam: string | null;",
        "}",
        "",
        "const RESTRICTED_FIELDS_BY_ENTITY: Record<string, readonly string[]> = "
        + json.dumps(restricted_by_entity, indent=2, sort_keys=True)
        + ";",
        "",
        "const RESTRICTED_FIELDS_BY_CLASS: Record<string, readonly string[]> = "
        + json.dumps(restricted_by_class, indent=2, sort_keys=True)
        + ";",
        "",
        "const ENTITY_FIELD_MAP: Record<string, Record<string, string>> = "
        + json.dumps(field_map_by_entity, indent=2, sort_keys=True)
        + ";",
        "",
        "const REQUEST_ENTITY_MAP: Record<string, string> = "
        + json.dumps(request_entity_map, indent=2, sort_keys=True)
        + ";",
        "",
        "const RELATION_DISPATCH: Record<string, RelationDispatchSpec> = "
        + json.dumps(relation_dispatch, indent=2, sort_keys=True)
        + ";",
        "",
        "function requireSessionToken(auth: PortalAuthContext): string {",
        "  const sessionToken = auth.session_token?.trim();",
        "  if (!sessionToken) {",
        '    throw new Error("GS401: missing session_token in JWT context");',
        "  }",
        "  return sessionToken;",
        "}",
        "",
        "function requirePostgresUrl(): string {",
        '  const url = Deno.env.get("EXO_POSTGRES_URL");',
        "  if (!url) {",
        '    throw new Error("EXO_POSTGRES_URL is required");',
        "  }",
        "  return url;",
        "}",
        "",
        "async function withSql<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {",
        "  const sql = postgres(requirePostgresUrl(), { max: 1, prepare: false });",
        "  try {",
        "    return await fn(sql);",
        "  } finally {",
        "    await sql.end({ timeout: 5 });",
        "  }",
        "}",
        "",
        "function stripRestrictedFromRow(entityKey: string | undefined, row: unknown): unknown {",
        '  if (!entityKey || row === null || typeof row !== "object" || Array.isArray(row)) {',
        "    return row;",
        "  }",
        "  const blocked = RESTRICTED_FIELDS_BY_ENTITY[entityKey];",
        "  if (!blocked || blocked.length === 0) {",
        "    return row;",
        "  }",
        "  const blockedSet = new Set(blocked);",
        "  const cleaned: Record<string, unknown> = {};",
        "  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {",
        "    if (!blockedSet.has(k)) {",
        "      cleaned[k] = v;",
        "    }",
        "  }",
        "  return cleaned;",
        "}",
        "",
        "function projectEntityRow(entityKey: string, row: unknown): Record<string, unknown> {",
        "  const scrubbed = stripRestrictedFromRow(entityKey, row);",
        '  if (scrubbed === null || typeof scrubbed !== "object" || Array.isArray(scrubbed)) {',
        "    return {};",
        "  }",
        "  const mapping = ENTITY_FIELD_MAP[entityKey] ?? {};",
        "  const out: Record<string, unknown> = {};",
        "  const rec = scrubbed as Record<string, unknown>;",
        "  for (const [sourceKey, gqlKey] of Object.entries(mapping)) {",
        "    if (sourceKey in rec) {",
        "      out[gqlKey] = rec[sourceKey];",
        "    } else if (gqlKey in rec) {",
        "      out[gqlKey] = rec[gqlKey];",
        "    }",
        "  }",
        "  return out;",
        "}",
        "",
        "function assertNoRestrictedWrites(",
        "  className: string,",
        "  document: Record<string, unknown>,",
        "): void {",
        "  const blocked = RESTRICTED_FIELDS_BY_CLASS[className];",
        "  if (!blocked || blocked.length === 0) {",
        "    return;",
        "  }",
        "  const blockedSet = new Set(blocked);",
        "  for (const key of Object.keys(document)) {",
        "    if (blockedSet.has(key)) {",
        "      throw new Error(",
        "        `GS403: restricted field '${key}' on '${className}' cannot be mutated through Exograph; use the step-up encrypted API`,",
        "      );",
        "    }",
        "  }",
        "}",
        "",
        "async function executeSemanticRequestRaw(",
        "  requestCode: string,",
        "  params: Record<string, unknown> | null,",
        "  version: string,",
        "  auth: PortalAuthContext,",
        "): Promise<unknown[]> {",
        "  const sessionToken = requireSessionToken(auth);",
        "  const paramsJson = JSON.stringify(params ?? {});",
        '  const versionText = version?.trim() ? version.trim() : "1";',
        "  const entityKey = REQUEST_ENTITY_MAP[requestCode];",
        "  return await withSql(async (sql) => {",
        "    const rows = await sql<SemanticRow[]>`",
        "      SELECT r AS result",
        "      FROM portal.sp_run_semantic_request(",
        "        ${sessionToken},",
        "        ${requestCode},",
        "        ${versionText},",
        "        ${sql.json(JSON.parse(paramsJson) as postgres.JSONValue)},",
        "        NULL::jsonb",
        "      ) AS r",
        "    `;",
        "    return rows.map((row) => stripRestrictedFromRow(entityKey, row.result));",
        "  });",
        "}",
        "",
        "/**",
        " * Dispatch to portal.sp_run_semantic_request using a direct PostgreSQL client.",
        " * Exograph's injected Exograph.executeQuery is GraphQL-only and cannot call stored procedures.",
        " */",
        "export async function runSemanticRequest(",
        "  requestCode: string,",
        "  params: Record<string, unknown> | null,",
        "  version: string,",
        "  auth: PortalAuthContext,",
        "): Promise<unknown> {",
        "  return await executeSemanticRequestRaw(requestCode, params, version, auth);",
        "}",
        "",
        "export async function semanticCatalog(",
        "  auth: PortalAuthContext,",
        "): Promise<Array<Record<string, unknown>>> {",
        "  const sessionToken = requireSessionToken(auth);",
        "  return await withSql(async (sql) => {",
        "    const rows = await sql<SemanticCatalogSqlRow[]>`",
        "      SELECT",
        "        request_code, version, namespace, entity_code,",
        "        display_name, description, max_rows, required_permission",
        "      FROM portal.sp_list_semantic_catalog(${sessionToken})",
        "    `;",
        "    return rows.map((r) => ({",
        "      requestCode: r.request_code,",
        "      version: r.version,",
        "      namespace: r.namespace,",
        "      entityCode: r.entity_code,",
        "      displayName: r.display_name,",
        "      description: r.description,",
        "      maxRows: r.max_rows,",
        "      requiredPermission: r.required_permission,",
        "    }));",
        "  });",
        "}",
        "",
        "export async function semanticRelations(",
        "  entityId: number | null,",
        "  auth: PortalAuthContext,",
        "): Promise<Array<Record<string, unknown>>> {",
        "  const sessionToken = requireSessionToken(auth);",
        "  return await withSql(async (sql) => {",
        "    const rows = await sql<SemanticRelationSqlRow[]>`",
        "      SELECT",
        "        id, namespace, source_entity_id, source_namespace, source_entity_code,",
        "        target_entity_id, target_namespace, target_entity_code, code,",
        "        display_name, description, inverse_code, cardinality, min_card, max_card,",
        "        is_hierarchical, source_attribute_code, target_attribute_code,",
        "        navigation_role, allowed_transitions, meta_link_id",
        "      FROM portal.sp_session_list_semantic_relations(${sessionToken}, ${entityId ?? null})",
        "    `;",
        "    return rows.map((r) => ({",
        "      id: r.id,",
        "      namespace: r.namespace,",
        "      sourceEntityId: r.source_entity_id,",
        "      sourceNamespace: r.source_namespace,",
        "      sourceEntityCode: r.source_entity_code,",
        "      targetEntityId: r.target_entity_id,",
        "      targetNamespace: r.target_namespace,",
        "      targetEntityCode: r.target_entity_code,",
        "      code: r.code,",
        "      displayName: r.display_name,",
        "      description: r.description,",
        "      inverseCode: r.inverse_code,",
        "      cardinality: r.cardinality,",
        "      minCard: r.min_card,",
        "      maxCard: r.max_card,",
        "      isHierarchical: r.is_hierarchical,",
        "      sourceAttributeCode: r.source_attribute_code,",
        "      targetAttributeCode: r.target_attribute_code,",
        "      navigationRole: r.navigation_role,",
        "      allowedTransitions: r.allowed_transitions ?? [],",
        "      metaLinkId: r.meta_link_id,",
        "    }));",
        "  });",
        "}",
        "",
        "async function resolveRelationValue(",
        "  spec: RelationDispatchSpec,",
        "  sourceValue: unknown,",
        "  limit: number | null,",
        "  auth: PortalAuthContext,",
        "): Promise<unknown> {",
        "  if (!spec.targetRequestCode) {",
        "    throw new Error(",
        "      `GS404: relation '${spec.sourceEntity}.${spec.code}' has no registered query on target '${spec.targetEntity}'`,",
        "    );",
        "  }",
        "  if (sourceValue === null || sourceValue === undefined) {",
        "    return spec.isMany ? [] : null;",
        "  }",
        "  const params: Record<string, unknown> = {};",
        "  if (spec.targetFilterParam) {",
        "    params[spec.targetFilterParam] = sourceValue;",
        "  }",
        "  if (limit !== null && limit !== undefined) {",
        "    params.limit = limit;",
        "  }",
        "  const rows = await executeSemanticRequestRaw(",
        "    spec.targetRequestCode,",
        "    params,",
        "    spec.targetRequestVersion,",
        "    auth,",
        "  );",
        "  const filtered = spec.targetFilterParam || !spec.targetAttributeCode",
        "    ? rows",
        "    : rows.filter((row) => {",
        '        if (row === null || typeof row !== "object" || Array.isArray(row)) return false;',
        "        return (row as Record<string, unknown>)[spec.targetAttributeCode!] === sourceValue;",
        "      });",
        "  const projected = filtered.map((row) => projectEntityRow(spec.targetEntity, row));",
        "  return spec.isMany ? projected : (projected[0] ?? null);",
        "}",
        "",
        "export async function traverseSemanticRelation(",
        "  sourceEntity: string,",
        "  relationCode: string,",
        "  sourceRecord: Record<string, unknown> | null,",
        "  limit: number | null,",
        "  auth: PortalAuthContext,",
        "): Promise<unknown> {",
        "  const key = `${sourceEntity}.${relationCode}`;",
        "  const spec = RELATION_DISPATCH[key];",
        "  if (!spec) {",
        "    throw new Error(`GS404: unknown semantic relation '${key}'`);",
        "  }",
        "  const attr = spec.sourceAttributeCode;",
        "  const sourceValue = attr && sourceRecord ? sourceRecord[attr] : null;",
        "  return await resolveRelationValue(spec, sourceValue, limit, auth);",
        "}",
        "",
        "export async function saveMetaEntityObject(",
        "  className: string,",
        "  objId: number | null,",
        "  document: Record<string, unknown> | null,",
        "  auth: PortalAuthContext,",
        "): Promise<{ objId: number; className: string; operation: string }> {",
        "  const sessionToken = requireSessionToken(auth);",
        "  const doc = document ?? {};",
        "  assertNoRestrictedWrites(className, doc);",
        "  const docJson = JSON.stringify(doc);",
        "  return await withSql(async (sql) => {",
        "    if (objId === null || objId === undefined) {",
        "      const rows = await sql<Array<{ obj_id: number }>>`",
        "        SELECT portal.sp_session_meta_obj_insert(",
        "          ${sessionToken},",
        "          ${className},",
        "          ${sql.json(JSON.parse(docJson) as postgres.JSONValue)}",
        "        ) AS obj_id",
        "      `;",
        '      return { objId: rows[0].obj_id, className, operation: "insert" };',
        "    }",
        "    await sql`",
        "      SELECT portal.sp_session_meta_obj_update(",
        "        ${sessionToken},",
        "        ${objId},",
        "        ${sql.json(JSON.parse(docJson) as postgres.JSONValue)}",
        "      )",
        "    `;",
        '    return { objId, className, operation: "update" };',
        "  });",
        "}",
    ]

    # Per-request typed query resolvers.
    for req in requests:
        lines.extend(
            [
                "",
                f"export async function {req.query_name}(",
                "  params: Record<string, unknown> | null,",
                "  auth: PortalAuthContext,",
                "): Promise<Array<Record<string, unknown>>> {",
                "  const rows = await executeSemanticRequestRaw(",
                f"    {json.dumps(req.request_code)},",
                "    params,",
                f"    {json.dumps(req.version)},",
                "    auth,",
                "  );",
                f"  return rows.map((row) => projectEntityRow({json.dumps(req.entity_key)}, row));",
                "}",
            ]
        )

    # Per-relation typed traversal resolvers.
    for rel in relations:
        if rel.query_name is None:
            continue
        rel_dispatch_key = f"{rel.source_entity}.{rel.code}"
        ret_ts = "Array<Record<string, unknown>>" if rel.is_many else "Record<string, unknown> | null"
        lines.extend(
            [
                "",
                f"export async function {rel.query_name}(",
                "  sourceValue: unknown,",
                "  limit: number | null,",
                "  auth: PortalAuthContext,",
                f"): Promise<{ret_ts}> {{",
                f"  const spec = RELATION_DISPATCH[{json.dumps(rel_dispatch_key)}];",
                f"  return (await resolveRelationValue(spec, sourceValue, limit, auth)) as {ret_ts};",
                "}",
            ]
        )

    # Per-Meta-backed entity create/update mutations.
    for ent in entities:
        if ent.meta_class_name is None:
            continue
        base = _pascal_case(f"{ent.namespace}_{ent.code}")
        lines.extend(
            [
                "",
                f"export async function create{base}(",
                "  document: Record<string, unknown> | null,",
                "  auth: PortalAuthContext,",
                "): Promise<{ objId: number; className: string; operation: string }> {",
                f"  return await saveMetaEntityObject({json.dumps(ent.meta_class_name)}, null, document, auth);",
                "}",
                "",
                f"export async function update{base}(",
                "  objId: number,",
                "  document: Record<string, unknown> | null,",
                "  auth: PortalAuthContext,",
                "): Promise<{ objId: number; className: string; operation: string }> {",
                f"  return await saveMetaEntityObject({json.dumps(ent.meta_class_name)}, objId, document, auth);",
                "}",
            ]
        )

    lines.append("")
    return "\n".join(lines)


def generate_exograph_files(catalog: Mapping[str, Any]) -> dict[str, str]:
    """Generate the relative-path -> file-content map for an Exograph project."""
    return {
        "src/index.exo": render_index_exo(catalog),
        "src/semantic.ts": render_semantic_ts(catalog),
    }


def write_or_check_exograph(
    catalog_paths: Sequence[Path],
    out_dir: Path,
    *,
    check: bool = False,
) -> int:
    catalogs: list[dict[str, Any]] = []
    for path in catalog_paths:
        with path.open(encoding="utf-8") as fh:
            loaded = json.load(fh)
        if not isinstance(loaded, dict):
            raise ValueError(f"catalog file {path} must contain a JSON object")
        catalogs.append(loaded)

    merged = merge_catalog_documents(catalogs)
    files = generate_exograph_files(merged)

    if check:
        drifted: list[str] = []
        for rel_path, expected in files.items():
            target = out_dir / rel_path
            if not target.is_file():
                drifted.append(f"missing {target}")
                continue
            actual = target.read_text(encoding="utf-8")
            if actual != expected:
                drifted.append(f"drift in {target}")
        if drifted:
            for item in drifted:
                print(f"exograph generation drift: {item}", file=sys.stderr)
            print(
                "Regenerate with: goliath-exograph-gen --catalog schemas/semantic/catalog.json --out exo",
                file=sys.stderr,
            )
            return 1
        return 0

    for rel_path, content in files.items():
        target = out_dir / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    return 0


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate Exograph (.exo + Deno/TS) modules from semantic catalog JSON",
    )
    parser.add_argument(
        "--catalog",
        action="append",
        metavar="PATH",
        help="Path to semantic catalog JSON (repeatable; defaults to schemas/semantic/catalog.json)",
    )
    parser.add_argument(
        "--out",
        default="exo",
        metavar="DIR",
        help="Target Exograph project directory (default: exo)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify generated files match committed files without writing",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)
    catalog_paths = [Path(p) for p in (args.catalog or ["schemas/semantic/catalog.json"])]
    return write_or_check_exograph(catalog_paths, Path(args.out), check=bool(args.check))


if __name__ == "__main__":
    raise SystemExit(main())
