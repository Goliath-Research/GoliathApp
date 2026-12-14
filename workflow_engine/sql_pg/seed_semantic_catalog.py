#!/usr/bin/env python3
"""Seed portal semantic registry (entities, attributes, relations, requests) from goliath_app.semantic catalog."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from goliath_app.semantic.catalog import SEMANTIC_CATALOG, SEMANTIC_RELATIONS, SEMANTIC_REQUESTS
from goliath_app.semantic.export import (
    _entity_by_code,
    _resolve_attribute_sensitivity,
    _schema_id,
    content_hash_for,
    relation_payload,
    resolve_catalog_relations,
)
from goliath_app.semantic.meta_bridge import (
    meta_class_catalog_type_name,
    meta_class_schema_id,
    meta_class_storage_relation,
)
from goliath_worker.pg_tls import default_sslmode


def _connect():
    import psycopg

    return psycopg.connect(
        host=os.environ["PGHOST"],
        port=os.environ.get("PGPORT", "5432"),
        dbname=os.environ["PGDATABASE"],
        user=os.environ["PGUSER"],
        password=os.environ.get("PGPASSWORD"),
        sslmode=default_sslmode(),
    )


def _meta_class_id(cur, entity) -> int | None:
    """meta_class_id, else the ID of meta_class_name or owner_class_name (None if not seeded yet)."""
    if entity.meta_class_id is not None:
        return entity.meta_class_id
    name = entity.meta_class_name or getattr(entity, "owner_class_name", None)
    if not name:
        return None
    cur.execute('SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = %s', (name,))
    row = cur.fetchone()
    return int(row[0]) if row is not None else None


def _meta_link_id(cur, source_meta_class_id: int | None, target_meta_class_id: int | None, link_name: str | None) -> int | None:
    if not (source_meta_class_id and target_meta_class_id and link_name):
        return None
    cur.execute(
        """
        SELECT "ID" FROM "Meta"."MetaLinks"
        WHERE "ClassID" = %s AND "TargetClassID" = %s AND lower("Name") = lower(%s)
        LIMIT 1
        """,
        (source_meta_class_id, target_meta_class_id, link_name),
    )
    row = cur.fetchone()
    return int(row[0]) if row is not None else None


def seed(conn) -> int:
    count = 0
    entity_ids_by_key: dict[str, int] = {}
    entity_ids_by_code: dict[str, int] = {}
    entity_meta_class_ids: dict[str, int | None] = {}
    entities_docs: dict[str, dict[str, Any]] = {}

    with conn.cursor() as cur:
        for entity in SEMANTIC_CATALOG:
            if entity.meta_class_name:
                row_schema: dict[str, Any] = {
                    "$ref": meta_class_schema_id(entity.meta_class_name),
                    "catalog_type": meta_class_catalog_type_name(entity.meta_class_name),
                }
            else:
                row_schema = entity.row_model.model_json_schema(mode="serialization")

            attrs_payload = [
                {
                    "code": a.code,
                    "column_name": a.column_name,
                    "json_type": a.json_type,
                    "role": a.role,
                    "filterable_ops": list(a.filterable_ops),
                    "sensitivity": _resolve_attribute_sensitivity(a, row_schema),
                }
                for a in entity.attributes
            ]
            entity_hash = content_hash_for(
                {
                    "namespace": entity.namespace,
                    "code": entity.code,
                    "schema_version": entity.schema_version,
                    "meta_class_id": entity.meta_class_id,
                    "meta_class_name": entity.meta_class_name,
                    **({"owner_class_name": entity.owner_class_name} if entity.owner_class_name else {}),
                    "row_schema": row_schema,
                    "attributes": attrs_payload,
                }
            )
            storage = entity.storage_relation
            if storage is None and entity.meta_class_name:
                storage = meta_class_storage_relation(entity.meta_class_name)
            resolved_meta_class_id = _meta_class_id(cur, entity)
            cur.execute(
                """
                CALL portal.sp_semantic_register_entity(
                  %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    entity.namespace,
                    entity.code,
                    entity.display_name,
                    entity.description,
                    _schema_id(entity),
                    entity.schema_version,
                    entity_hash,
                    storage,
                    resolved_meta_class_id,
                ),
            )
            cur.execute(
                """
                SELECT id FROM portal.semantic_entity
                WHERE namespace = %s AND code = %s
                """,
                (entity.namespace, entity.code),
            )
            row = cur.fetchone()
            assert row is not None
            entity_id = int(row[0])
            entity_key = f"{entity.namespace}.{entity.code}"
            entity_ids_by_key[entity_key] = entity_id
            entity_ids_by_code[entity.code] = entity_id
            entity_meta_class_ids[entity_key] = resolved_meta_class_id
            entities_docs[entity_key] = {
                "namespace": entity.namespace,
                "code": entity.code,
                "row_schema": row_schema,
                "attributes": attrs_payload,
            }

            for attr, attr_doc in zip(entity.attributes, attrs_payload):
                cur.execute(
                    """
                    CALL portal.sp_semantic_register_attribute(
                      %s, %s, %s, %s, %s, %s, %s
                    )
                    """,
                    (
                        entity_id,
                        attr.code,
                        attr.column_name,
                        attr.json_type,
                        attr.role,
                        list(attr.filterable_ops),
                        attr_doc["sensitivity"],
                    ),
                )
            count += 1

        resolved_relations = resolve_catalog_relations(entities_docs, SEMANTIC_RELATIONS)
        for rel in resolved_relations:
            payload = relation_payload(rel)
            link_id = _meta_link_id(
                cur,
                entity_meta_class_ids.get(rel.source_entity),
                entity_meta_class_ids.get(rel.target_entity),
                rel.meta_link_name or rel.code,
            )
            cur.execute(
                """
                CALL portal.sp_semantic_register_relation(
                  %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    rel.namespace,
                    entity_ids_by_key[rel.source_entity],
                    entity_ids_by_key[rel.target_entity],
                    rel.code,
                    rel.display_name,
                    rel.description,
                    rel.inverse_code,
                    rel.cardinality,
                    rel.min_card,
                    rel.max_card,
                    rel.is_hierarchical,
                    rel.source_attribute_code,
                    rel.target_attribute_code,
                    rel.navigation_role,
                    list(rel.allowed_transitions),
                    link_id,
                    payload["content_hash"],
                ),
            )
            count += 1

        for req in SEMANTIC_REQUESTS:
            entity = _entity_by_code(req.entity_code, namespace=req.namespace)
            params_schema = req.params_model.model_json_schema(mode="serialization")
            result_schema = req.result_row_model.model_json_schema(mode="serialization")
            filter_payload = (
                req.filter_template.model_dump(mode="json") if req.filter_template else None
            )
            req_hash = content_hash_for(
                {
                    "request_code": req.request_code,
                    "version": req.version,
                    "params_schema": params_schema,
                    "result_schema": result_schema,
                    "filter_template": filter_payload,
                }
            )
            row_type = f"{entity.namespace}_{entity.code}_row".replace(".", "_")
            entity_id = entity_ids_by_key.get(
                f"{entity.namespace}.{entity.code}",
                entity_ids_by_code[req.entity_code],
            )
            cur.execute(
                """
                CALL portal.sp_semantic_register_request(
                  %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s, %s::jsonb, %s, %s, %s
                )
                """,
                (
                    req.request_code,
                    req.version,
                    req.namespace,
                    entity_id,
                    req.target_kind,
                    req.target_name,
                    row_type,
                    json.dumps(params_schema),
                    json.dumps(result_schema),
                    req_hash,
                    json.dumps(filter_payload) if filter_payload is not None else None,
                    req.required_permission,
                    req.max_rows,
                    req.base_namespace,
                ),
            )
            count += 1
        grant_entity_class_read(cur, sorted({e.namespace for e in SEMANTIC_CATALOG}))
        seed_platform_views_dashboards(cur)
    conn.commit()
    return count


def seed_platform_views_dashboards(cur) -> None:
    """Seed baseline platform saved views and dashboards when operator view seed procs exist."""
    cur.execute(
        "SELECT to_regprocedure('portal.sp_seed_operator_view(integer,text,text,text,text,text,jsonb,text,integer)') IS NOT NULL"
    )
    row = cur.fetchone()
    if not (row and row[0]):
        return
    seed_sql_path = Path(__file__).resolve().parent / "seed_platform_views_dashboards.sql"
    if not seed_sql_path.is_file():
        return
    sql_lines = [
        line
        for line in seed_sql_path.read_text(encoding="utf-8").splitlines()
        if line.strip().upper() not in ("BEGIN;", "COMMIT;")
    ]
    cur.execute("\n".join(sql_lines))


def grant_entity_class_read(cur, namespaces: list[str]) -> None:
    """Keep access for roles that run these entities' requests (same transaction as the mapping)."""
    cur.execute("SELECT to_regprocedure('\"Meta\".sp_grant_semantic_entity_class_read(text)') IS NOT NULL")
    row = cur.fetchone()
    if not (row and row[0]):
        return
    for ns in namespaces:
        cur.execute('SELECT * FROM "Meta".sp_grant_semantic_entity_class_read(%s)', (ns,))
        cur.execute("SELECT count(*) FROM portal.fn_semantic_entity_class_read_gaps(%s)", (ns,))
        gaps = cur.fetchone()
        if gaps and int(gaps[0]) > 0:
            raise RuntimeError(f"{ns}: {gaps[0]} user/scope/request combinations would lose access")


def main() -> int:
    if not os.environ.get("PGHOST"):
        print("Set PGHOST/PGDATABASE/PGUSER for seed_semantic_catalog", file=sys.stderr)
        return 2
    with _connect() as conn:
        n = seed(conn)
    print(f"Seeded {n} semantic registry objects")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
