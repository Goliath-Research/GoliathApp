"""Phase 2 (W11-W15) PostgreSQL integration tests: key management, restricted fields, shredding, anchoring."""

from __future__ import annotations

import base64
import json
import os
import subprocess
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

import psycopg
import pytest

from goliath_app.security import (
    KeyProviderSecurityError,
    LocalKeyProvider,
    REDACTED_PLACEHOLDER,
    SHREDDED_PLACEHOLDER,
    compute_blind_index,
    decrypt_storage_object_bytes,
    encrypt_restricted_fields,
    encrypt_storage_object_bytes,
    meta_obj_get_decrypted,
    meta_obj_insert_encrypted,
    meta_obj_update_encrypted,
    storage_object_key_issue,
    storage_object_key_release,
)
from goliath_app.security.vault_ops import rotate_kek_and_rewrap
from rest.db.base import StorageKeyAccessError, WorkerCallAuth
from rest.db.postgres import PostgresGatewayDb
from rest.gateway import RestGateway
from workflow_engine.tests.helpers.pg_integration import seed_minimal_workflow, start_instance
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
def phase2_db() -> tuple[dict[str, str], str]:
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


def test_w11_to_w15_end_to_end(phase2_db: tuple[dict[str, str], str]) -> None:
    env, conninfo = phase2_db
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    suffix = uuid.uuid4().hex[:8]

    with psycopg.connect(conninfo, autocommit=True) as conn:
        admin_user = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                   VALUES (%s, %s, 1) RETURNING "ID" """,
                (f"Sec Admin {suffix}", f"p2-{suffix}@test.example"),
            ))
        )
        org_row = conn.execute(
            "SELECT * FROM portal.sp_organization_create(%s)",
            (f"Phase2Org-{suffix}",),
        ).fetchone()
        assert org_row is not None
        org_id, scope_id = int(org_row[0]), int(org_row[1])
        grant_organization_admin(psql, org_id, admin_user)

        sec_role = int(
            _fetch_scalar(conn.execute(
                """INSERT INTO "RBAC"."Roles" ("Name", "BypassScope")
                   VALUES (%s, false) RETURNING "ID" """,
                (f"p2_admin_{suffix}",),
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
               VALUES (%s, %s, 'SCOPED', %s, true, now())""",
            (admin_user, sec_role, scope_id),
        )
        tok = open_session_token(psql, admin_user, scope_id=scope_id, role_id=sec_role)

        # W11/W12: Register subject DEK & enforce restricted field ciphertext trigger
        entity_cls = int(
            _fetch_scalar(conn.execute("""SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = 'platform/Entity'"""))
        )
        text_dt = int(
            _fetch_scalar(conn.execute("""SELECT id FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0'"""))
        )
        subj_cls = f"test/ProtectedSubject_{suffix}"
        conn.execute("""INSERT INTO "Meta"."Classes" ("Name", "ParentID") VALUES (%s, %s)""", (subj_cls, entity_cls))
        conn.execute("""SELECT "Meta".sp_backfill_all_class_hierarchies()""")
        subj_cls_id = int(
            _fetch_scalar(conn.execute("""SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = %s""", (subj_cls,)))
        )
        conn.execute(
            """INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Sensitivity")
               VALUES (%s, 'SecretId', %s, true, 'restricted')""",
            (subj_cls_id, text_dt),
        )

        # Plaintext write to restricted field must be refused
        with _raises_semantic("GS400", "restricted field SecretId must store AES-256-GCM ciphertext envelope"):
            conn.execute(
                "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                (tok, subj_cls, '{"SecretId":"PLAINTEXT-SSN-123"}'),
            )

        dek_id = f"dk-{suffix}"
        dek_bytes = os.urandom(32)
        conn.execute(
            "SELECT * FROM portal.sp_session_data_key_register(%s, %s, %s, 'meta_field', 'local', 'kek-local-1', 'v1', 'd3JhcHBlZA==')",
            (tok, dek_id, f"subj-{suffix}"),
        )

        enc_doc = encrypt_restricted_fields(
            {"SecretId": "999-00-1234"},
            restricted_fields={"SecretId"},
            data_key=dek_bytes,
            data_key_id=dek_id,
            class_name=subj_cls,
        )
        import json

        obj_id = int(
            _fetch_scalar(conn.execute(
                "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
                (tok, subj_cls, json.dumps(enc_doc)),
            ))
        )
        assert obj_id > 0

        # No plaintext in ObjValues or ObjValuesHistory
        leaks = _fetch_scalar(conn.execute(
            """SELECT count(*) FROM "Meta"."ObjValues" WHERE "Data"::text LIKE '%999-00-1234%'"""
        ))
        hist_leaks = _fetch_scalar(conn.execute(
            """SELECT count(*) FROM "Meta"."ObjValuesHistory"
               WHERE COALESCE("DataAfter"::text, '') LIKE '%999-00-1234%'"""
        ))
        assert int(leaks) == 0 and int(hist_leaks) == 0

        # Keyed blind index lookup
        token_hex = compute_blind_index("999-00-1234", blind_index_key=dek_bytes, class_name=subj_cls, field_name="SecretId")
        conn.execute(
            "SELECT portal.sp_session_blind_index_upsert(%s, %s, %s, 'SecretId', %s, %s)",
            (tok, obj_id, subj_cls, token_hex, dek_id),
        )
        found = conn.execute(
            "SELECT obj_id FROM portal.sp_session_blind_index_lookup(%s, %s, 'SecretId', %s)",
            (tok, subj_cls, token_hex),
        ).fetchall()
        assert [int(r[0]) for r in found] == [obj_id]

        # W13: Encrypted credential storage + step-up rotation
        conn.execute(
            """SELECT portal.sp_session_credential_rotate(%s, %s, '2', 's3', 'credential_ref', %s::jsonb, %s)""",
            (tok, f"cred-{suffix}", json.dumps(enc_doc["SecretId"]), dek_id),
        )

        # W14: ShredSubject destroys key, logs shred ledger, preserves ledger integrity, and replay works
        shredded = conn.execute(
            "SELECT data_key_id, shred_id FROM portal.sp_session_shred_subject(%s, %s, NULL, 'erasure test')",
            (tok, f"subj-{suffix}"),
        ).fetchall()
        assert len(shredded) == 1
        assert conn.execute("SELECT * FROM portal.fn_ledger_verify_all()").fetchall() == []

        # Simulate backup restore re-activating key, then replay shred ledger
        conn.execute(
            "UPDATE portal.data_key SET status = 'ACTIVE', wrapped_key_b64 = 'restored' WHERE data_key_id = %s",
            (dek_id,),
        )
        replayed = int(_fetch_scalar(conn.execute("SELECT portal.sp_replay_shred_ledger()")))
        assert replayed == 1
        status_after = conn.execute(
            "SELECT status, wrapped_key_b64 FROM portal.data_key WHERE data_key_id = %s",
            (dek_id,),
        ).fetchone()
        assert status_after is not None and status_after[0] == "DESTROYED" and status_after[1] is None

        # W15: External anchor record + rewrite detection when owner disables triggers
        anchor = conn.execute(
            "SELECT anchor_id FROM portal.sp_session_ledger_anchor_record(%s, 'worm-bucket', 'object_storage_worm', 'etag-1')",
            (tok,),
        ).fetchone()
        assert anchor is not None
        anchor_id = int(anchor[0])
        comp_ok = conn.execute(
            "SELECT status FROM portal.sp_session_ledger_anchor_compare(%s, %s)",
            (tok, anchor_id),
        ).fetchall()
        assert comp_ok and all(str(r[0]) == "MATCH" for r in comp_ok)

        # Tamper shred_ledger row hash directly after disabling triggers, then verify Compare detects it.
        # Rolled back afterwards (as in test_platform_history_ledger.py) so the shared test DB keeps a valid chain.
        with conn.transaction(force_rollback=True):
            conn.execute("ALTER TABLE portal.shred_ledger DISABLE TRIGGER ALL")
            conn.execute(
                "UPDATE portal.shred_ledger SET row_hash = decode(repeat('00', 32), 'hex') WHERE data_key_id = %s",
                (dek_id,),
            )
            conn.execute("ALTER TABLE portal.shred_ledger ENABLE TRIGGER ALL")
            comp_bad = conn.execute(
                "SELECT ledger_name, status FROM portal.sp_session_ledger_anchor_compare(%s, %s) WHERE ledger_name = 'portal.shred_ledger'",
                (tok, anchor_id),
            ).fetchone()
            assert comp_bad is not None and comp_bad[1] in ("REWRITTEN", "CHAIN_BROKEN")
        assert conn.execute("SELECT * FROM portal.fn_ledger_verify_all()").fetchall() == []


def test_g1_restricted_meta_fields_live_encrypt_decrypt_and_fail_closed(
    phase2_db: tuple[dict[str, str], str],
    tmp_path: Path,
) -> None:
    """G1 end-to-end: encrypt restricted Meta fields on write, decrypt only for authorized readers,
    audit reads, survive KEK rotation, and fail closed on unauthorized access or provider errors.
    """
    import base64
    import json

    env, conninfo = phase2_db
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    suffix = uuid.uuid4().hex[:8]

    kek_file = tmp_path / f"g1-kek-{suffix}.json"
    kek_file.write_text(
        json.dumps({"active_version": "v1", "keys": {"v1": base64.b64encode(os.urandom(32)).decode()}}),
        encoding="utf-8",
    )
    provider = LocalKeyProvider(kek_file)

    with psycopg.connect(conninfo, autocommit=True) as conn:
        org_row = conn.execute(
            "SELECT * FROM portal.sp_organization_create(%s)",
            (f"G1Org-{suffix}",),
        ).fetchone()
        assert org_row is not None
        org_id, scope_id = int(org_row[0]), int(org_row[1])

        def _make_user_with_perms(label: str, perms: tuple[str, ...]) -> tuple[int, str]:
            uid = int(
                _fetch_scalar(
                    conn.execute(
                        """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                           VALUES (%s, %s, 1) RETURNING "ID" """,
                        (f"{label} {suffix}", f"g1-{label}-{suffix}@test.example"),
                    )
                )
            )
            rid = int(
                _fetch_scalar(
                    conn.execute(
                        """INSERT INTO "RBAC"."Roles" ("Name", "BypassScope")
                           VALUES (%s, false) RETURNING "ID" """,
                        (f"g1_{label}_{suffix}",),
                    )
                )
            )
            for perm in perms:
                conn.execute(
                    """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
                       SELECT %s, p."ID" FROM "RBAC"."Permissions" p WHERE p."Name" = %s
                       ON CONFLICT DO NOTHING""",
                    (rid, perm),
                )
            conn.execute(
                """INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
                   VALUES (%s, %s, 'SCOPED', %s, true, now())""",
                (uid, rid, scope_id),
            )
            return uid, open_session_token(psql, uid, scope_id=scope_id, role_id=rid)

        admin_uid, admin_tok = _make_user_with_perms(
            "admin",
            (
                "platform.security.admin",
                "meta.schema.read",
                "meta.object.read",
                "meta.object.write",
                "meta.restricted.read",
            ),
        )
        grant_organization_admin(psql, org_id, admin_uid)

        _, basic_reader_tok = _make_user_with_perms(
            "basic",
            ("meta.schema.read", "meta.object.read"),
        )
        _, no_read_tok = _make_user_with_perms(
            "noread",
            ("meta.schema.read",),
        )

        entity_cls = int(
            _fetch_scalar(conn.execute("""SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = 'platform/Entity'"""))
        )
        text_dt = int(
            _fetch_scalar(
                conn.execute(
                    """SELECT id FROM wf.data_type WHERE name = 'platform/security/Text' AND version = '1.0'"""
                )
            )
        )
        cls_name = f"test/G1Subject_{suffix}"
        conn.execute(
            """INSERT INTO "Meta"."Classes" ("Name", "ParentID", "AuditReads") VALUES (%s, %s, false)""",
            (cls_name, entity_cls),
        )
        conn.execute("""SELECT "Meta".sp_backfill_all_class_hierarchies()""")
        cls_id = int(_fetch_scalar(conn.execute("""SELECT "ID" FROM "Meta"."Classes" WHERE "Name" = %s""", (cls_name,))))
        conn.execute(
            """INSERT INTO "Meta"."Fields" ("ClassID", "Name", "TypeID", "Required", "Sensitivity")
               VALUES (%s, 'Label', %s, true, 'none'),
                      (%s, 'NationalId', %s, true, 'restricted')""",
            (cls_id, text_dt, cls_id, text_dt),
        )

        # 1. Live write encrypts restricted field and leaves zero plaintext in ObjValues / ObjValuesHistory.
        subject_ref = f"g1-subj-{suffix}"
        obj_id = meta_obj_insert_encrypted(
            conn,
            admin_tok,
            cls_name,
            {"Label": "Subject One", "NationalId": "999-88-7777"},
            key_provider=provider,
            subject_ref=subject_ref,
        )
        assert obj_id > 0

        raw_leaks = int(
            _fetch_scalar(
                conn.execute("""SELECT count(*) FROM "Meta"."ObjValues" WHERE "Data"::text LIKE '%999-88-7777%'""")
            )
        )
        hist_leaks = int(
            _fetch_scalar(
                conn.execute(
                    """SELECT count(*) FROM "Meta"."ObjValuesHistory"
                       WHERE COALESCE("DataAfter"::text, '') LIKE '%999-88-7777%'"""
                )
            )
        )
        assert raw_leaks == 0 and hist_leaks == 0

        # 2. Authorized reader (with meta.restricted.read) receives decrypted plaintext and triggers W8 audit.
        got_auth = meta_obj_get_decrypted(conn, admin_tok, obj_id, key_provider=provider)
        assert got_auth["document"]["Label"] == "Subject One"
        assert got_auth["document"]["NationalId"] == "999-88-7777"

        audit_rows = conn.execute(
            "SELECT access_route, object_ids FROM portal.sp_session_access_audit_list(%s, %s, %s, NULL, NULL, NULL, 20)",
            (admin_tok, obj_id, cls_name),
        ).fetchall()
        assert any(r[0] == "meta.obj.get" and obj_id in r[1] for r in audit_rows)

        # 3. Reader with meta.object.read ONLY receives [REDACTED] and cannot fetch wrapped data keys.
        can_decrypt_basic = bool(
            _fetch_scalar(conn.execute("SELECT portal.sp_session_can_decrypt_restricted(%s, %s)", (basic_reader_tok, obj_id)))
        )
        assert can_decrypt_basic is False
        got_basic = meta_obj_get_decrypted(conn, basic_reader_tok, obj_id, key_provider=provider)
        assert got_basic["document"]["Label"] == "Subject One"
        assert got_basic["document"]["NationalId"] == REDACTED_PLACEHOLDER

        raw_doc = _fetch_scalar(
            conn.execute("SELECT document FROM portal.sp_session_meta_obj_get(%s, %s)", (admin_tok, obj_id))
        )
        dk_id = str(raw_doc["NationalId"]["data_key_id"])
        with _raises_semantic("GS403", "permission denied for data key access"):
            conn.execute("SELECT * FROM portal.sp_session_data_key_get(%s, %s)", (basic_reader_tok, dk_id))

        # 4. User without meta.object.read is denied outright.
        with _raises_semantic("GS403", "denied"):
            meta_obj_get_decrypted(conn, no_read_tok, obj_id, key_provider=provider)

        # 5. Live update encrypts new restricted value; KEK rotation + rewrap preserves decryptability.
        meta_obj_update_encrypted(
            conn,
            admin_tok,
            obj_id,
            {"Label": "Subject One", "NationalId": "111-22-3333"},
            key_provider=provider,
            subject_ref=subject_ref,
        )
        assert (
            int(
                _fetch_scalar(
                    conn.execute("""SELECT count(*) FROM "Meta"."ObjValues" WHERE "Data"::text LIKE '%111-22-3333%'""")
                )
            )
            == 0
        )

        report = rotate_kek_and_rewrap(conn, admin_tok, provider, aad_for=str.encode)
        assert report.active_version == "v2"
        got_after_rot = meta_obj_get_decrypted(conn, admin_tok, obj_id, key_provider=provider)
        assert got_after_rot["document"]["Label"] == "Subject One"
        assert got_after_rot["document"]["NationalId"] == "111-22-3333"

        # 6. KeyProvider failure fails closed on authorized read (unconfigured env -> KeyProviderSecurityError).
        with pytest.raises(KeyProviderSecurityError):
            meta_obj_get_decrypted(conn, admin_tok, obj_id, env={})

        # 7. Crypto-shredding makes authorized read return [SHREDDED] while ledgers still verify.
        shredded = conn.execute(
            "SELECT data_key_id FROM portal.sp_session_shred_subject(%s, %s, NULL, 'g1 erasure test')",
            (admin_tok, subject_ref),
        ).fetchall()
        assert len(shredded) >= 1
        got_shredded = meta_obj_get_decrypted(conn, admin_tok, obj_id, key_provider=provider)
        assert got_shredded["document"]["NationalId"] == SHREDDED_PLACEHOLDER
        assert conn.execute("SELECT * FROM portal.fn_ledger_verify_all()").fetchall() == []


def test_g3_storage_object_data_keys_and_lease_bound_release(
    phase2_db: tuple[dict[str, str], str],
    tmp_path: Path,
) -> None:
    """G3 live integration: storage_object data keys, lease-bound worker release,
    expired/wrong-lease/wrong-scope denial, KEK rotation, crypto-shredding, and audit logging.
    """
    env, conninfo = phase2_db
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    suffix = uuid.uuid4().hex[:8]
    ep_name = f"g3-ep-{suffix}"
    other_ep_name = f"g3-other-{suffix}"

    kek_file = tmp_path / f"g3-kek-{suffix}.json"
    kek_file.write_text(
        json.dumps({"active_version": "v1", "keys": {"v1": base64.b64encode(os.urandom(32)).decode()}}),
        encoding="utf-8",
    )
    provider = LocalKeyProvider(kek_file)
    dsn = conninfo

    with psycopg.connect(conninfo, autocommit=True) as conn:
        org_row = conn.execute(
            "SELECT * FROM portal.sp_organization_create(%s)",
            (f"G3Org-{suffix}",),
        ).fetchone()
        assert org_row is not None
        org_id, scope_id = int(org_row[0]), int(org_row[1])

        def _make_user_with_perms(label: str, perms: tuple[str, ...]) -> tuple[int, str]:
            uid = int(
                _fetch_scalar(
                    conn.execute(
                        """INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
                           VALUES (%s, %s, 1) RETURNING "ID" """,
                        (f"G3 {label} {suffix}", f"g3-{label}-{suffix}@test.example"),
                    )
                )
            )
            rid = int(
                _fetch_scalar(
                    conn.execute(
                        """INSERT INTO "RBAC"."Roles" ("Name", "BypassScope")
                           VALUES (%s, false) RETURNING "ID" """,
                        (f"g3_{label}_{suffix}",),
                    )
                )
            )
            for perm in perms:
                conn.execute(
                    """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
                       SELECT %s, p."ID" FROM "RBAC"."Permissions" p WHERE p."Name" = %s
                       ON CONFLICT DO NOTHING""",
                    (rid, perm),
                )
            conn.execute(
                """INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
                   VALUES (%s, %s, 'SCOPED', %s, true, now())""",
                (uid, rid, scope_id),
            )
            return uid, open_session_token(psql, uid, scope_id=scope_id, role_id=rid)

        admin_uid, admin_tok = _make_user_with_perms(
            "admin",
            (
                "platform.security.admin",
                "meta.schema.read",
                "meta.object.read",
                "meta.object.write",
                "meta.restricted.read",
            ),
        )
        grant_organization_admin(psql, org_id, admin_uid)
        _, reader_tok = _make_user_with_perms("basic", ("meta.object.read",))

        conn.execute(
            """INSERT INTO cfg.storage_endpoint (name, status, content_hash, provider, location_json)
               VALUES (%s, 'published', md5(%s), 's3', '{"bucket": "g3-bucket", "prefix": "runs/"}'::jsonb),
                      (%s, 'published', md5(%s), 's3', '{"bucket": "g3-other", "prefix": "runs/"}'::jsonb)""",
            (ep_name, ep_name, other_ep_name, other_ep_name),
        )

        # 1. Portal session issue & release + unauthorized reader / scope mismatch denial.
        portal_subject = f"g3-portal-subj-{suffix}"
        portal_issued = storage_object_key_issue(
            conn,
            admin_tok,
            storage_endpoint_name=ep_name,
            object_key="runs/portal/report.bin",
            subject_ref=portal_subject,
            key_provider=provider,
            correlation_id=f"g3-p-issue-{suffix}",
        )
        portal_env = encrypt_storage_object_bytes(
            b"portal-object-secret",
            data_key=portal_issued["data_key"],
            data_key_id=portal_issued["data_key_id"],
            storage_endpoint_name=ep_name,
            object_key="runs/portal/report.bin",
        )
        portal_released = storage_object_key_release(
            conn,
            admin_tok,
            data_key_id=portal_issued["data_key_id"],
            storage_endpoint_name=ep_name,
            object_key="runs/portal/report.bin",
            key_provider=provider,
            correlation_id=f"g3-p-rel-{suffix}",
        )
        assert decrypt_storage_object_bytes(portal_env, data_key=portal_released["data_key"]) == b"portal-object-secret"

        with _raises_semantic("GS403", "permission denied"):
            storage_object_key_release(
                conn,
                reader_tok,
                data_key_id=portal_issued["data_key_id"],
                storage_endpoint_name=ep_name,
                object_key="runs/portal/report.bin",
                key_provider=provider,
            )
        with _raises_semantic("GS403", "not bound"):
            storage_object_key_release(
                conn,
                admin_tok,
                data_key_id=portal_issued["data_key_id"],
                storage_endpoint_name=ep_name,
                object_key="runs/portal/other.bin",
                key_provider=provider,
            )

        # 2. Worker lease-bound issuance and release via RestGateway.
        version_id, worker_id, identity = seed_minimal_workflow(dsn)
        inst1 = start_instance(dsn, version_id)
        inst2 = start_instance(dsn, version_id)
        node1 = int(
            _fetch_scalar(
                conn.execute(
                    "SELECT id FROM wf.node_execution WHERE workflow_instance_id = %s ORDER BY id LIMIT 1",
                    (inst1,),
                )
            )
        )
        node2 = int(
            _fetch_scalar(
                conn.execute(
                    "SELECT id FROM wf.node_execution WHERE workflow_instance_id = %s ORDER BY id LIMIT 1",
                    (inst2,),
                )
            )
        )
        conn.execute(
            "UPDATE wf.node_execution SET input_json = jsonb_build_object('storageEndpointName', %s::text) WHERE id IN (%s, %s)",
            (ep_name, node1, node2),
        )
        conn.execute("DELETE FROM wf.task_lease WHERE node_execution_id IN (%s, %s)", (node1, node2))
        conn.execute(
            """INSERT INTO wf.task_lease (node_execution_id, worker_id, lease_expires_at_utc)
               VALUES (%s, %s, now() + interval '10 minutes'),
                      (%s, %s, now() + interval '10 minutes')""",
            (node1, worker_id, node2, worker_id),
        )

        db = PostgresGatewayDb(dsn)
        try:
            opened = db.worker_open_session(identity, "127.0.0.1")
            auth = WorkerCallAuth(
                worker_id=worker_id,
                session_token=str(opened["session_token"]),
                identity_token=identity,
                client_ip="127.0.0.1",
            )
            gw = RestGateway(db, key_provider=provider)

            worker_subject = f"g3-worker-subj-{suffix}"
            status, w_issued = gw.dispatch(
                "POST",
                "/v1/workers/storage/data-keys/issue",
                {
                    "storage_endpoint_name": ep_name,
                    "object_key": "runs/worker/artifact.bin",
                    "node_execution_id": node1,
                    "subject_ref": worker_subject,
                },
                worker_auth=auth,
            )
            assert status == 200
            w_dk_id = str(w_issued["data_key_id"])
            w_env = encrypt_storage_object_bytes(
                b"worker-leased-payload",
                data_key=base64.b64decode(w_issued["data_key_b64"]),
                data_key_id=w_dk_id,
                storage_endpoint_name=ep_name,
                object_key="runs/worker/artifact.bin",
            )

            # Same leased instance can release and decrypt.
            status, w_rel = gw.dispatch(
                "POST",
                "/v1/workers/storage/data-keys/release",
                {
                    "data_key_id": w_dk_id,
                    "storage_endpoint_name": ep_name,
                    "object_key": "runs/worker/artifact.bin",
                    "node_execution_id": node1,
                },
                worker_auth=auth,
            )
            assert status == 200
            assert decrypt_storage_object_bytes(w_env, data_key=base64.b64decode(w_rel["data_key_b64"])) == b"worker-leased-payload"

            # Different workflow instance (node2) cannot release inst1's key.
            with pytest.raises(StorageKeyAccessError) as exc_inst:
                gw.dispatch(
                    "POST",
                    "/v1/workers/storage/data-keys/release",
                    {
                        "data_key_id": w_dk_id,
                        "storage_endpoint_name": ep_name,
                        "object_key": "runs/worker/artifact.bin",
                        "node_execution_id": node2,
                    },
                    worker_auth=auth,
                )
            assert exc_inst.value.status_code == 403

            # Unauthorized endpoint denied.
            with pytest.raises(StorageKeyAccessError) as exc_ep:
                gw.dispatch(
                    "POST",
                    "/v1/workers/storage/data-keys/issue",
                    {
                        "storage_endpoint_name": other_ep_name,
                        "object_key": "runs/worker/denied.bin",
                        "node_execution_id": node1,
                    },
                    worker_auth=auth,
                )
            assert exc_ep.value.status_code == 403

            # Object outside endpoint prefix denied.
            with pytest.raises(StorageKeyAccessError) as exc_pfx:
                gw.dispatch(
                    "POST",
                    "/v1/workers/storage/data-keys/issue",
                    {
                        "storage_endpoint_name": ep_name,
                        "object_key": "other-prefix/escape.bin",
                        "node_execution_id": node1,
                    },
                    worker_auth=auth,
                )
            assert exc_pfx.value.status_code == 403

            # KEK rotation re-wraps both portal and worker storage_object keys; worker release still decrypts.
            report = rotate_kek_and_rewrap(conn, admin_tok, provider, aad_for=str.encode)
            assert report.active_version == "v2"
            assert w_dk_id in report.rewrapped
            assert portal_issued["data_key_id"] in report.rewrapped

            status, w_rel_rot = gw.dispatch(
                "POST",
                "/v1/workers/storage/data-keys/release",
                {
                    "data_key_id": w_dk_id,
                    "storage_endpoint_name": ep_name,
                    "object_key": "runs/worker/artifact.bin",
                    "node_execution_id": node1,
                },
                worker_auth=auth,
            )
            assert status == 200
            assert decrypt_storage_object_bytes(w_env, data_key=base64.b64decode(w_rel_rot["data_key_b64"])) == b"worker-leased-payload"

            # Expired lease fails closed with 403 and records outcome='denied' in storage ledger.
            conn.execute(
                "UPDATE wf.task_lease SET lease_expires_at_utc = now() - interval '1 minute' WHERE node_execution_id = %s",
                (node1,),
            )
            with pytest.raises(StorageKeyAccessError) as exc_exp:
                gw.dispatch(
                    "POST",
                    "/v1/workers/storage/data-keys/release",
                    {
                        "data_key_id": w_dk_id,
                        "storage_endpoint_name": ep_name,
                        "object_key": "runs/worker/artifact.bin",
                        "node_execution_id": node1,
                    },
                    worker_auth=auth,
                )
            assert exc_exp.value.status_code == 403

            # Restore lease, shred worker subject key, and verify fail-closed 410 DATA_KEY_DESTROYED.
            conn.execute(
                "UPDATE wf.task_lease SET lease_expires_at_utc = now() + interval '10 minutes' WHERE node_execution_id = %s",
                (node1,),
            )
            shredded = conn.execute(
                "SELECT data_key_id FROM portal.sp_session_shred_subject(%s, %s, NULL, 'g3 shred test')",
                (admin_tok, worker_subject),
            ).fetchall()
            assert any(str(r[0]) == w_dk_id for r in shredded)

            with pytest.raises(StorageKeyAccessError) as exc_shred:
                gw.dispatch(
                    "POST",
                    "/v1/workers/storage/data-keys/release",
                    {
                        "data_key_id": w_dk_id,
                        "storage_endpoint_name": ep_name,
                        "object_key": "runs/worker/artifact.bin",
                        "node_execution_id": node1,
                    },
                    worker_auth=auth,
                )
            assert exc_shred.value.status_code == 410
            assert exc_shred.value.error_code == "DATA_KEY_DESTROYED"

            # Audit ledger contains allowed + denied data_key_issue/data_key_release rows, verifies cleanly,
            # and does not create false positives in storage credential reconciliation.
            audit_ops = conn.execute(
                """SELECT operation, outcome
                   FROM portal.storage_access_audit
                   WHERE storage_endpoint_name = %s""",
                (ep_name,),
            ).fetchall()
            assert ("data_key_issue", "allowed") in audit_ops
            assert ("data_key_release", "allowed") in audit_ops
            assert ("data_key_release", "denied") in audit_ops
            recon = conn.execute(
                "SELECT finding FROM portal.fn_storage_credential_reconciliation() WHERE storage_endpoint_name = %s",
                (ep_name,),
            ).fetchall()
            assert recon == []
            assert conn.execute("SELECT * FROM portal.fn_ledger_verify_all()").fetchall() == []
        finally:
            db.close()
