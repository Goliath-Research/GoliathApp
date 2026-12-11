"""OpenBao integration (GP-32 B): Transit field-key wrapping and rotation (G1), production
refusal of local providers in the database (G8), short-lived database logins (G2), ledger
anchors outside the database (G7) and storage-credential issuance in the ledger (G6).

Runs against a real OpenBao (CI starts one with scripts/ci/start_openbao.sh) and the CI
PostgreSQL. The root token only bootstraps deploy/openbao/configure.sh; every assertion
uses the scoped AppRole tokens the platform runs with.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from typing import Any, Iterator
import uuid

import psycopg
from psycopg.rows import dict_row
import pytest

from goliath_app.security import providers as prov
from goliath_app.security.db_credentials import (
    DatabaseLoginPolicyError,
    IssuedDatabaseLogins,
    enforce_non_owner_login,
)
from goliath_app.security.openbao import OpenBaoClient, OpenBaoConfig, OpenBaoTransitKeyProvider
from goliath_app.security.providers import SecretProviderError
from goliath_app.security.vault_ops import (
    anchor_ledgers_to_vault,
    rotate_kek_and_rewrap,
    verify_ledgers_against_vault,
)
from workflow_engine.tests.helpers.portal_session_test_helpers import (
    grant_organization_admin,
    open_session_token,
)

REPO = Path(__file__).resolve().parents[2]
APPLY_SH = REPO / "workflow_engine" / "sql_pg" / "apply_schema.sh"
CONFIGURE_SH = REPO / "deploy" / "openbao" / "configure.sh"
ISSUER_SQL = REPO / "deploy" / "openbao" / "postgres_issuer_role.sql"
VAULT_DB = "goliathapp_vault_test"

BAO_ADDR = os.environ.get("GOLIATH_TEST_OPENBAO_ADDR", "").strip()
BAO_CACERT = os.environ.get("GOLIATH_TEST_OPENBAO_CACERT", "").strip()
BAO_ROOT_FILE = os.environ.get("GOLIATH_TEST_OPENBAO_ROOT_TOKEN_FILE", "").strip()

if not (BAO_ADDR and BAO_ROOT_FILE):
    if os.environ.get("GOLIATH_REQUIRE_OPENBAO_TESTS") == "1":
        raise RuntimeError("GOLIATH_REQUIRE_OPENBAO_TESTS=1 but no OpenBao test server is configured")
    pytest.skip("OpenBao test server not configured (GOLIATH_TEST_OPENBAO_ADDR)", allow_module_level=True)


def _pg_env(db: str) -> dict[str, str]:
    env = os.environ.copy()
    env["PGHOST"] = os.environ.get("POSTGRES_HOST", "localhost")
    env["PGPORT"] = os.environ.get("POSTGRES_PORT", "5432")
    env["PGUSER"] = os.environ.get("POSTGRES_USER", "postgres")
    env["PGPASSWORD"] = os.environ.get("POSTGRES_PASSWORD", "goliath_ci")
    env["PGDATABASE"] = db
    return env


def _conninfo(db: str, **over: str) -> str:
    env = _pg_env(db)
    parts = {"host": env["PGHOST"], "port": env["PGPORT"], "dbname": db,
             "user": env["PGUSER"], "password": env["PGPASSWORD"]}
    parts.update(over)
    return " ".join(f"{k}={v}" for k, v in parts.items())


def _psql(sql: str, env: dict[str, str], *extra: str) -> str:
    proc = subprocess.run(["psql", "-q", "-X", "-v", "ON_ERROR_STOP=1", "-t", "-A", *extra, "-c", sql],
                          env=env, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr or proc.stdout)
    return proc.stdout.strip()


def _root_client() -> OpenBaoClient:
    return OpenBaoClient(OpenBaoConfig(addr=BAO_ADDR, ca_cert=BAO_CACERT or None, auth_method="token",
                                       token_file=BAO_ROOT_FILE))


@pytest.fixture(scope="module")
def stack(tmp_path_factory: pytest.TempPathFactory) -> Iterator[dict[str, Any]]:
    work = tmp_path_factory.mktemp("openbao")
    os.chmod(work, 0o700)
    admin = _pg_env("postgres")
    _psql(f'DROP DATABASE IF EXISTS "{VAULT_DB}" WITH (FORCE)', admin)
    _psql(f'CREATE DATABASE "{VAULT_DB}"', admin)
    env = _pg_env(VAULT_DB)
    subprocess.run(["bash", str(APPLY_SH)], env=env, check=True, capture_output=True)
    issuer_pw = work / "issuer.pw"
    issuer_pw.write_text(secrets.token_urlsafe(24))
    os.chmod(issuer_pw, 0o600)
    subprocess.run(["psql", "-q", "-X", "-v", f"issuer_password={issuer_pw.read_text()}", "-f", str(ISSUER_SQL)],
                   env=env, check=True, capture_output=True)
    bao_env = dict(os.environ, BAO_ADDR=BAO_ADDR, BAO_TOKEN_FILE=BAO_ROOT_FILE,
                   GOLIATH_PG_ISSUER_HOST=env["PGHOST"], GOLIATH_PG_ISSUER_PORT=env["PGPORT"],
                   GOLIATH_PG_ISSUER_DB=VAULT_DB, GOLIATH_PG_ISSUER_USER="goliath_openbao",
                   GOLIATH_PG_ISSUER_PASSWORD_FILE=str(issuer_pw), GOLIATH_DB_LOGIN_TTL="5m",
                   GOLIATH_DB_LOGIN_MAX_TTL="15m")
    if BAO_CACERT:
        bao_env["BAO_CACERT"] = BAO_CACERT
    if os.environ.get("PGSSLROOTCERT"):
        bao_env["GOLIATH_PG_ISSUER_SSLROOTCERT"] = os.environ["PGSSLROOTCERT"]
    assert shutil.which("bao", path=bao_env.get("PATH")), "bao CLI must be on PATH"
    proc = subprocess.run(["bash", str(CONFIGURE_SH)], env=bao_env, capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    # Idempotent: a second run changes nothing and succeeds.
    assert subprocess.run(["bash", str(CONFIGURE_SH)], env=bao_env, capture_output=True).returncode == 0
    yield {"work": work, "env": env}


def _approle_env(stack: dict[str, Any], role: str, **extra: str) -> dict[str, str]:
    root = _root_client()
    role_id = root.request("GET", f"auth/approle/role/{role}/role-id")["data"]["role_id"]
    secret_id = root.request("POST", f"auth/approle/role/{role}/secret-id", {})["data"]["secret_id"]
    sid = stack["work"] / f"{role}.sid"
    sid.write_text(secret_id)
    os.chmod(sid, 0o600)
    env = {"GOLIATH_OPENBAO_ADDR": BAO_ADDR, "GOLIATH_OPENBAO_ROLE_ID": role_id,
           "GOLIATH_OPENBAO_SECRET_ID_FILE": str(sid)}
    if BAO_CACERT:
        env["GOLIATH_OPENBAO_CACERT"] = BAO_CACERT
    env.update(extra)
    return env


def _security_admin(conn: psycopg.Connection[Any], env: dict[str, str]) -> str:
    suffix = uuid.uuid4().hex[:8]
    psql = lambda sql: _psql(sql, env)  # noqa: E731
    user = conn.execute(
        """INSERT INTO "RBAC"."Users" ("FullName", email, "Active") VALUES (%s, %s, 1) RETURNING "ID" """,
        (f"Vault Admin {suffix}", f"vault-{suffix}@test.example"),
    ).fetchone()
    assert user
    org = conn.execute("SELECT * FROM portal.sp_organization_create(%s)", (f"VaultOrg-{suffix}",)).fetchone()
    assert org
    grant_organization_admin(psql, int(org[0]), int(user[0]))
    role = conn.execute("""INSERT INTO "RBAC"."Roles" ("Name", "BypassScope") VALUES (%s, false) RETURNING "ID" """,
                        (f"vault_admin_{suffix}",)).fetchone()
    assert role
    conn.execute(
        """INSERT INTO "RBAC"."Role_Permissions" ("RoleID", "PermissionID")
           SELECT %s, p."ID" FROM "RBAC"."Permissions" p WHERE p."Name" = 'platform.security.admin'
           ON CONFLICT DO NOTHING""",
        (role[0],),
    )
    conn.execute(
        """INSERT INTO "RBAC"."UserRoleGrants" ("UserID", "RoleID", "GrantType", "ScopeID", "Active", "GrantedAtUtc")
           VALUES (%s, %s, 'SCOPED', %s, true, now())""",
        (user[0], role[0], org[1]),
    )
    return open_session_token(psql, int(user[0]), scope_id=int(org[1]), role_id=int(role[0]))


def test_transit_field_keys_rotate_and_rewrap_with_scoped_tokens(stack: dict[str, Any]) -> None:
    """G1: data keys wrapped by OpenBao Transit; rotation re-wraps every stored key (audited)."""
    portal = prov.key_provider_from_env(_approle_env(stack, "goliath-portal"))
    admin = prov.key_provider_from_env(_approle_env(stack, "goliath-key-admin"))
    assert isinstance(portal, OpenBaoTransitKeyProvider)
    dek = secrets.token_bytes(32)
    key_id = f"dk-{uuid.uuid4().hex[:10]}"
    wrapped = portal.wrap_key(dek, aad=key_id.encode())  # wrapped keys are bound to their id
    assert wrapped.wrapped_key_b64.startswith("vault:v")
    assert portal.unwrap_key(wrapped.wrapped_key_b64, kek_version=wrapped.kek_version, aad=key_id.encode()) == dek
    with pytest.raises(SecretProviderError):
        portal.unwrap_key(wrapped.wrapped_key_b64, kek_version=wrapped.kek_version, aad=b"dk-other")
    with pytest.raises(SecretProviderError, match="HTTP 403"):
        portal.rotate_kek()  # the portal can wrap but never rotate

    with psycopg.connect(_conninfo(VAULT_DB), autocommit=True) as conn:
        token = _security_admin(conn, stack["env"])
        conn.execute(
            "SELECT * FROM portal.sp_session_data_key_register(%s, %s, %s, 'meta_field', 'openbao', 'transit/goliath-kek', %s, %s)",
            (token, key_id, "subject-1", wrapped.kek_version, wrapped.wrapped_key_b64),
        )
        before = admin.active_kek_version()
        report = rotate_kek_and_rewrap(conn, token, admin, aad_for=str.encode)
        assert report.previous_version == before and report.active_version != before
        assert key_id in report.rewrapped
        row = conn.execute("SELECT kek_version, wrapped_key_b64 FROM portal.data_key WHERE data_key_id = %s",
                           (key_id,)).fetchone()
        assert row and row[0] == report.active_version and str(row[1]).startswith(f"vault:{report.active_version}:")
        assert portal.unwrap_key(str(row[1]), kek_version=str(row[0]), aad=key_id.encode()) == dek
        audit = conn.execute(
            "SELECT count(*) FROM portal.security_admin_audit WHERE action_code = 'data_key.rewrap' AND payload->>'data_key_id' = %s",
            (key_id,),
        ).fetchone()
        assert audit and audit[0] == 1


def test_retiring_old_kek_versions_blocks_old_ciphertexts(stack: dict[str, Any]) -> None:
    root = _root_client()
    name = f"retire-{uuid.uuid4().hex[:8]}"
    root.request("POST", f"transit/keys/{name}", {"type": "aes256-gcm96"})
    kp = OpenBaoTransitKeyProvider(root, key_name=name)
    old = kp.wrap_key(b"k" * 32)
    kp.rotate_kek()
    moved = kp.rewrap_key(old.wrapped_key_b64, kek_version=old.kek_version)
    assert moved.kek_version == "v2"
    kp.retire_versions_below("v2")
    with pytest.raises(SecretProviderError):
        kp.unwrap_key(old.wrapped_key_b64, kek_version="v1")
    assert kp.unwrap_key(moved.wrapped_key_b64, kek_version="v2") == b"k" * 32


def test_production_database_refuses_local_data_keys(stack: dict[str, Any]) -> None:
    """G8 in the database: goliath.environment=production refuses non-production provider kinds."""
    with psycopg.connect(_conninfo(VAULT_DB), autocommit=True) as conn:
        conn.execute("SET goliath.environment = 'production'")
        with pytest.raises(psycopg.Error, match="KEY_PROVIDER_NOT_ALLOWED_IN_PRODUCTION"):
            conn.execute(
                "INSERT INTO portal.data_key (data_key_id, purpose, provider_kind, provider_ref, kek_version) "
                "VALUES (%s, 'meta_field', 'local', 'file', 'v1')", (f"dk-{uuid.uuid4().hex[:8]}",),
            )
        conn.execute(
            "INSERT INTO portal.data_key (data_key_id, purpose, provider_kind, provider_ref, kek_version) "
            "VALUES (%s, 'meta_field', 'openbao', 'transit/goliath-kek', 'v1')", (f"dk-{uuid.uuid4().hex[:8]}",),
        )
        conn.execute("RESET goliath.environment")
        with pytest.raises(psycopg.Error, match="fk_portal_data_key_provider_kind"):
            conn.execute(
                "INSERT INTO portal.data_key (data_key_id, purpose, provider_kind, provider_ref, kek_version) "
                "VALUES (%s, 'meta_field', 'unregistered', 'x', 'v1')", (f"dk-{uuid.uuid4().hex[:8]}",),
            )


def test_gateway_runs_on_short_lived_issued_logins(stack: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    """G2: the gateway connects with OpenBao-issued goliath_gateway logins, never the owner login."""
    from rest.db.postgres import PostgresGatewayDb

    logins = IssuedDatabaseLogins(prov.secret_provider_from_env(_approle_env(stack, "goliath-gateway")), "goliath-gateway")
    cred = logins.current()
    assert cred.username.startswith("v-") and 0 < cred.lease_duration_seconds <= 300
    monkeypatch.setenv("GOLIATH_ENV", "production")
    conninfo = f"postgresql://{stack['env']['PGHOST']}:{stack['env']['PGPORT']}/{VAULT_DB}"
    db = PostgresGatewayDb(conninfo, db_logins=logins)
    try:
        row = db._fetch_one("SELECT current_user AS u, pg_has_role(current_user, 'goliath_gateway', 'MEMBER') AS m")
        assert row and row["u"] == cred.username and row["m"] is True
        with pytest.raises(psycopg.Error):
            db._fetch_one("SELECT count(*) AS n FROM portal.storage_access_audit")  # no direct table access
    finally:
        db.close()
    with psycopg.connect(_conninfo(VAULT_DB), row_factory=dict_row) as owner:
        with pytest.raises(DatabaseLoginPolicyError, match="schema-owner"):
            enforce_non_owner_login(owner)
    with pytest.raises(SecretProviderError, match="HTTP 403"):
        logins.provider.issue_database_credential("goliath-portal")  # gateway policy is scoped
    _root_client().request("PUT", "sys/leases/revoke", {"lease_id": cred.lease_id})
    gone = _psql(f"SELECT count(*) FROM pg_roles WHERE rolname = '{cred.username}'", stack["env"])
    assert gone == "0"


def test_ledger_anchors_live_in_the_vault_and_detect_tampering(stack: dict[str, Any]) -> None:
    """G7: checkpoints are written create-only to KV v2; rewriting the database copy is detected."""
    writer = prov.secret_provider_from_env(_approle_env(stack, "goliath-anchor-writer"))
    verifier = prov.secret_provider_from_env(_approle_env(stack, "goliath-anchor-verifier"))
    target = f"ci-{uuid.uuid4().hex[:6]}"
    with psycopg.connect(_conninfo(VAULT_DB), autocommit=True) as conn:
        token = _security_admin(conn, stack["env"])
        first = anchor_ledgers_to_vault(conn, token, writer, target_name=target)
        assert first["version"] == 1
        with pytest.raises(SecretProviderError):
            writer.write_secret(first["path"], {"anchor_id": 0}, cas=1)  # create-only: no overwrite
        with pytest.raises(SecretProviderError, match="HTTP 403"):
            writer.read_secret(first["path"])  # the writer cannot read back
        results = verify_ledgers_against_vault(conn, verifier, target_name=target)
        assert [r.status for r in results] == ["MATCH"]

        # Someone with database access rewrites the stored anchor row: the vault copy disagrees.
        conn.execute("ALTER TABLE portal.ledger_anchor DISABLE TRIGGER USER")
        conn.execute("UPDATE portal.ledger_anchor SET checkpoint_hash_sha256 = repeat('0', 64) WHERE anchor_id = %s",
                     (first["anchor_id"],))
        conn.execute("ALTER TABLE portal.ledger_anchor ENABLE TRIGGER USER")
        assert [r.status for r in verify_ledgers_against_vault(conn, verifier, target_name=target)] == [
            "ANCHOR_ROW_MISMATCH"
        ]
    row = _psql(f"SELECT target_kind FROM portal.ledger_anchor WHERE anchor_id = {first['anchor_id']}", stack["env"])
    assert row == "openbao_kv"


def _lease_worker(stack: dict[str, Any]) -> tuple[Any, int, Any]:
    from rest.db.base import WorkerCallAuth
    from rest.db.postgres import PostgresGatewayDb
    from workflow_engine.tests.helpers.pg_integration import seed_minimal_workflow, start_instance

    env = stack["env"]
    dsn = f"postgresql://{env['PGUSER']}:{env['PGPASSWORD']}@{env['PGHOST']}:{env['PGPORT']}/{VAULT_DB}"
    version_id, worker_id, identity = seed_minimal_workflow(dsn)
    instance_id = start_instance(dsn, version_id)
    node_exec = int(_psql(f"SELECT id FROM wf.node_execution WHERE workflow_instance_id = {instance_id} ORDER BY id LIMIT 1", env))
    _psql(f"DELETE FROM wf.task_lease WHERE node_execution_id = {node_exec}; "
          f"INSERT INTO wf.task_lease (node_execution_id, worker_id, lease_expires_at_utc) "
          f"VALUES ({node_exec}, {worker_id}, now() + interval '10 minutes')", env)
    db = PostgresGatewayDb(dsn)
    opened = db.worker_open_session(identity, "127.0.0.1")
    auth = WorkerCallAuth(worker_id=worker_id, session_token=str(opened["session_token"]),
                          identity_token=identity, client_ip="127.0.0.1")
    return db, node_exec, auth


def test_storage_credentials_are_issued_through_the_ledger(stack: dict[str, Any]) -> None:
    """G6: the ledger records each issuance before the secret leaves the vault; reconciliation pairs accesses."""
    from rest.gateway import RestGateway

    root = _root_client()
    name = f"vault-ep-{uuid.uuid4().hex[:6]}"
    other_name = f"vault-ep-other-{uuid.uuid4().hex[:6]}"
    root.request("POST", f"goliath-kv/data/storage/{name}", {"data": {"accessKeyId": "AKIA-TEST", "secretAccessKey": "s3cr3t"}, "options": {"cas": 0}})
    root.request("POST", f"goliath-kv/data/storage/{other_name}", {"data": {"accessKeyId": "AKIA-OTHER", "secretAccessKey": "other-s3cr3t"}, "options": {"cas": 0}})
    env = stack["env"]
    secret_json = json.dumps({"authMode": "vault_ref", "secretRef": f"kv:storage/{name}"})
    other_secret_json = json.dumps({"authMode": "vault_ref", "secretRef": f"kv:storage/{other_name}"})
    _psql(f"""INSERT INTO cfg.credential (name, status, content_hash, provider, auth_mode, secret_json)
              VALUES ('{name}', 'published', md5('{name}'), 's3', 'vault_ref', '{secret_json}'::jsonb),
                     ('{other_name}', 'published', md5('{other_name}'), 's3', 'vault_ref', '{other_secret_json}'::jsonb);
              INSERT INTO cfg.storage_endpoint (name, status, content_hash, provider, location_json, credential_name)
              VALUES ('{name}', 'published', md5('{name}'), 's3', '{{"bucket": "lab-bucket", "prefix": "runs/"}}'::jsonb, '{name}'),
                     ('{other_name}', 'published', md5('{other_name}'), 's3', '{{"bucket": "other-bucket", "prefix": "runs/"}}'::jsonb, '{other_name}');""", env)
    db, node_exec, auth = _lease_worker(stack)
    _psql(f"UPDATE wf.node_execution SET input_json = jsonb_build_object('storageEndpointName', '{name}') WHERE id = {node_exec}", env)
    try:
        gw = RestGateway(db, secret_provider=prov.secret_provider_from_env(_approle_env(stack, "goliath-gateway")))
        with pytest.raises(Exception, match="not authorized"):
            gw.dispatch("POST", "/v1/workers/storage/credentials",
                        {"storage_endpoint_name": other_name, "node_execution_id": node_exec}, worker_auth=auth)
        db.worker_record_storage_access(auth, storage_endpoint_name=other_name, provider="s3", operation="read",
                                        bucket_or_container="other-bucket", object_key="runs/quiet.txt",
                                        correlation_id="quiet-window-0001", node_execution_id=node_exec)
        quiet_findings = _psql("SELECT string_agg(finding || '=' || correlation_id, ',') "
                               f"FROM portal.fn_storage_credential_reconciliation() WHERE storage_endpoint_name = '{other_name}'", env)
        assert quiet_findings == "access_without_issuance=quiet-window-0001"

        status, body = gw.dispatch("POST", "/v1/workers/storage/credentials",
                                   {"storage_endpoint_name": name, "node_execution_id": node_exec}, worker_auth=auth)
        assert status == 200, body
        assert body["credentials"] == {"accessKeyId": "AKIA-TEST", "secretAccessKey": "s3cr3t"}
        corr = body["correlation_id"]
        ledger = _psql(f"SELECT operation || ':' || outcome || ':' || bucket_or_container || ':' || object_key "
                       f"FROM portal.storage_access_audit WHERE correlation_id = '{corr}'", env)
        assert ledger == "credential_issue:allowed:lab-bucket:runs/"
        recon = _psql("SELECT finding FROM portal.fn_storage_credential_reconciliation() "
                      f"WHERE correlation_id = '{corr}'", env)
        assert recon == "issued_not_used"
        db.worker_record_storage_access(auth, storage_endpoint_name=name, provider="s3", operation="read",
                                        bucket_or_container="lab-bucket", object_key="runs/a.txt",
                                        correlation_id=corr, node_execution_id=node_exec)
        db.worker_record_storage_access(auth, storage_endpoint_name=name, provider="s3", operation="read",
                                        bucket_or_container="lab-bucket", object_key="runs/b.txt",
                                        correlation_id="not-issued-0001", node_execution_id=node_exec)
        findings = _psql("SELECT string_agg(finding || '=' || correlation_id, ',' ORDER BY finding) "
                         f"FROM portal.fn_storage_credential_reconciliation() WHERE storage_endpoint_name = '{name}'", env)
        assert findings == "access_without_issuance=not-issued-0001"

        # A worker without a lease on the node gets nothing, and no secret is read.
        _psql(f"DELETE FROM wf.task_lease WHERE node_execution_id = {node_exec}", env)
        with pytest.raises(Exception, match="no active lease"):
            gw.dispatch("POST", "/v1/workers/storage/credentials",
                        {"storage_endpoint_name": name, "node_execution_id": node_exec}, worker_auth=auth)
        grants = _psql("SELECT has_function_privilege('goliath_portal', "
                       "'portal.fn_storage_credential_reconciliation(timestamptz)', 'EXECUTE')", env)
        assert grants == "f"
    finally:
        db.close()
