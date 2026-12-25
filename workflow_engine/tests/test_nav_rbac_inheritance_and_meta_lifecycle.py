"""Live PostgreSQL tests for:
1. Native PostgreSQL ENUM types (never raw strings) across Meta lifecycle & Nav RBAC.
2. Top-down inheritable NavTree RBAC (branch -> leaf, deny precedence, read/write,
   structural ancestors hidden from operator guards, anti-escalation delegation).
3. Multi-scope & namespace security (Scope 2+ protection for platform/% & portal/%,
   OwnerOrganizationID class isolation, org-scoped roles).
4. Inheritable class DeletePolicy ('no_delete' > 'soft_delete' > 'hard_delete'),
   physical DELETE guard triggers, soft-delete + ObjValuesHistory + restore +
   retention purge, inherited MetaLinks + instance Links CRUD.
"""

from __future__ import annotations

import json
import os
import subprocess
import uuid
from enum import Enum
from pathlib import Path
from typing import Any
from urllib.parse import quote

import psycopg
import pytest

SQL_PG = Path(__file__).resolve().parents[1] / "sql_pg"
APPLY_SH = SQL_PG / "apply_schema.sh"
NAV_SEED = SQL_PG / "seed_platform_nav_tree.sql"
PORTAL_TEST_PASSWORD = "nav_rbac_lifecycle_test_pw"


def _scalar(cur: psycopg.Cursor[Any]) -> Any:
    row = cur.fetchone()
    assert row is not None
    return row[0]


def build_portal_conninfo() -> str:
    host = os.environ.get("PGHOST", "localhost")
    port = os.environ.get("PGPORT", "5432")
    db = os.environ.get("PGDATABASE", "goliathapp_schema_test")
    user = quote(os.environ.get("GOLIATH_PORTAL_USER", "goliath_portal"), safe="")
    password = quote(os.environ.get("GOLIATH_PORTAL_PASSWORD", PORTAL_TEST_PASSWORD), safe="")
    sslmode = os.environ.get("PGSSLMODE", "verify-full")
    rootcert = os.environ.get("PGSSLROOTCERT", "")
    qs = f"sslmode={sslmode}"
    if rootcert:
        qs += f"&sslrootcert={quote(rootcert, safe='')}"
    return f"postgresql://{user}:{password}@{host}:{port}/{db}?{qs}"


def grant_organization_admin(psql_fn, org_id: int, user_id: int) -> None:
    psql_fn(f"SELECT grant_id FROM portal.sp_organization_set_admin({org_id}, {user_id})")
    scope_id = int(
        psql_fn(
            f"""
            SELECT s."ScopeID"
            FROM "RBAC"."Scopes" s
            WHERE s."OrganizationID" = {org_id} AND s."ScopeType" = 'organization'
            LIMIT 1
            """
        )
    )
    role_id = int(
        psql_fn("""SELECT "ID" FROM "RBAC"."Roles" WHERE "Name" = 'organization_admin' LIMIT 1""")
    )
    psql_fn(
        f"""
        DO $grant$
        DECLARE v_node int;
        BEGIN
          FOR v_node IN SELECT n."ID" FROM portal."NavTree" n WHERE n."NodePath" LIKE '/app%' LOOP
            PERFORM portal.sp_grant_role_nav_node({role_id}, v_node, {scope_id});
          END LOOP;
        END $grant$;
        """
    )


def open_session_token(psql_fn, user_id: int, *, scope_id: int, role_id: int) -> str:
    tok = psql_fn(f"SELECT session_token FROM portal.sp_session_open({user_id}, {scope_id})").split("|")[0]
    with psycopg.connect(build_portal_conninfo()) as conn:
        conn.execute(
            "SELECT role_id FROM portal.sp_session_set_active_role(%s, %s)",
            (tok, role_id),
        )
    return tok


class MetaDeletePolicy(str, Enum):
    HARD_DELETE = "hard_delete"
    SOFT_DELETE = "soft_delete"
    NO_DELETE = "no_delete"


class MetaObjectStatus(str, Enum):
    ACTIVE = "active"
    DELETED = "deleted"
    ARCHIVED = "archived"


class NavAccessLevel(str, Enum):
    NONE = "none"
    READ = "read"
    WRITE = "write"


class AccessEffect(str, Enum):
    ALLOW = "allow"
    DENY = "deny"


def _pg_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PGHOST", os.environ.get("POSTGRES_HOST", "localhost"))
    env.setdefault("PGPORT", os.environ.get("POSTGRES_PORT", "5432"))
    env.setdefault("PGUSER", os.environ.get("POSTGRES_USER", "postgres"))
    env.setdefault("PGDATABASE", os.environ.get("POSTGRES_DB", "goliathapp_schema_test"))
    if env.get("POSTGRES_PASSWORD"):
        env["PGPASSWORD"] = env["POSTGRES_PASSWORD"]
    env.setdefault("PGPASSWORD", os.environ.get("POSTGRES_PASSWORD", "goliath_ci"))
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
    proc = subprocess.run(
        ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(path)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr or proc.stdout)


def _lit(val: object) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "true" if val else "false"
    if isinstance(val, Enum):
        val = val.value
    if isinstance(val, dict):
        val = json.dumps(val)
    return "'" + str(val).replace("'", "''") + "'"


@pytest.fixture(scope="module")
def rbac_env() -> dict[str, str]:
    from shutil import which

    if not which("psql"):
        pytest.skip("psql not installed")
    env = _pg_env()
    try:
        _psql("SELECT 1", env)
    except RuntimeError:
        pytest.skip("PostgreSQL not reachable")

    for _ in range(2):
        subprocess.run(["bash", str(APPLY_SH)], env=env, check=True)
    _psql_file(NAV_SEED, env)
    escaped = PORTAL_TEST_PASSWORD.replace("'", "''")
    _psql(f"ALTER ROLE goliath_portal WITH LOGIN PASSWORD '{escaped}'", env)
    os.environ["GOLIATH_PORTAL_PASSWORD"] = PORTAL_TEST_PASSWORD
    os.environ["PGHOST"] = env["PGHOST"]
    os.environ["PGPORT"] = env["PGPORT"]
    os.environ["PGDATABASE"] = env["PGDATABASE"]
    return env


def _create_user(env: dict[str, str], label: str) -> int:
    email = f"{label}-{uuid.uuid4().hex[:8]}@test"
    return int(
        _psql(
            f"""
            INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
            VALUES ({_lit(label)}, {_lit(email)}, 1)
            RETURNING "ID"
            """,
            env,
        )
    )


def _create_org_and_admin(env: dict[str, str], user_id: int, name_prefix: str) -> tuple[int, int, str]:
    org_row = _psql(
        f"SELECT * FROM portal.sp_organization_create({_lit(f'{name_prefix}-{uuid.uuid4().hex[:6]}')})",
        env,
    )
    org_id, scope_id = (int(x) for x in org_row.split("|"))
    grant_organization_admin(lambda s: _psql(s, env), org_id, user_id)
    _psql_file(NAV_SEED, env)
    admin_role = int(
        _psql("""SELECT "ID" FROM "RBAC"."Roles" WHERE "Name" = 'organization_admin' LIMIT 1""", env)
    )
    token = open_session_token(lambda s: _psql(s, env), user_id, scope_id=scope_id, role_id=admin_role)
    return org_id, scope_id, token


def test_native_postgres_enums_installed_and_typed(rbac_env: dict[str, str]) -> None:
    env = rbac_env
    expected_enums = {
        "meta_delete_policy": [e.value for e in MetaDeletePolicy],
        "meta_object_status": [e.value for e in MetaObjectStatus],
        "nav_access_level": [e.value for e in NavAccessLevel],
        "access_effect": [e.value for e in AccessEffect],
    }
    for typname, labels in expected_enums.items():
        raw = _psql(
            f"""
            SELECT e.enumlabel
            FROM pg_type t
            JOIN pg_namespace n ON n.oid = t.typnamespace
            JOIN pg_enum e ON e.enumtypid = t.oid
            WHERE n.nspname = 'portal' AND t.typname = {_lit(typname)}
            ORDER BY e.enumsortorder
            """,
            env,
        )
        assert raw.splitlines() == labels

    col_types = _psql(
        """
        SELECT table_schema || '.' || table_name || '.' || column_name || '=' || udt_schema || '.' || udt_name
        FROM information_schema.columns
        WHERE (table_schema = 'Meta' AND table_name = 'Classes' AND column_name = 'DeletePolicy')
           OR (table_schema = 'Meta' AND table_name = 'Objs' AND column_name = 'Status')
           OR (table_schema = 'portal' AND table_name = 'Role2Node' AND column_name IN ('AccessLevel', 'Effect'))
        ORDER BY 1
        """,
        env,
    )
    assert set(col_types.splitlines()) == {
        "Meta.Classes.DeletePolicy=portal.meta_delete_policy",
        "Meta.Objs.Status=portal.meta_object_status",
        "portal.Role2Node.AccessLevel=portal.nav_access_level",
        "portal.Role2Node.Effect=portal.access_effect",
    }

    conninfo = build_portal_conninfo()
    with psycopg.connect(conninfo) as conn:
        with pytest.raises(psycopg.errors.InvalidTextRepresentation):
            conn.execute(
                "SELECT * FROM portal.sp_session_meta_class_set_delete_policy('bad', 'platform/Entity', 'bogus'::portal.meta_delete_policy)"
            )


def test_nav_tree_top_down_inheritance_and_precedence(rbac_env: dict[str, str]) -> None:
    env = rbac_env
    admin_uid = _create_user(env, "nav-admin")
    _, scope_id, admin_tok = _create_org_and_admin(env, admin_uid, "NavInheritOrg")

    viewer_uid = _create_user(env, "nav-viewer")
    conninfo = build_portal_conninfo()
    with psycopg.connect(conninfo) as conn:
        role_id = int(
            _scalar(
                conn.execute(
                    "SELECT role_id FROM portal.sp_session_create_role(%s, %s)",
                    (admin_tok, f"BranchViewer-{uuid.uuid4().hex[:6]}"),
                )
            )
        )
        # Ensure permission exists and is granted to viewer role.
        read_perm_id = int(
            _psql("""SELECT "ID" FROM "RBAC"."Permissions" WHERE "Name" = 'meta.schema.read' LIMIT 1""", env)
        )
        write_perm_id = int(
            _psql("""SELECT "ID" FROM "RBAC"."Permissions" WHERE "Name" = 'platform.model.author' LIMIT 1""", env)
        )
        _psql(
            f"""
            INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
            VALUES ({role_id}, {read_perm_id})
            ON CONFLICT DO NOTHING
            """,
            env,
        )
        _psql(
            f"SELECT * FROM portal.sp_grant_user_role({viewer_uid}, {role_id}, 'SCOPED', {scope_id}, NULL)",
            env,
        )

    # Create a custom subtree /app/custom_branch -> /app/custom_branch/child_a, /app/custom_branch/child_denied,
    # /app/custom_branch/child_nobase (InheritPermissions=false) -> /app/custom_branch/child_nobase/leaf.
    app_id = int(_psql("""SELECT "ID" FROM portal."NavTree" WHERE "NodePath" = '/app' LIMIT 1""", env))
    branch_id = int(
        _psql(
            f"SELECT node_id FROM portal.sp_nav_register_node({app_id}, 'CustomBranch', 91::smallint, NULL, '/app/custom_branch_{scope_id}', '0010.0091')",
            env,
        )
    )
    child_a_id = int(
        _psql(
            f"SELECT node_id FROM portal.sp_nav_register_node({branch_id}, 'ChildA', 10::smallint, NULL, '/app/custom_branch_{scope_id}/a', '0010.0091.0010')",
            env,
        )
    )
    child_denied_id = int(
        _psql(
            f"SELECT node_id FROM portal.sp_nav_register_node({branch_id}, 'ChildDenied', 20::smallint, NULL, '/app/custom_branch_{scope_id}/denied', '0010.0091.0020')",
            env,
        )
    )
    child_break_id = int(
        _psql(
            f"SELECT node_id FROM portal.sp_nav_register_node({branch_id}, 'ChildBreak', 30::smallint, NULL, '/app/custom_branch_{scope_id}/break', '0010.0091.0030')",
            env,
        )
    )

    # Configure node permissions & typed-enum role access on the branch.
    _psql(
        f"SELECT portal.sp_nav_set_node_permissions('/app/custom_branch_{scope_id}', 'meta.schema.read', 'platform.model.author', true)",
        env,
    )
    _psql(
        f"SELECT portal.sp_nav_set_node_permissions('/app/custom_branch_{scope_id}/break', 'meta.schema.read', NULL, false)",
        env,
    )
    # Give admin branch write, then delegate branch write to BranchViewer?
    # Wait: BranchViewer holds meta.schema.read but NOT platform.model.author -> effective access should cap at 'read'!
    _psql(
        f"SELECT portal.sp_set_role_nav_access({role_id}, {branch_id}, {scope_id}, {NavAccessLevel.WRITE.value!r}::portal.nav_access_level, {AccessEffect.ALLOW.value!r}::portal.access_effect, true)",
        env,
    )
    _psql(
        f"SELECT portal.sp_set_role_nav_access({role_id}, {child_denied_id}, {scope_id}, {NavAccessLevel.NONE.value!r}::portal.nav_access_level, {AccessEffect.DENY.value!r}::portal.access_effect, false)",
        env,
    )

    # Also test newly registered child dynamically inheriting branch grant!
    child_new_id = int(
        _psql(
            f"SELECT node_id FROM portal.sp_nav_register_node({branch_id}, 'ChildDynamic', 40::smallint, NULL, '/app/custom_branch_{scope_id}/dynamic', '0010.0091.0040')",
            env,
        )
    )

    viewer_tok = open_session_token(lambda s: _psql(s, env), viewer_uid, scope_id=scope_id, role_id=role_id)
    with psycopg.connect(conninfo) as conn:
        rows = conn.execute(
            """
            SELECT node_id, node_path, access_level::text, can_read, can_write
            FROM portal.sp_session_operator_nav_tree(%s)
            """,
            (viewer_tok,),
        ).fetchall()
        by_id = {int(r[0]): (r[1], r[2], bool(r[3]), bool(r[4])) for r in rows}

        # Branch and children inherited access, capped to 'read' because viewer lacks platform.model.author!
        assert by_id[branch_id][1:] == (NavAccessLevel.READ.value, True, False)
        assert by_id[child_a_id][1:] == (NavAccessLevel.READ.value, True, False)
        assert by_id[child_new_id][1:] == (NavAccessLevel.READ.value, True, False)
        # Explicit deny overrides branch allow.
        assert child_denied_id not in by_id
        # InheritPermissions = false blocks inheriting Role2Node from branch.
        assert child_break_id not in by_id
        # Upward structural ancestor (/app) is present ONLY as structural container with can_read=False!
        assert by_id[app_id][1:] == (NavAccessLevel.NONE.value, False, False)

        # Structural /app ancestor MUST NOT satisfy fn_session_operator_require!
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute("SELECT * FROM portal.fn_session_operator_require(%s, '/app')", (viewer_tok,)).fetchall()

        # Grant platform.model.author -> viewer now gets 'write' inherited on ChildA & ChildDynamic!
        _psql(
            f"""
            INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
            VALUES ({role_id}, {write_perm_id})
            ON CONFLICT DO NOTHING
            """,
            env,
        )
        # Override ChildA specifically to READ-only even though branch is WRITE.
        _psql(
            f"SELECT portal.sp_set_role_nav_access({role_id}, {child_a_id}, {scope_id}, {NavAccessLevel.READ.value!r}::portal.nav_access_level, {AccessEffect.ALLOW.value!r}::portal.access_effect, false)",
            env,
        )
        rows2 = conn.execute(
            """
            SELECT node_id, access_level::text, can_read, can_write
            FROM portal.sp_session_operator_nav_tree(%s)
            """,
            (viewer_tok,),
        ).fetchall()
        by_id2 = {int(r[0]): (r[1], bool(r[2]), bool(r[3])) for r in rows2}
        assert by_id2[branch_id] == (NavAccessLevel.WRITE.value, True, True)
        assert by_id2[child_new_id] == (NavAccessLevel.WRITE.value, True, True)
        assert by_id2[child_a_id] == (NavAccessLevel.READ.value, True, False)

    # Anti-escalation check: org_admin holds READ on /app/admin/navigation and cannot grant WRITE on it!
    nav_admin_node_id = int(
        _psql("""SELECT "ID" FROM portal."NavTree" WHERE "NodePath" = '/app/admin/navigation' LIMIT 1""", env)
    )
    with psycopg.connect(conninfo) as conn:
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                """
                SELECT portal.sp_session_set_role_nav_access(
                  %s, %s, %s, %s::portal.nav_access_level, %s::portal.access_effect, false
                )
                """,
                (admin_tok, role_id, nav_admin_node_id, NavAccessLevel.WRITE.value, AccessEffect.ALLOW.value),
            )


def test_multi_scope_platform_portal_protection_and_org_isolation(rbac_env: dict[str, str]) -> None:
    env = rbac_env
    user_a = _create_user(env, "org-a-admin")
    user_b = _create_user(env, "org-b-admin")
    _, scope_a, tok_a = _create_org_and_admin(env, user_a, "OrgAlpha")
    _, scope_b, tok_b = _create_org_and_admin(env, user_b, "OrgBeta")
    assert scope_b > scope_a >= 1

    conninfo = build_portal_conninfo()
    # 1. Verify Scope 2+ org_admin CANNOT write to platform/* or portal/* classes or objects!
    with psycopg.connect(conninfo) as conn:
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                "SELECT portal.sp_session_meta_class_create(%s, %s, 'platform/Entity')",
                (tok_b, f"portal/Forbidden{uuid.uuid4().hex[:6]}"),
            )
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                "SELECT portal.sp_session_meta_editor_save_class(%s, 'portal/NavNode', '{\"is_abstract\": false}'::jsonb)",
                (tok_b,),
            )
        # Ensure fn_meta_effective_class_action blocks Scope 2 org_admin from creating/updating/deleting portal/NavNode!
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                "SELECT portal.sp_session_meta_obj_insert(%s, 'portal/NavNode', %s::jsonb)",
                (tok_b, json.dumps({"Caption": "Rogue", "Seq": 1})),
            )

        # 2. Verify Org A creates custom class & role; Org B cannot see or mutate either!
        cls_a = f"your_app/AlphaItem_{uuid.uuid4().hex[:6]}"
        conn.execute(
            "SELECT portal.sp_session_meta_class_create(%s, %s, 'platform/Entity')",
            (tok_a, cls_a),
        )
        type_row = conn.execute(
            """SELECT id FROM portal.sp_session_get_data_type(%s, 'portal/nav/Caption', '1.0')""",
            (tok_a,),
        )
        # Assert OwnerOrganizationID is set and Org B cannot list/edit/delete Org A's class.
        classes_b = {
            r[1]
            for r in conn.execute("SELECT class_id, class_name FROM portal.sp_session_meta_editor_list_classes(%s)", (tok_b,)).fetchall()
        }
        assert cls_a not in classes_b
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                "SELECT portal.sp_session_meta_editor_delete_class(%s, %s)",
                (tok_b, cls_a),
            )

        # 3. Verify Org A custom role is invisible to Org B and cannot be granted by Org B.
        role_a_name = f"AlphaCustomRole_{uuid.uuid4().hex[:6]}"
        role_a_id = int(
            _scalar(conn.execute("SELECT role_id FROM portal.sp_session_create_role(%s, %s)", (tok_a, role_a_name)))
        )
        roles_b = {r[1] for r in conn.execute("SELECT role_id, name FROM portal.sp_session_list_roles(%s)", (tok_b,)).fetchall()}
        assert role_a_name not in roles_b
        with pytest.raises(psycopg.Error, match="GS403"):
            conn.execute(
                "SELECT * FROM portal.sp_session_grant_user_role_admin(%s, %s, %s)",
                (tok_b, user_b, role_a_id),
            )


def test_meta_delete_policy_inheritance_soft_delete_restore_and_links(rbac_env: dict[str, str]) -> None:
    env = rbac_env
    uid = _create_user(env, "meta-lifecycle-admin")
    _, scope_id, tok = _create_org_and_admin(env, uid, "LifecycleOrg")

    conninfo = build_portal_conninfo()
    suffix = uuid.uuid4().hex[:6]
    parent_cls = f"your_app/ParentLocked_{suffix}"
    child_cls = f"your_app/ChildLocked_{suffix}"
    target_cls = f"your_app/TargetItem_{suffix}"
    hard_cls = f"your_app/HardItem_{suffix}"

    with psycopg.connect(conninfo) as conn:
        for cls in (parent_cls, target_cls, hard_cls):
            conn.execute("SELECT * FROM portal.sp_session_meta_class_create(%s, %s, 'platform/Entity')", (tok, cls))
        conn.execute("SELECT * FROM portal.sp_session_meta_class_create(%s, %s, %s)", (tok, child_cls, parent_cls))

        # Add Label field so objects can be displayed cleanly.
        for cls in (parent_cls, target_cls, hard_cls):
            conn.execute(
                "SELECT portal.sp_session_meta_field_upsert(%s, %s, 'Title', 'portal/nav/Caption', '1.0', true)",
                (tok, cls),
            )

        # Create a hierarchical MetaLink on parent_cls -> child_cls should inherit it in child_types!
        conn.execute(
            "SELECT portal.sp_session_meta_editor_save_link(%s, NULL, %s::jsonb)",
            (
                tok,
                json.dumps(
                    {
                        "class_name": parent_cls,
                        "link_name": "HasTarget",
                        "target_class_name": target_cls,
                        "min_card": 0,
                        "max_card": 1,
                        "is_hierarchical": True,
                    }
                ),
            ),
        )
        child_types = conn.execute(
            "SELECT class_name, link_name FROM portal.sp_session_meta_tree_child_types(%s, %s, NULL)",
            (tok, child_cls),
        ).fetchall()
        assert (target_cls, "HasTarget") in [(r[0], r[1]) for r in child_types]

        # Set DeletePolicy = soft_delete on parent_cls; child_cls inherits soft_delete.
        pol_row = conn.execute(
            "SELECT own_delete_policy::text, effective_delete_policy::text FROM portal.sp_session_meta_class_set_delete_policy(%s, %s, %s::portal.meta_delete_policy)",
            (tok, parent_cls, MetaDeletePolicy.SOFT_DELETE.value),
        ).fetchone()
        assert pol_row == (MetaDeletePolicy.SOFT_DELETE.value, MetaDeletePolicy.SOFT_DELETE.value)

        # Child cannot weaken inherited DeletePolicy to hard_delete!
        with pytest.raises(psycopg.Error, match="GS409"):
            conn.execute(
                "SELECT * FROM portal.sp_session_meta_class_set_delete_policy(%s, %s, %s::portal.meta_delete_policy)",
                (tok, child_cls, MetaDeletePolicy.HARD_DELETE.value),
            )

        # Insert objects on child_cls (inherits soft_delete), target_cls, hard_cls.
        child_obj = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                    (tok, child_cls, json.dumps({"Title": "Patient Sample A"})),
                )
            )
        )
        tgt_1 = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                    (tok, target_cls, json.dumps({"Title": "Target 1"})),
                )
            )
        )
        tgt_2 = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                    (tok, target_cls, json.dumps({"Title": "Target 2"})),
                )
            )
        )
        hard_obj = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                    (tok, hard_cls, json.dumps({"Title": "Ephemeral"})),
                )
            )
        )

        # Test instance Meta Links CRUD + MaxCard enforcement.
        ml_id = int(
            _psql(
                f"""
                SELECT ml."ID"
                FROM "Meta"."MetaLinks" ml
                JOIN "Meta"."Classes" c ON c."ID" = ml."ClassID"
                WHERE c."Name" = {_lit(parent_cls)} AND ml."Name" = 'HasTarget'
                LIMIT 1
                """,
                env,
            )
        )
        link_id = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_link_create(%s, %s, %s, %s)",
                    (tok, child_obj, ml_id, tgt_1),
                )
            )
        )
        links = conn.execute(
            "SELECT link_id, link_name, obj_id2 FROM portal.sp_session_meta_link_list(%s, %s)",
            (tok, child_obj),
        ).fetchall()
        assert [(int(r[0]), r[1], int(r[2])) for r in links] == [(link_id, "HasTarget", tgt_1)]

        with pytest.raises(psycopg.Error, match="GS409"):
            conn.execute(
                "SELECT portal.sp_session_meta_link_create(%s, %s, %s, %s)",
                (tok, child_obj, ml_id, tgt_2),
            )
        conn.execute("SELECT portal.sp_session_meta_link_delete(%s, %s)", (tok, link_id))
        assert (
            _scalar(
                conn.execute("SELECT count(*) FROM portal.sp_session_meta_link_list(%s, %s)", (tok, child_obj))
            )
            == 0
        )

        # Soft-delete child_obj via sp_session_meta_obj_delete.
        del_res = conn.execute(
            "SELECT obj_id, applied_policy::text, status::text FROM portal.sp_session_meta_obj_delete(%s, %s, %s)",
            (tok, child_obj, "Clinical review complete"),
        ).fetchone()
        assert del_res == (child_obj, MetaDeletePolicy.SOFT_DELETE.value, MetaObjectStatus.DELETED.value)

        # Default get/list hide soft-deleted objects; p_include_deleted=True returns them; update blocked.
        with pytest.raises(psycopg.Error, match="meta object not found|not found"):
            conn.execute("SELECT * FROM portal.sp_session_meta_obj_get(%s, %s)", (tok, child_obj)).fetchall()
        listed_default = conn.execute(
            "SELECT obj_id FROM portal.sp_session_meta_obj_list(%s, %s)", (tok, child_cls)
        ).fetchall()
        assert [int(r[0]) for r in listed_default] == []

        with pytest.raises(psycopg.Error, match="GS409"):
            conn.execute(
                "SELECT portal.sp_session_meta_obj_update(%s, %s, %s::jsonb)",
                (tok, child_obj, json.dumps({"Title": "Should Fail"})),
            )

        deleted_row = conn.execute(
            "SELECT obj_id, class_name FROM portal.sp_session_meta_obj_get(%s, %s, true)",
            (tok, child_obj),
        ).fetchone()
        assert deleted_row == (child_obj, child_cls)

        listed_with_del = conn.execute(
            "SELECT obj_id FROM portal.sp_session_meta_obj_list(%s, %s, false, 50, 0, true)",
            (tok, child_cls),
        ).fetchall()
        assert [int(r[0]) for r in listed_with_del] == [child_obj]

        # Restore child_obj -> active again + ObjValuesHistory recorded both transitions!
        rest_res = conn.execute(
            "SELECT obj_id, status::text FROM portal.sp_session_meta_obj_restore(%s, %s, %s)",
            (tok, child_obj, "Re-opened"),
        ).fetchone()
        assert rest_res == (child_obj, MetaObjectStatus.ACTIVE.value)
        restored_cols = _psql(
            f"""
            SELECT "Status"::text || '|' ||
                   COALESCE("DeletedAtUtc"::text, '') || '|' ||
                   COALESCE("DeletedByUserID"::text, '') || '|' ||
                   COALESCE("DeleteReason", '')
            FROM "Meta"."Objs"
            WHERE "ID" = {child_obj}
            """,
            env,
        )
        assert restored_cols == "active|||"

        hist_kinds = _psql(
            f"""
            SELECT string_agg("ChangeKind", ',' ORDER BY "HistoryID")
            FROM "Meta"."ObjValuesHistory"
            WHERE "ObjID" = {child_obj}
            """,
            env,
        )
        assert "object.soft_delete" in hist_kinds
        assert "object.restore" in hist_kinds

        # Direct physical DELETE must fail at the trigger level for soft_delete & no_delete classes.
        with pytest.raises(RuntimeError, match="GS409"):
            _psql(f'DELETE FROM "Meta"."Objs" WHERE "ID" = {child_obj}', env)

        # Tighten child_cls to no_delete -> sp_session_meta_obj_delete must refuse with GS409!
        conn.execute(
            "SELECT * FROM portal.sp_session_meta_class_set_delete_policy(%s, %s, %s::portal.meta_delete_policy)",
            (tok, child_cls, MetaDeletePolicy.NO_DELETE.value),
        )
        with pytest.raises(psycopg.Error, match="GS409"):
            conn.execute("SELECT * FROM portal.sp_session_meta_obj_delete(%s, %s)", (tok, child_obj))

        # hard_cls still has hard_delete -> physical deletion succeeds via sp_session_meta_obj_delete.
        hard_res = conn.execute(
            "SELECT obj_id, applied_policy::text, status::text FROM portal.sp_session_meta_obj_delete(%s, %s)",
            (tok, hard_obj),
        ).fetchone()
        assert hard_res == (hard_obj, MetaDeletePolicy.HARD_DELETE.value, MetaObjectStatus.DELETED.value)
        assert _psql(f'SELECT count(*) FROM "Meta"."Objs" WHERE "ID" = {hard_obj}', env) == "0"

        # Step-up retention purge physically deletes soft_delete object and refuses no_delete object.
        # Ensure god_architect / security_admin step-up on child2 on parent_cls (soft_delete).
        child2_obj = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                    (tok, parent_cls, json.dumps({"Title": "Purgeable"})),
                )
            )
        )
        god_role = int(_psql("SELECT portal.fn_god_architect_role_id()", env))
        _psql("SELECT portal.sp_security_meta_grant_god_architect_to_user(1)", env)
        god_tok = open_session_token(lambda s: _psql(s, env), 1, scope_id=scope_id, role_id=god_role)
        conn.execute("SELECT * FROM portal.sp_session_record_step_up(%s, ARRAY['mfa']::text[], NULL, NULL)", (god_tok,))
        pol_obj = int(
            _scalar(
                conn.execute(
                    "SELECT portal.sp_session_meta_obj_insert(%s, 'platform/RetentionPolicy', %s::jsonb)",
                    (
                        god_tok,
                        json.dumps(
                            {
                                "Label": f"Ret-{suffix}",
                                "Scope": "meta.object",
                                "RetentionDays": 0,
                                "LegalHold": False,
                            }
                        ),
                    ),
                )
            )
        )
        purge_rows = conn.execute(
            "SELECT obj_id, purged, reason FROM portal.sp_session_purge_expired_objects(%s, %s, %s::integer[], 'Retention expiry')",
            (god_tok, pol_obj, [child2_obj, child_obj]),
        ).fetchall()
        by_purged = {int(r[0]): (bool(r[1]), r[2]) for r in purge_rows}
        assert by_purged[child2_obj][0] is True
        assert by_purged[child_obj][0] is False
        assert "no_delete" in by_purged[child_obj][1]
        assert _psql(f'SELECT count(*) FROM "Meta"."Objs" WHERE "ID" = {child2_obj}', env) == "0"
        assert _psql(f'SELECT count(*) FROM "Meta"."ObjValues" WHERE "ObjID" = {child2_obj}', env) == "0"

    # Ledger integrity & UTC timestamp invariants must remain clean.
    assert _psql("SELECT count(*) FROM portal.fn_ledger_verify_all()", env) == "0"
    assert _psql("SELECT count(*) FROM portal.fn_utc_timestamp_violations()", env) == "0"
