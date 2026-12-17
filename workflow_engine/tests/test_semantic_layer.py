"""Integration tests for semantic layer runner (A2)."""

from __future__ import annotations

import json
import os
import re
import subprocess
import uuid
from pathlib import Path

import pytest

from workflow_engine.tests.helpers.portal_session_test_helpers import (
    create_org_with_admin,
    open_session_token,
)

SQL_PG = Path(__file__).resolve().parents[1] / "sql_pg"
APPLY_SH = SQL_PG / "apply_schema.sh"
SEED_SEMANTIC = SQL_PG / "seed_semantic_catalog.py"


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


def _psql_expect_error(sql: str, env: dict[str, str], errcode: str) -> str:
    proc = subprocess.run(
        [
            "psql",
            "-q",
            "-v",
            "ON_ERROR_STOP=1",
            "-t",
            "-A",
            "-c",
            "\\set VERBOSITY sqlstate",
            "-c",
            sql,
        ],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode != 0, "expected failure"
    combined = (proc.stderr or "") + (proc.stdout or "")
    match = re.search(r"\b(GS\d{3})\b", combined)
    assert match is not None, f"expected semantic SQLSTATE in: {combined!r}"
    assert match.group(1) == errcode, (
        f"expected SQLSTATE {errcode}, got {match.group(1)!r} in: {combined!r}"
    )
    return combined


@pytest.fixture(scope="module")
def semantic_env() -> dict[str, str]:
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
    subprocess.run(["python3", str(SEED_SEMANTIC)], env=env, check=True)
    return env


def _open_session(env: dict[str, str], user_id: int, scope_id: int | None = None) -> str:
    return open_session_token(lambda sql: _psql(sql, env), user_id, scope_id=scope_id)


def _create_user(env: dict[str, str]) -> int:
    email = f"semantic-{uuid.uuid4().hex[:8]}@test"
    return int(
        _psql(
            f"""
            INSERT INTO "RBAC"."Users" ("FullName", email, "Active")
            VALUES ('Semantic User', '{email}', 1)
            RETURNING "ID"
            """,
            env,
        )
    )


def _create_org(env: dict[str, str], user_id: int, name: str) -> tuple[int, int]:
    return create_org_with_admin(lambda sql: _psql(sql, env), user_id, name)


def test_session_denied(semantic_env: dict[str, str]) -> None:
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request('not-a-token', 'core.list_organizations')",
        semantic_env,
        "GS401",
    )


def test_cross_organization_denied(semantic_env: dict[str, str]) -> None:
    user_a = _create_user(semantic_env)
    user_b = _create_user(semantic_env)
    org_b, _scope_b = _create_org(semantic_env, user_b, f"OrgB-{user_b}")
    _org_a, scope_a = _create_org(semantic_env, user_a, f"OrgA-{user_a}")
    token_a = _open_session(semantic_env, user_a, scope_id=scope_a)
    params = json.dumps({"organization_id": org_b})
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token_a}', 'core.list_organizations', '1', '{params}'::jsonb)",
        semantic_env,
        "GS403",
    )


def test_invalid_limit_param_gs400(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    _org_id, scope_id = _create_org(semantic_env, user_id, f"Org-{user_id}")
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    params = json.dumps({"limit": "not-an-integer"})
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.list_organizations', '1', '{params}'::jsonb)",
        semantic_env,
        "GS400",
    )


def test_missing_param_gs400(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    _org_id, scope_id = _create_org(semantic_env, user_id, f"Org-{user_id}")
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.filter_organizations', '1', '{{}}'::jsonb)",
        semantic_env,
        "GS400",
    )


def test_unsupported_filter_gs501(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    _org_id, scope_id = _create_org(semantic_env, user_id, f"Org-{user_id}")
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    bad_filter = json.dumps({"any_of": []})
    params = json.dumps({"name": "Org"})
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.filter_organizations', '1', '{params}'::jsonb, '{bad_filter}'::jsonb)",
        semantic_env,
        "GS501",
    )


def test_filter_quoting_safe(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    org_name = f"Safe'; DROP TABLE portal.\"Organizations\"; -- {uuid.uuid4().hex[:6]}"
    _org_id, scope_id = _create_org(semantic_env, user_id, org_name)
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    params = json.dumps({"name": "Safe"})
    rows = _psql(
        "SELECT count(*) FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.filter_organizations', '1', '{params}'::jsonb)",
        semantic_env,
    )
    assert int(rows) == 1
    still = _psql(
        'SELECT count(*) FROM portal."Organizations"',
        semantic_env,
    )
    assert int(still) >= 1


def test_row_cap(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    scope_id = None
    for i in range(5):
        _org_id, scope_id = _create_org(semantic_env, user_id, f"CapOrg-{user_id}-{i}")
    assert scope_id is not None
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    params = json.dumps({"limit": 2})
    rows = _psql(
        "SELECT count(*) FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.list_organizations', '1', '{params}'::jsonb)",
        semantic_env,
    )
    assert int(rows) == 2


def test_permission_denied(semantic_env: dict[str, str]) -> None:
    user_id = _create_user(semantic_env)
    token = _open_session(semantic_env, user_id)
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.restricted_probe', '1', '{{}}'::jsonb)",
        semantic_env,
        "GS403",
    )


def test_portal_role_cannot_execute_filter_internals(semantic_env: dict[str, str]) -> None:
    _psql(
        """
        DO $do$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'goliath_portal') THEN
            RAISE EXCEPTION 'goliath_portal role missing';
          END IF;
          BEGIN
            EXECUTE 'SET LOCAL ROLE goliath_portal';
            PERFORM portal.fn_semantic_core_filter_organizations(
              1, '{}'::jsonb, 10, 1, '{"all_of": []}'::jsonb
            );
            RAISE EXCEPTION 'filter executor should not be callable as goliath_portal';
          EXCEPTION
            WHEN insufficient_privilege THEN
              NULL;
          END;
        END $do$;
        """,
        semantic_env,
    )


def test_validate_registry(semantic_env: dict[str, str]) -> None:
    bad = _psql(
        "SELECT count(*) FROM portal.sp_validate_semantic_registry() WHERE ok = false",
        semantic_env,
    )
    assert int(bad) == 0


def test_reserved_limit_allowed_with_additional_properties_false(
    semantic_env: dict[str, str],
) -> None:
    user_id = _create_user(semantic_env)
    scope_id: int | None = None
    for i in range(4):
        _org_id, scope_id = _create_org(semantic_env, user_id, f"StrictOrg-{user_id}-{i}")
    assert scope_id is not None
    token = _open_session(semantic_env, user_id, scope_id=scope_id)

    req_code = f"core.strict_no_limit_{uuid.uuid4().hex[:8]}"
    strict_schema = json.dumps(
        {
            "type": "object",
            "properties": {},
            "additionalProperties": False,
        }
    )
    _psql(
        f"""
        DO $do$
        DECLARE
          v_entity_id integer;
          v_row_type regtype;
        BEGIN
          SELECT entity_id, row_type
          INTO v_entity_id, v_row_type
          FROM portal.semantic_request
          WHERE request_code = 'core.list_organizations' AND version = '1';

          CALL portal.sp_semantic_register_request(
            p_request_code => '{req_code}',
            p_version => '1',
            p_namespace => 'core',
            p_entity_id => v_entity_id,
            p_target_kind => 'function',
            p_target_name => 'portal.fn_semantic_core_list_organizations',
            p_row_type => v_row_type::text,
            p_params_schema => '{strict_schema}'::jsonb,
            p_result_schema => '{{}}'::jsonb,
            p_content_hash => 'test-strict-no-limit',
            p_filter_template => NULL,
            p_required_permission => 'core.organization.read',
            p_max_rows => 500
          );
        END $do$;
        """,
        semantic_env,
    )
    try:
        # Reserved `limit` succeeds even though additionalProperties=false and schema omits `limit`.
        rows = _psql(
            "SELECT count(*) FROM portal.sp_run_semantic_request("
            f"'{token}', '{req_code}', '1', '{json.dumps({'limit': 2})}'::jsonb)",
            semantic_env,
        )
        assert int(rows) == 2

        # Unknown non-reserved param is still rejected with GS400.
        _psql_expect_error(
            "SELECT * FROM portal.sp_run_semantic_request("
            f"'{token}', '{req_code}', '1', '{json.dumps({'bogus': 1})}'::jsonb)",
            semantic_env,
            "GS400",
        )
    finally:
        _psql(
            f"DELETE FROM portal.semantic_request WHERE request_code = '{req_code}'",
            semantic_env,
        )


@pytest.mark.parametrize(
    "bad_limit",
    [0, -1, 501, 1.5, None, "10", True],
)
def test_invalid_reserved_limit_rejected_gs400(
    semantic_env: dict[str, str],
    bad_limit: object,
) -> None:
    user_id = _create_user(semantic_env)
    _org_id, scope_id = _create_org(semantic_env, user_id, f"BadLimOrg-{user_id}")
    token = _open_session(semantic_env, user_id, scope_id=scope_id)
    params = json.dumps({"limit": bad_limit})
    _psql_expect_error(
        "SELECT * FROM portal.sp_run_semantic_request("
        f"'{token}', 'core.list_organizations', '1', '{params}'::jsonb)",
        semantic_env,
        "GS400",
    )


def test_semantic_attribute_meta_key_role_allowed(semantic_env: dict[str, str]) -> None:
    attr_code = f"meta_object_id_{uuid.uuid4().hex[:6]}"
    entity_id_str = _psql(
        "SELECT id FROM portal.semantic_entity WHERE namespace = 'core' AND code = 'organization'",
        semantic_env,
    )
    entity_id = int(entity_id_str)
    _psql(
        f"""
        CALL portal.sp_semantic_register_attribute(
          {entity_id},
          '{attr_code}',
          '{attr_code}',
          'integer',
          'meta_key',
          ARRAY[]::text[],
          'none'
        );
        """,
        semantic_env,
    )
    try:
        stored_role = _psql(
            "SELECT role FROM portal.semantic_attribute "
            f"WHERE entity_id = {entity_id} AND code = '{attr_code}'",
            semantic_env,
        )
        assert stored_role == "meta_key"
    finally:
        _psql(
            "DELETE FROM portal.semantic_attribute "
            f"WHERE entity_id = {entity_id} AND code = '{attr_code}'",
            semantic_env,
        )
