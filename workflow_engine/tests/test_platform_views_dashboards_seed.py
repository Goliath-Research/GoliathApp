"""Tests for seeded platform saved views, Platform Operations dashboard, and child seeding API."""

from __future__ import annotations

import json
import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

import psycopg
import pytest

from goliath_app.portal.connection import build_portal_conninfo
from goliath_app.portal.view_seed import (
    DashboardWidgetSeedSpec,
    OperatorDashboardSeedSpec,
    OperatorViewSeedSpec,
    ViewColumnSpec,
    ViewFilterSpec,
    ViewSortSpec,
    ViewVisualizationSpec,
    seed_views_and_dashboards,
)
from workflow_engine.tests.helpers.portal_session_test_helpers import (
    create_org_with_admin,
    open_session_token,
)

SQL_PG = Path(__file__).resolve().parents[1] / "sql_pg"
APPLY_SH = SQL_PG / "apply_schema.sh"
SEED_SEMANTIC = SQL_PG / "seed_semantic_catalog.py"
SEED_NAV = SQL_PG / "seed_platform_nav_tree.sql"
SEED_VIEWS = SQL_PG / "seed_platform_views_dashboards.sql"

EXPECTED_VIEW_TITLES = {
    "Workflow Runs by State",
    "Recent Workflow Runs",
    "Workers",
    "Users",
    "Roles",
    "Scopes",
    "Organizations",
    "Active Organizations",
    "Access Audit Entries",
    "Break-Glass Grants",
    "Inventory Items",
    "Inventory On-Hand by Item",
    "Purchase Orders",
    "Supplier Catalog Items",
}
EXPECTED_PLATFORM_DASHBOARD_TITLE = "Platform Operations"
EXPECTED_PLATFORM_WIDGET_TITLES = [
    "Workflow Runs by State",
    "Workers",
    "Recent Workflow Runs",
    "Users",
    "Organizations",
    "Roles",
    "Scopes",
    "Access Audit Entries",
    "Break-Glass Grants",
]
EXPECTED_INVENTORY_DASHBOARD_TITLE = "Inventory"
EXPECTED_INVENTORY_WIDGET_TITLES = [
    "Inventory On-Hand by Item",
    "Purchase Orders",
    "Inventory Items",
    "Supplier Catalog Items",
]
SUPPORTED_VIZ_TYPES = {"table", "bar", "line", "pie", "kpi"}


def _pg_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PGHOST", os.environ.get("POSTGRES_HOST", "localhost"))
    env.setdefault("PGPORT", os.environ.get("POSTGRES_PORT", "5432"))
    env.setdefault("PGUSER", os.environ.get("POSTGRES_USER", "postgres"))
    env.setdefault("PGDATABASE", os.environ.get("POSTGRES_DB", "goliathapp_schema_test"))
    if env.get("POSTGRES_PASSWORD"):
        env["PGPASSWORD"] = env["POSTGRES_PASSWORD"]
    env.setdefault("PGPASSWORD", os.environ.get("POSTGRES_PASSWORD", "goliath"))
    return env


def _psql(sql: str, env: dict[str, str]) -> str:
    proc = subprocess.run(
        ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr or proc.stdout)
    return proc.stdout.strip()


def _psql_file(path: Path, env: dict[str, str]) -> None:
    subprocess.run(
        ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(path)],
        env=env,
        check=True,
    )


def _coerce_param(raw: Any, prop_schema: dict[str, Any] | None) -> Any:
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    if not prop_schema:
        return raw
    base_type: Any = prop_schema.get("type")
    if isinstance(base_type, list):
        base_type = next((t for t in base_type if t != "null"), None)
    elif isinstance(prop_schema.get("anyOf"), list):
        non_null = next(
            (item for item in prop_schema["anyOf"] if isinstance(item, dict) and item.get("type") != "null"),
            None,
        )
        if non_null is not None:
            base_type = non_null.get("type")
    if base_type == "integer":
        return int(text)
    if base_type == "number":
        return float(text)
    if base_type == "boolean":
        lower = text.lower()
        if lower == "true":
            return True
        if lower == "false":
            return False
        return None
    return text


def _build_preview_params(
    definition: dict[str, Any], params_schema: dict[str, Any] | None
) -> dict[str, Any]:
    """Mirror apps/platform-host buildSemanticRunParams: clamp limit 1..500, declared eq filters only."""
    raw_limit = definition.get("limit", 50)
    limit = max(1, min(500, int(raw_limit))) if isinstance(raw_limit, (int, float)) else 50
    params: dict[str, Any] = {"limit": limit}
    props = params_schema.get("properties") if isinstance(params_schema, dict) else None
    if isinstance(props, dict):
        for f in definition.get("filters") or []:
            if not isinstance(f, dict):
                continue
            if f.get("operator") != "eq" or f.get("value") is None:
                continue
            field_name = f.get("field")
            if not isinstance(field_name, str) or field_name not in props:
                continue
            prop_schema = props[field_name] if isinstance(props[field_name], dict) else None
            coerced = _coerce_param(f.get("value"), prop_schema)
            if coerced is not None:
                params[field_name] = coerced
    return params


def test_view_seed_spec_clamps_limit_and_binds_org_id() -> None:
    spec = OperatorViewSeedSpec(
        title="Sample View",
        description="Test view",
        semantic_request_code="inv.item.list",
        columns=(ViewColumnSpec("item_number", "Item #", "text"),),
        filters=(ViewFilterSpec("active", "eq", True),),
        sort=(ViewSortSpec("item_number", "asc"),),
        limit=999,
        visualization=ViewVisualizationSpec(type="bar", category_field="item_number", value_field="qty_on_hand"),
        visibility="scope",
        bind_organization_id=True,
    )
    params = spec.build_params_json(organization_id=42)
    assert params["limit"] == 500
    assert params["filters"] == [
        {"field": "organization_id", "operator": "eq", "value": 42},
        {"field": "active", "operator": "eq", "value": True},
    ]
    assert params["visualization"] == {
        "type": "bar",
        "categoryField": "item_number",
        "valueField": "qty_on_hand",
    }

    low_spec = OperatorViewSeedSpec(
        title="Low Limit",
        semantic_request_code="core.list_organizations",
        limit=0,
    )
    assert low_spec.build_params_json()["limit"] == 1


def test_dashboard_seed_spec_clamps_grid_bounds() -> None:
    widget = DashboardWidgetSeedSpec(
        view_title="Organizations",
        grid_x=20,
        grid_y=-3,
        grid_w=1,
        grid_h=0,
        column_span=5,
    ).to_dict()
    assert widget["grid_x"] == 11
    assert widget["grid_y"] == 0
    assert widget["grid_w"] == 2
    assert widget["grid_h"] == 1
    assert widget["column_span"] == 2
    assert widget["widget_title"] == "Organizations"


@pytest.fixture(scope="module")
def seeded_views_env() -> dict[str, Any]:
    from shutil import which

    if not which("psql"):
        pytest.skip("psql not installed")
    env = _pg_env()
    try:
        _psql("SELECT 1", env)
    except RuntimeError:
        pytest.skip("PostgreSQL not reachable")

    subprocess.run(["bash", str(APPLY_SH)], env=env, check=True)
    subprocess.run(["python3", str(SEED_SEMANTIC)], env=env, check=True)

    email = f"seed-views-{uuid.uuid4().hex[:8]}@test"
    user_id = int(
        _psql(
            f"""
            INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
            VALUES ('Seed Views Admin', '{email}', 1)
            RETURNING "ID"
            """,
            env,
        )
    )
    org_id, scope_id = create_org_with_admin(
        lambda sql: _psql(sql, env),
        user_id,
        f"SeedViewsOrg-{uuid.uuid4().hex[:6]}",
    )
    _psql_file(SEED_NAV, env)
    token = open_session_token(lambda sql: _psql(sql, env), user_id, scope_id=scope_id)
    return {
        "env": env,
        "user_id": user_id,
        "org_id": org_id,
        "scope_id": scope_id,
        "token": token,
    }


def test_platform_views_dashboards_seed_idempotent_and_meta_synced(
    seeded_views_env: dict[str, Any],
) -> None:
    env = seeded_views_env["env"]
    token = seeded_views_env["token"]
    scope_id = seeded_views_env["scope_id"]
    conninfo = build_portal_conninfo()

    # Notice: SEED_NAV already folded seed_platform_views_dashboards.sql via \ir,
    # so baseline views and both dashboards exist before any standalone seed call.
    with psycopg.connect(conninfo) as conn:
        initial_views = conn.execute(
            "SELECT title FROM portal.sp_session_list_operator_views(%s)",
            (token,),
        ).fetchall()
        assert EXPECTED_VIEW_TITLES.issubset({str(r[0]) for r in initial_views})

        initial_dashes = conn.execute(
            "SELECT title FROM portal.sp_session_list_operator_dashboards(%s)",
            (token,),
        ).fetchall()
        assert {EXPECTED_PLATFORM_DASHBOARD_TITLE, EXPECTED_INVENTORY_DASHBOARD_TITLE}.issubset(
            {str(r[0]) for r in initial_dashes}
        )

    # Re-run official seed via seed_semantic_catalog.py and standalone SQL to prove strict idempotency.
    subprocess.run(["python3", str(SEED_SEMANTIC)], env=env, check=True)
    _psql_file(SEED_VIEWS, env)

    with psycopg.connect(conninfo) as conn:
        views = conn.execute(
            """
            SELECT view_id, title, semantic_request_code, semantic_request_version,
                   params_json, visibility, meta_obj_id
            FROM portal.sp_session_list_operator_views(%s)
            """,
            (token,),
        ).fetchall()

        titles = [str(r[1]) for r in views]
        assert len(titles) == len(set(titles)), f"Duplicate views seeded: {titles}"
        assert EXPECTED_VIEW_TITLES.issubset(set(titles))

        for row in views:
            if row[1] not in EXPECTED_VIEW_TITLES:
                continue
            assert row[6] is not None, f"View {row[1]} missing platform/OperatorView Meta object"
            assert row[5] in ("scope", "organization")

        dashboards = conn.execute(
            """
            SELECT dashboard_id, title, description, layout_json, visibility, meta_obj_id, widget_count
            FROM portal.sp_session_list_operator_dashboards(%s)
            """,
            (token,),
        ).fetchall()

        for expected_title, expected_widgets in (
            (EXPECTED_PLATFORM_DASHBOARD_TITLE, EXPECTED_PLATFORM_WIDGET_TITLES),
            (EXPECTED_INVENTORY_DASHBOARD_TITLE, EXPECTED_INVENTORY_WIDGET_TITLES),
        ):
            matched = [d for d in dashboards if d[1] == expected_title]
            assert len(matched) == 1, f"Expected 1 {expected_title} dashboard, got {len(matched)}"
            dash_id = int(matched[0][0])
            dash_meta_id = matched[0][5]
            assert dash_meta_id is not None
            assert int(matched[0][6]) == len(expected_widgets)

            widgets = conn.execute(
                """
                SELECT view_id, title, semantic_request_code, params_json,
                       sort_order, column_span, grid_x, grid_y, grid_w, grid_h,
                       widget_title, viz_override_json
                FROM portal.sp_session_list_dashboard_widgets(%s, %s)
                """,
                (token, dash_id),
            ).fetchall()

            assert [str(w[10]) for w in widgets] == expected_widgets
            for w in widgets:
                gx, gy, gw, gh = int(w[6]), int(w[7]), int(w[8]), int(w[9])
                assert 0 <= gx <= 11
                assert gy >= 0
                assert 2 <= gw <= 12
                assert gx + gw <= 12
                assert gh >= 1
                viz_type = (w[11] or {}).get("type") or ((w[3] or {}).get("visualization") or {}).get("type", "table")
                assert viz_type in SUPPORTED_VIZ_TYPES

    # Verify Meta objects exist with the right platform/* classes and scope mapping.
    meta_view_count = int(
        _psql(
            f"""
            SELECT count(*)
            FROM portal.operator_view v
            JOIN portal.operator_view_meta_map m ON m.legacy_view_id = v.id
            JOIN "Meta"."Objs" o ON o."ID" = m.meta_obj_id
            JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
            JOIN portal."ScopedMetaObjects" sm ON sm."ObjID" = o."ID" AND sm."ScopeID" = v.scope_id
            WHERE v.scope_id = {scope_id}
              AND c."Name" = 'platform/OperatorView'
            """,
            env,
        )
    )
    assert meta_view_count >= len(EXPECTED_VIEW_TITLES)

    meta_dash_count = int(
        _psql(
            f"""
            SELECT count(*)
            FROM portal.operator_dashboard d
            JOIN portal.operator_dashboard_meta_map m ON m.legacy_dashboard_id = d.id
            JOIN "Meta"."Objs" o ON o."ID" = m.meta_obj_id
            JOIN "Meta"."Classes" c ON c."ID" = o."ClassID"
            JOIN portal."ScopedMetaObjects" sm ON sm."ObjID" = o."ID" AND sm."ScopeID" = d.scope_id
            WHERE d.scope_id = {scope_id}
              AND d.title IN ('{EXPECTED_PLATFORM_DASHBOARD_TITLE}', '{EXPECTED_INVENTORY_DASHBOARD_TITLE}')
              AND c."Name" = 'platform/Dashboard'
            """,
            env,
        )
    )
    assert meta_dash_count == 2


def test_every_seeded_view_preview_succeeds_with_declared_params(
    seeded_views_env: dict[str, Any],
) -> None:
    token = seeded_views_env["token"]
    conninfo = build_portal_conninfo()

    with psycopg.connect(conninfo) as conn:
        catalog_rows = conn.execute(
            """
            SELECT request_code, version, params_schema
            FROM portal.sp_list_semantic_catalog(%s)
            """,
            (token,),
        ).fetchall()
        schemas_by_code = {str(r[0]): r[2] for r in catalog_rows}

        views = conn.execute(
            """
            SELECT view_id, title, semantic_request_code, semantic_request_version, params_json
            FROM portal.sp_session_list_operator_views(%s)
            """,
            (token,),
        ).fetchall()

        seeded = [v for v in views if v[1] in EXPECTED_VIEW_TITLES]
        assert len(seeded) == len(EXPECTED_VIEW_TITLES)

        for _view_id, title, req_code, req_ver, params_json in seeded:
            assert req_code is not None, f"Seeded view {title} missing semantic_request_code"
            assert req_code in schemas_by_code, f"Request {req_code} for {title} missing from session catalog"
            preview_params = _build_preview_params(params_json or {}, schemas_by_code[req_code])
            assert 1 <= preview_params["limit"] <= 500
            rows = conn.execute(
                """
                SELECT row_json
                FROM portal.sp_run_semantic_request(%s, %s, %s, %s::jsonb) AS row_json
                """,
                (token, req_code, req_ver, json.dumps(preview_params)),
            ).fetchall()
            # Every seeded view preview executes cleanly without raising GS400/GS403.
            assert isinstance(rows, list)


def test_child_agnostic_python_seed_helper_idempotent(
    seeded_views_env: dict[str, Any],
) -> None:
    env = seeded_views_env["env"]
    scope_id = seeded_views_env["scope_id"]
    token = seeded_views_env["token"]

    views = [
        OperatorViewSeedSpec(
            title="Child App Orgs Overview",
            description="Synthetic child-app view seeded through goliath_app.portal.view_seed.",
            semantic_request_code="core.list_organizations",
            columns=(
                ViewColumnSpec("organization_id", "ID", "number"),
                ViewColumnSpec("name", "Name", "text"),
            ),
            sort=(ViewSortSpec("name", "asc"),),
            limit=50,
            visualization=ViewVisualizationSpec(type="table"),
            visibility="scope",
        ),
        OperatorViewSeedSpec(
            title="Skipped Unregistered Request View",
            description="Must be skipped cleanly when semantic_request_code is not registered.",
            semantic_request_code="acme.unregistered.list",
        ),
    ]
    dashboards = [
        OperatorDashboardSeedSpec(
            title="Child App Overview",
            description="Synthetic child-app dashboard.",
            visibility="scope",
            widgets=(
                DashboardWidgetSeedSpec(
                    view_title="Child App Orgs Overview",
                    widget_title="Organizations",
                    sort_order=10,
                    grid_x=0,
                    grid_y=0,
                    grid_w=12,
                    grid_h=2,
                ),
            ),
        )
    ]

    with psycopg.connect(
        host=env["PGHOST"],
        port=env["PGPORT"],
        dbname=env["PGDATABASE"],
        user=env["PGUSER"],
        password=env["PGPASSWORD"],
    ) as admin_conn:
        first = seed_views_and_dashboards(admin_conn, views, dashboards, scope_ids=[scope_id])
        second = seed_views_and_dashboards(admin_conn, views, dashboards, scope_ids=[scope_id])

    assert first.scopes_seeded == 1
    assert first.views_seeded == 1
    assert first.dashboards_seeded == 1
    assert second.view_ids_by_scope == first.view_ids_by_scope
    assert second.dashboard_ids_by_scope == first.dashboard_ids_by_scope

    conninfo = build_portal_conninfo()
    with psycopg.connect(conninfo) as conn:
        dash_id = first.dashboard_ids_by_scope[scope_id]["Child App Overview"]
        wrows = conn.execute(
            "SELECT widget_title FROM portal.sp_session_list_dashboard_widgets(%s, %s)",
            (token, dash_id),
        ).fetchall()
        assert [str(r[0]) for r in wrows] == ["Organizations"]


def test_seed_helpers_revoked_from_goliath_portal(
    seeded_views_env: dict[str, Any],
) -> None:
    env = seeded_views_env["env"]
    can_view = _psql(
        """
        SELECT has_function_privilege(
          'goliath_portal',
          'portal.sp_seed_operator_view(integer,text,text,text,text,text,jsonb,text,integer)',
          'EXECUTE'
        )
        """,
        env,
    )
    can_dash = _psql(
        """
        SELECT has_function_privilege(
          'goliath_portal',
          'portal.sp_seed_operator_dashboard(integer,text,text,jsonb,text,jsonb,integer)',
          'EXECUTE'
        )
        """,
        env,
    )
    assert can_view == "f"
    assert can_dash == "f"
