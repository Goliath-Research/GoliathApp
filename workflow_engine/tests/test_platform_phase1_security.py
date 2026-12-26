"""Phase 1 (W6-W10 + cloud-storage access auditing) PostgreSQL integration tests."""

from __future__ import annotations

import os
import subprocess
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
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


@contextmanager
def _raises_semantic(sqlstate: str, match: str) -> Generator[None, None, None]:
    """Expect a portal.fn_semantic_raise error: custom SQLSTATE (GSnnn) plus message text.

    psycopg maps unknown SQLSTATEs such as GS403 to psycopg.DatabaseError, not RaiseException.
    """
    with pytest.raises(psycopg.Error, match=match) as exc_info:
        yield
    assert exc_info.value.sqlstate == sqlstate, (exc_info.value.sqlstate, str(exc_info.value))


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
def phase1_db() -> tuple[dict[str, str], str]:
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


def test_w6_w7_w8_w9_w10_and_storage_audit(phase1_db: tuple[dict[str, str], str]) -> None:
    env, conninfo = phase1_db
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    suffix = uuid.uuid4().hex[:8]

    with psycopg.connect(conninfo, autocommit=True) as conn:
        sec_user = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                   VALUES (%s, %s, 1) RETURNING "ID" """,
                (f"Sec Admin {suffix}", f"sec-{suffix}@test.example"),
            ))
        )
        op_user = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                   VALUES (%s, %s, 1) RETURNING "ID" """,
                (f"Operator {suffix}", f"op-{suffix}@test.example"),
            ))
        )
        org_row = conn.execute(
            "SELECT * FROM portal.sp_organization_create(%s)",
            (f"Phase1Org-{suffix}",),
        ).fetchone()
        assert org_row is not None
        org_id, scope_id = int(org_row[0]), int(org_row[1])
        grant_organization_admin(psql, org_id, sec_user)

        sec_role = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Roles" ("Name", "BypassScope")
                   VALUES (%s, false) RETURNING "ID" """,
                (f"sec_admin_{suffix}",),
            ))
        )
        for perm in (
            "platform.security.admin",
            "meta.schema.read",
            "meta.object.read",
            "meta.object.write",
        ):
            conn.execute(
                """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
                   SELECT %s, p."ID" FROM "RBAC"."Permissions" p WHERE p."Name" = %s
                   ON CONFLICT DO NOTHING""",
                (sec_role, perm),
            )
        conn.execute(
            """INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
               VALUES (%s, %s, 'SCOPED', %s, true, now()), (%s, %s, 'SCOPED', %s, true, now())""",
            (sec_user, sec_role, scope_id, op_user, sec_role, scope_id),
        )

        # W6: OIDC provider MFA policy + claim enforcement + security_admin_audit
        idp_id = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."IdentityProviders"
                   ("Name", "ProviderType", "Issuer", "Active", "CreatedAtUtc")
                   VALUES (%s, 'oidc', %s, true, now()) RETURNING "ProviderID" """,
                (f"IdP-{suffix}", f"https://idp.example/{suffix}"),
            ))
        )
        conn.execute(
            """INSERT INTO "RBAC"."ScopeIdentityProviders" ("ScopeID", "ProviderID", "Active", "CreatedAtUtc")
               VALUES (%s, %s, true, now())""",
            (scope_id, idp_id),
        )
        conn.execute(
            """INSERT INTO "RBAC"."ExternalIdentities" ("UserID", "ProviderID", "Subject", "Active", "CreatedAtUtc")
               VALUES (%s, %s, %s, true, now())""",
            (op_user, idp_id, f"sub-{suffix}"),
        )

        sec_tok = open_session_token(psql, sec_user, scope_id=scope_id, role_id=sec_role)
        conn.execute(
            "SELECT portal.sp_session_update_idp_assurance_policy(%s, %s, 'token_claims', ARRAY['mfa']::text[], ARRAY[]::text[], 300)",
            (sec_tok, idp_id),
        )

        # Missing mfa AMR rejected
        with _raises_semantic("GS403", "mfa_assurance_failed: id_token missing required amr claim"):
            conn.execute(
                "SELECT * FROM portal.sp_session_open_for_scope_identity(%s, %s, %s, NULL, ARRAY['pwd']::text[], NULL, now())",
                (scope_id, f"https://idp.example/{suffix}", f"sub-{suffix}"),
            )

        # Stale auth_time rejected
        stale = datetime.now(timezone.utc) - timedelta(seconds=900)
        with _raises_semantic("GS403", "mfa_assurance_failed: id_token auth_time exceeds MaxAuthAgeSeconds"):
            conn.execute(
                "SELECT * FROM portal.sp_session_open_for_scope_identity(%s, %s, %s, NULL, ARRAY['mfa']::text[], NULL, %s)",
                (scope_id, f"https://idp.example/{suffix}", f"sub-{suffix}", stale),
            )

        # Fresh MFA accepted + recorded on RBAC.Sessions
        opened = conn.execute(
            "SELECT session_token, session_id FROM portal.sp_session_open_for_scope_identity(%s, %s, %s, NULL, ARRAY['pwd','mfa']::text[], 'phr', now())",
            (scope_id, f"https://idp.example/{suffix}", f"sub-{suffix}"),
        ).fetchone()
        assert opened is not None
        op_tok, op_sid = str(opened[0]), int(opened[1])

        # W7: Step-up enforced when AuthenticatedAtUtc aged out, then restored via record_step_up
        conn.execute(
            """UPDATE "RBAC"."Sessions" SET "AuthenticatedAtUtc" = now() - interval '600 seconds' WHERE "ID" = %s""",
            (op_sid,),
        )
        with _raises_semantic("GS428", "step_up_required"):
            conn.execute(
                "SELECT portal.sp_session_assert_method_step_up(%s, 'platform/RoleGrant', 'Grant')",
                (op_tok,),
            )

        stepped = conn.execute(
            "SELECT * FROM portal.sp_session_record_step_up(%s, ARRAY['mfa']::text[], 'phr', now())",
            (op_tok,),
        ).fetchone()
        assert stepped is not None and stepped[2] is True
        ok_step = conn.execute(
            "SELECT portal.sp_session_assert_method_step_up(%s, 'platform/RoleGrant', 'Grant')",
            (op_tok,),
        ).fetchone()
        assert ok_step is not None and ok_step[0] is True

        # W8: AuditReads class logs once per get/list; non-audited class logs none; ledger verifies
        entity_cls = int(
            _fetch_scalar(conn.execute("""SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = 'platform/Entity'"""))
        )
        audited_cls = f"test/Audited_{suffix}"
        plain_cls = f"test/Plain_{suffix}"
        conn.execute("""INSERT INTO "Meta"."Classes" ("Name", "ParentID") VALUES (%s, %s), (%s, %s)""", (audited_cls, entity_cls, plain_cls, entity_cls))
        conn.execute("""SELECT "Meta".sp_backfill_all_class_hierarchies()""")
        conn.execute("SELECT portal.sp_session_set_class_audit_reads(%s, %s, true)", (sec_tok, audited_cls))

        aud_obj = int(
            _fetch_scalar(conn.execute(
                "SELECT portal.sp_session_meta_obj_insert(%s, %s, '{}'::jsonb)",
                (sec_tok, audited_cls),
            ))
        )
        pln_obj = int(
            _fetch_scalar(conn.execute(
                "SELECT portal.sp_session_meta_obj_insert(%s, %s, '{}'::jsonb)",
                (sec_tok, plain_cls),
            ))
        )
        conn.execute("SELECT * FROM portal.sp_session_meta_obj_get(%s, %s)", (op_tok, aud_obj)).fetchall()
        conn.execute("SELECT * FROM portal.sp_session_meta_obj_list(%s, %s, false, 50, 0)", (op_tok, audited_cls)).fetchall()
        conn.execute("SELECT * FROM portal.sp_session_meta_obj_get(%s, %s)", (op_tok, pln_obj)).fetchall()

        audit_rows = conn.execute(
            "SELECT access_route, object_ids FROM portal.sp_session_access_audit_list(%s, NULL, %s, NULL, NULL, NULL, 50)",
            (sec_tok, audited_cls),
        ).fetchall()
        assert len(audit_rows) == 2
        plain_rows = conn.execute(
            "SELECT audit_id FROM portal.sp_session_access_audit_list(%s, NULL, %s, NULL, NULL, NULL, 50)",
            (sec_tok, plain_cls),
        ).fetchall()
        assert plain_rows == []
        assert conn.execute("SELECT * FROM portal.fn_ledger_verify('portal.access_audit')").fetchall() == []

        # Generic cloud-storage audit ledger
        st_id = int(
            _fetch_scalar(conn.execute(
                """SELECT portal.sp_session_storage_access_record(
                     %s, 's3-primary', 's3', 'read', 'regulated-bucket', 'subj-1/file.tsv', 'allowed', 'v1', 1024, 'abcd'
                   )""",
                (op_tok,),
            ))
        )
        assert st_id > 0
        assert conn.execute("SELECT * FROM portal.fn_ledger_verify('portal.storage_access_audit')").fetchall() == []

        # W9: break_glass non-escalation trigger + activate + non-self review + revoke
        with _raises_semantic("GS409", "break_glass role may never hold platform.model.architect"):
            conn.execute(
                """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
                   SELECT r."ID", p."ID"
                   FROM "RBAC"."Roles" r, "RBAC"."Permissions" p
                   WHERE r."Name" = 'break_glass' AND p."Name" = 'platform.model.architect'"""
            )
        bg = conn.execute(
            "SELECT grant_id FROM portal.sp_session_break_glass_activate(%s, %s, 1800)",
            (op_tok, "Emergency patient triage recovery ticket #101"),
        ).fetchone()
        assert bg is not None
        grant_id = int(bg[0])
        # Activation narrows op_tok to the break_glass role, so the grantee needs a second
        # security-admin session to reach the non-self review guard.
        op_admin_tok = open_session_token(psql, op_user, scope_id=scope_id, role_id=sec_role)
        with _raises_semantic("GS403", "break-glass grantee cannot review their own grant"):
            conn.execute(
                "SELECT portal.sp_session_break_glass_review(%s, %s, 'approved', 'self')",
                (op_admin_tok, grant_id),
            )
        conn.execute(
            "SELECT portal.sp_session_break_glass_review(%s, %s, 'approved', 'Verified emergency ticket')",
            (sec_tok, grant_id),
        )
        conn.execute("SELECT portal.sp_session_break_glass_revoke(%s, %s)", (sec_tok, grant_id))

        # W10: SecurityIncident cannot be deleted & attaches audit evidence
        inc = conn.execute(
            """SELECT incident_obj_id FROM portal.sp_session_incident_open(
                 %s, %s, 'unauthorized_access', 'high', now(), ARRAY[%s]::text[], 1, 'Assessment', true
               )""",
            (sec_tok, f"Incident-{suffix}", audited_cls),
        ).fetchone()
        assert inc is not None
        inc_id = int(inc[0])
        ev = conn.execute(
            "SELECT attached_access_count, attached_storage_count FROM portal.sp_session_incident_attach_evidence(%s, %s, NULL, NULL, NULL, %s, 's3-primary')",
            (sec_tok, inc_id, audited_cls),
        ).fetchone()
        assert ev is not None and int(ev[0]) >= 2 and int(ev[1]) >= 1
        with _raises_semantic(
            "GS409",
            r"(security incident .* cannot be deleted|class delete policy is no_delete.*cannot be deleted)",
        ):
            conn.execute("""DELETE FROM "Meta"."Objs" WHERE "ID" = %s""", (inc_id,))
