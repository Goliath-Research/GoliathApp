"""Phase 3 (W16-W18) and Phase 4 (W19) PostgreSQL integration tests."""

from __future__ import annotations

import hashlib
import os
import subprocess
import uuid
from pathlib import Path
from typing import Any

import psycopg
import pytest

from workflow_engine.tests.helpers.portal_session_test_helpers import (
    grant_organization_admin,
    open_session_token,
)
from workflow_engine.tests.pg_require_ci import require_postgres_reachable, require_psql

SQL_PG = Path(__file__).resolve().parents[1] / "sql_pg"
APPLY_SH = SQL_PG / "apply_schema.sh"


def _fetch_scalar(cur: psycopg.Cursor[Any]) -> Any:
    """First column of the single row a query must return; fails the test if there is no row."""
    row = cur.fetchone()
    assert row is not None, "query returned no row"
    return row[0]


def _pg_env() -> dict[str, str]:
    env = os.environ.copy()
    env.setdefault("PGHOST", os.environ.get("POSTGRES_HOST", "localhost"))
    env.setdefault("PGPORT", os.environ.get("POSTGRES_PORT", "5432"))
    env.setdefault("PGUSER", os.environ.get("POSTGRES_USER", "postgres"))
    env.setdefault("PGDATABASE", os.environ.get("POSTGRES_DB", "goliathapp_schema_test"))
    env.setdefault("PGPASSWORD", os.environ.get("POSTGRES_PASSWORD", "goliath_ci"))
    return env


def _conninfo(env: dict[str, str]) -> str:
    return (
        f"host={env['PGHOST']} port={env['PGPORT']} dbname={env['PGDATABASE']} "
        f"user={env['PGUSER']} password={env['PGPASSWORD']}"
    )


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


@pytest.fixture(scope="module")
def phase3_db() -> tuple[dict[str, str], str]:
    require_psql()
    env = _pg_env()

    def _probe() -> None:
        try:
            with psycopg.connect(_conninfo(env), connect_timeout=5) as conn:
                conn.execute("SELECT 1")
        except psycopg.Error as exc:
            raise RuntimeError(str(exc)) from exc

    require_postgres_reachable(_probe)
    for _ in range(2):
        subprocess.run(["bash", str(APPLY_SH)], env=env, check=True, capture_output=True)
    return env, _conninfo(env)


def test_w16_w17_w18_w19_postgres(phase3_db: tuple[dict[str, str], str]) -> None:
    env, conninfo = phase3_db
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    suffix = uuid.uuid4().hex[:8]

    with psycopg.connect(conninfo, autocommit=True) as conn:
        # W16: Sanitize worker error catalog
        assert _fetch_scalar(conn.execute("SELECT wf.fn_sanitize_worker_error(-1, 'timeout=30s')")) == "Task execution failed [timeout=30s]"
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT wf.fn_sanitize_worker_error(-999999, 'unknown code')")
        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute("SELECT wf.fn_sanitize_worker_error(-1, 'line1\nstack trace')")

        # W17: Closed schema output check rejects extra fields or unallowed enum
        act_name = f"test.closed_{suffix}"
        dt_name = f"test/ClosedOut_{suffix}"
        dt_id = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO wf.data_type (name, version, status, kind, schema_json, content_hash)
                   VALUES (%s, '1', 'published', 'object', %s::jsonb, 'h')
                   RETURNING id""",
                (
                    dt_name,
                    '{"type":"object","additionalProperties":false,"required":["status"],"properties":{"status":{"type":"string","enum":["OK","WARN"]}}}',
                ),
            ))
        )
        act_id = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO wf.workflow_action (action_name, capability, output_type_id)
                   VALUES (%s, 'cap-test', %s) RETURNING id""",
                (act_name, dt_id),
            ))
        )
        wf_def = int(_fetch_scalar(conn.execute("""INSERT INTO wf.workflow_def (name) VALUES (%s) RETURNING id""", (f"wf_{suffix}",))))
        wf_ver = int(_fetch_scalar(conn.execute("""INSERT INTO wf.workflow_version (workflow_def_id, version_major, version_minor, is_active) VALUES (%s, 1, 0, true) RETURNING id""", (wf_def,))))
        wn_id = int(_fetch_scalar(conn.execute("""INSERT INTO wf.workflow_node (workflow_version_id, node_key, node_type, workflow_action_id) VALUES (%s, 'n1', 'ACTION', %s) RETURNING id""", (wf_ver, act_id))))
        wi_id = int(_fetch_scalar(conn.execute("""INSERT INTO wf.workflow_instance (workflow_version_id, status) VALUES (%s, 'RUNNING') RETURNING id""", (wf_ver,))))
        ne_id = int(_fetch_scalar(conn.execute("""INSERT INTO wf.node_execution (workflow_instance_id, workflow_node_id, status, attempt_no) VALUES (%s, %s, 'RUNNING', 1) RETURNING id""", (wi_id, wn_id))))

        with pytest.raises(psycopg.errors.InvalidParameterValue):
            conn.execute(
                """SELECT wf.fn_validate_worker_output_json(%s, '{"status":"OK","extra_leak":"patient"}'::jsonb)""",
                (ne_id,),
            )
        conn.execute("""SELECT wf.fn_validate_worker_output_json(%s, '{"status":"OK"}'::jsonb)""", (ne_id,))

        # W18: Single-use and expired enrollments refused
        c_key = f"cluster-{suffix}"
        c_id = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO wf.cluster (cluster_key, name, status) VALUES (%s, %s, 'ACTIVE') RETURNING id""",
                (c_key, c_key),
            ))
        )
        w_key = f"worker-{suffix}"
        tok_hex = hashlib.sha256(b"enroll-secret").hexdigest()
        conn.execute(
            """INSERT INTO wf.worker_enrollment (cluster_id, public_ip, external_worker_key, status)
               VALUES (%s, '10.0.0.9', %s, 'PENDING')""",
            (c_id, w_key),
        )
        enrolled = conn.execute(
            "SELECT worker_id FROM wf.sp_worker_enroll(%s, %s, '10.0.0.9', %s, '[]'::jsonb, NULL)",
            (c_key, w_key, tok_hex),
        ).fetchone()
        assert enrolled is not None
        with pytest.raises(psycopg.errors.RaiseException):
            conn.execute(
                "SELECT worker_id FROM wf.sp_worker_enroll(%s, %s, '10.0.0.9', %s, '[]'::jsonb, NULL)",
                (c_key, w_key, tok_hex),
            )

        # W19: RestoreDrill recording
        admin_user = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                   VALUES (%s, %s, 1) RETURNING "ID" """,
                (f"Drill Admin {suffix}", f"p3-{suffix}@test.example"),
            ))
        )
        org_row = conn.execute("SELECT * FROM portal.sp_organization_create(%s)", (f"Phase3Org-{suffix}",)).fetchone()
        assert org_row is not None
        org_id, scope_id = int(org_row[0]), int(org_row[1])
        grant_organization_admin(psql, org_id, admin_user)
        sec_role = int(_fetch_scalar(conn.execute("""INSERT INTO "RBAC"."Roles" ("Name", "BypassScope") VALUES (%s, false) RETURNING "ID" """, (f"p3_sec_{suffix}",))))
        conn.execute(
            """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
               SELECT %s, p."ID" FROM "RBAC"."Permissions" p WHERE p."Name" = 'platform.security.admin' ON CONFLICT DO NOTHING""",
            (sec_role,),
        )
        conn.execute(
            """INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
               VALUES (%s, %s, 'SCOPED', %s, true, now())""",
            (admin_user, sec_role, scope_id),
        )
        tok = open_session_token(psql, admin_user, scope_id=scope_id, role_id=sec_role)

        drill = conn.execute(
            """SELECT drill_obj_id FROM portal.sp_session_restore_drill_record(
                 %s, %s, now() - interval '1 hour', 42, 300, 'PASSED', true, true, true, 1, 3600, 900, 'CI drill ok'
               )""",
            (tok, f"Quarterly Drill {suffix}"),
        ).fetchone()
        assert drill is not None and int(drill[0]) > 0
