"""Operator view tree SQL compiler integration tests."""

from __future__ import annotations

import json
import subprocess
import uuid
from pathlib import Path

import pytest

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

SQL_PG = Path(__file__).resolve().parents[1] / "sql_pg"
COMPILER_SQL = SQL_PG / "portal_operator_view_tree_compiler.sql"


def test_operator_view_tree_compiler_sql_applies_twice(portal_views_env: dict[str, str]) -> None:
    env = portal_views_env
    for _ in range(2):
        subprocess.run(
            ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(COMPILER_SQL)],
            env=env,
            check=True,
        )


def _session(env: dict[str, str]) -> str:
    email = f"view-tree-{uuid.uuid4().hex[:8]}@test"
    user_id = int(
        _psql(
            f"""
            INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
            VALUES ('View Tree User', '{email}', 1)
            RETURNING "ID"
            """,
            env,
        )
    )
    _org_id, scope_id = create_org_with_admin(lambda sql: _psql(sql, env), user_id, f"Org-{user_id}")
    return open_session_token(lambda sql: _psql(sql, env), user_id, scope_id=scope_id)


def _tree_params(extra_nodes: list[dict] | None = None, aggs: list[dict] | None = None) -> str:
    nodes = [
        {"key": "root", "parentKey": None, "kind": "anchor"},
        *(extra_nodes or []),
    ]
    payload = {
        "definitionVersion": 2,
        "limit": 50,
        "visualization": {"type": "table"},
        "outputAggregations": aggs or [{"key": "lot_count", "fn": "count"}],
        "tree": {"anchorEntityCode": "inv.item", "nodes": nodes},
    }
    return json.dumps(payload)


def test_view_tree_compile_detects_cycle(portal_views_env: dict[str, str]) -> None:
    env = portal_views_env
    token = _session(env)
    flat = json.dumps({"columns": [], "limit": 10, "visualization": {"type": "table"}})
    view_a = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Cycle A', '', 'inv.item.list', '1', NULL,
              {_lit(_tree_params())}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    view_b = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Cycle B', '', 'inv.item.list', '1', NULL,
              {_lit(_tree_params([
                  {
                      "key": "r1",
                      "parentKey": "root",
                      "kind": "relation_1n",
                      "relationCode": "stock_lots",
                      "referencedViewId": view_a,
                  }
              ]))}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    cycle_nodes = [
        {
            "key": "r1",
            "parentKey": "root",
            "kind": "relation_1n",
            "relationCode": "stock_lots",
            "referencedViewId": view_b,
        }
    ]
    _psql(
        f"""
        UPDATE portal.operator_view v
        SET params_json = {_lit(_tree_params(cycle_nodes))}::jsonb
        WHERE v.id = {view_a}
        """,
        env,
    )
    msg = _psql(
        f"SELECT portal.fn_operator_view_tree_detect_cycle({view_a})",
        env,
    )
    assert msg and "cycle" in msg.lower()


def test_view_tree_n1_join_and_1n_subquery_no_fanout(portal_views_env: dict[str, str]) -> None:
    env = portal_views_env
    token = _session(env)
    org_id = int(
        _psql(
            """
            SELECT o."ID" FROM portal."Organizations" o
            ORDER BY o."ID" LIMIT 1
            """,
            env,
        )
    )

    child_view = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Lot agg', '', 'inv.stock_lot.by_item', '1', NULL,
              {_lit(_tree_params([], [{"key": "lot_count", "fn": "count"}]))}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    nodes = [
        {
            "key": "org",
            "parentKey": "root",
            "kind": "relation_n1",
            "relationCode": "organization",
        },
        {
            "key": "lots",
            "parentKey": "root",
            "kind": "relation_1n",
            "relationCode": "stock_lots",
            "referencedViewId": child_view,
        },
    ]
    parent_view = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Item tree', '', 'inv.item.list', '1', NULL,
              {_lit(_tree_params(nodes, [{"key": "lot_count", "fn": "count"}]))}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    parent_count = int(
        _psql(
            f"""
            SELECT count(*) FROM portal.sp_session_run_operator_view_tree(
              {_lit(token)}, {parent_view},
              {_lit(json.dumps({"organization_id": org_id}))}::jsonb
            )
            """,
            env,
        )
    )
    flat_count = int(
        _psql(
            f"""
            SELECT count(*) FROM portal.sp_run_semantic_request(
              {_lit(token)}, 'inv.item.list', '1',
              {_lit(json.dumps({"organization_id": org_id, "limit": 50}))}::jsonb
            )
            """,
            env,
        )
    )
    assert parent_count == flat_count
    row_text = _psql(
        f"""
        SELECT row::text FROM (
          SELECT * FROM portal.sp_session_run_operator_view_tree(
            {_lit(token)}, {parent_view},
            {_lit(json.dumps({"organization_id": org_id}))}::jsonb
          ) AS t(row)
          LIMIT 1
        ) s
        """,
        env,
    )
    row = json.loads(row_text)
    assert "lot_count" in row


def test_view_tree_rejects_injected_field_and_relation(portal_views_env: dict[str, str]) -> None:
    env = portal_views_env
    token = _session(env)
    bad_field = _tree_params(
        [
            {
                "key": "f1",
                "parentKey": "root",
                "kind": "field",
                "attributeCode": "item_id);drop table portal.operator_view--",
            }
        ]
    )
    view_id = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Inject field', '', 'inv.item.list', '1', NULL,
              {_lit(bad_field)}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    org_id = int(
        _psql('SELECT "ID" FROM portal."Organizations" ORDER BY "ID" LIMIT 1', env)
    )
    with pytest.raises(RuntimeError, match="GS400|attribute"):
        _psql(
            f"""
            SELECT count(*) FROM portal.sp_session_run_operator_view_tree(
              {_lit(token)}, {view_id},
              {_lit(json.dumps({"organization_id": org_id}))}::jsonb
            )
            """,
            env,
        )

    bad_rel = _tree_params(
        [
            {
                "key": "r1",
                "parentKey": "root",
                "kind": "relation_1n",
                "relationCode": "not_a_real_relation",
            }
        ]
    )
    view_id2 = int(
        _psql(
            f"""
            SELECT view_id FROM portal.sp_session_upsert_operator_view(
              {_lit(token)}, NULL, 'Inject rel', '', 'inv.item.list', '1', NULL,
              {_lit(bad_rel)}::jsonb, 'scope'
            )
            """,
            env,
        )
    )
    with pytest.raises(RuntimeError, match="GS400|relation"):
        _psql(
            f"""
            SELECT count(*) FROM portal.sp_session_run_operator_view_tree(
              {_lit(token)}, {view_id2},
              {_lit(json.dumps({"organization_id": org_id}))}::jsonb
            )
            """,
            env,
        )


def _lit(token: str) -> str:
    return "'" + token.replace("'", "''") + "'"