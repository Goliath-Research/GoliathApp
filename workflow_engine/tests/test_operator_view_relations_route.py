"""SQL used by GET /api/portal/views/relations (platform-host route)."""

from __future__ import annotations

import uuid

import psycopg

from goliath_app.portal.connection import build_portal_conninfo
from workflow_engine.tests.helpers.portal_session_test_helpers import (
    create_org_with_admin,
    open_session_token,
)
from workflow_engine.tests.test_portal_operator_views import (  # noqa: F401
    _pg_env,
    _psql,
    portal_views_env,
)


def _session(env: dict[str, str]) -> str:
    email = f"view-rel-{uuid.uuid4().hex[:8]}@test"
    user_id = int(
        _psql(
            f"""
            INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
            VALUES ('View Rel User', '{email}', 1)
            RETURNING "ID"
            """,
            env,
        )
    )
    _org_id, scope_id = create_org_with_admin(lambda sql: _psql(sql, env), user_id, f"Org-{user_id}")
    return open_session_token(lambda sql: _psql(sql, env), user_id, scope_id=scope_id)


def _entity_lookup(conn: psycopg.Connection, token: str, namespace: str, code: str) -> int | None:
    row = conn.execute(
        """
        SELECT e.id AS entity_id
        FROM portal.semantic_entity e
        WHERE ($1::text IS NOT NULL)
          AND e.namespace = $2::text
          AND e.code = $3::text
        LIMIT 1
        """,
        (token, namespace, code),
    ).fetchone()
    if not row or row[0] is None:
        return None
    return int(row[0])


def _list_outgoing_relations(conn: psycopg.Connection, token: str, entity_id: int) -> list[dict[str, str]]:
    rows = conn.execute(
        """
        SELECT code, display_name, cardinality, target_namespace, target_entity_code
        FROM portal.sp_session_list_semantic_relations($1, $2::int)
        WHERE source_entity_id = $2::int
        ORDER BY code
        """,
        (token, entity_id),
    ).fetchall()
    return [
        {
            "code": str(r[0]),
            "displayName": str(r[1]),
            "cardinality": str(r[2]),
            "targetEntityCode": f"{r[3]}.{r[4]}",
        }
        for r in rows
    ]


def test_views_relations_route_sql_inv_item(portal_views_env: dict[str, str]) -> None:
    """Mirrors platform-host portalSessionCall parameter typing for entity lookup + relations."""
    env = portal_views_env
    token = _session(env)
    conninfo = build_portal_conninfo(env)
    with psycopg.connect(conninfo) as conn:
        entity_id = _entity_lookup(conn, token, "inv", "item")
        assert entity_id is not None and entity_id > 0
        relations = _list_outgoing_relations(conn, token, entity_id)
    assert relations, "expected seeded relations for inv.item"
    cardinalities = {r["cardinality"] for r in relations}
    assert "many_to_one" in cardinalities or "one_to_one" in cardinalities
    assert "one_to_many" in cardinalities
    codes = {r["code"] for r in relations}
    assert "stock_lots" in codes or "organization" in codes