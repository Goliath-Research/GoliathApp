"""Database-stored production flag: production mode on hosts that reject ``ALTER DATABASE ... SET``.

Managed PostgreSQL (for example Neon) refuses custom ``goliath.*`` settings on
``ALTER DATABASE``/``ALTER ROLE``, so ``portal.fn_is_production_database()`` also reads
``portal.database_environment``. The setting can only add production mode, and the table
and its setter are owner-only.
"""

from __future__ import annotations

import subprocess
import uuid
from collections.abc import Generator
from contextlib import contextmanager
from pathlib import Path

import psycopg
import pytest
from psycopg import sql

from workflow_engine.tests.pg_require_ci import require_postgres_reachable, require_psql
from workflow_engine.tests.test_platform_phase3_4_hardening import _conninfo, _fetch_scalar, _pg_env, _psql

APPLY_SH = Path(__file__).resolve().parents[1] / "sql_pg" / "apply_schema.sh"
# A database of its own: the flag is persistent state that must not leak into other suites.
FLAG_TEST_DB = "goliathapp_database_environment_test"
ROLES = ("goliath_portal", "goliath_gateway")


@pytest.fixture(scope="module")
def flag_db() -> dict[str, str]:
    require_psql()
    admin_env = dict(_pg_env(), PGDATABASE="postgres")

    def _probe() -> None:
        _psql("SELECT 1", admin_env)

    require_postgres_reachable(_probe)
    _psql(f'DROP DATABASE IF EXISTS "{FLAG_TEST_DB}" WITH (FORCE)', admin_env)
    _psql(f'CREATE DATABASE "{FLAG_TEST_DB}"', admin_env)
    env = dict(admin_env, PGDATABASE=FLAG_TEST_DB)
    subprocess.run(["bash", str(APPLY_SH)], env=env, check=True, capture_output=True)
    return env


@contextmanager
def _rolled_back(env: dict[str, str]) -> Generator[psycopg.Connection]:
    """A transaction that is always rolled back, so no test leaves a flag behind."""
    with psycopg.connect(_conninfo(env)) as conn:
        try:
            yield conn
        finally:
            conn.rollback()


def _is_production(conn: psycopg.Connection) -> bool:
    return bool(_fetch_scalar(conn.execute("SELECT portal.fn_is_production_database()")))


def _insert_local_data_key(conn: psycopg.Connection) -> None:
    conn.execute(
        "INSERT INTO portal.data_key (data_key_id, purpose, provider_kind, provider_ref, kek_version) "
        "VALUES (%s, 'meta_field', 'local', 'file', 'v1')",
        (f"dk-{uuid.uuid4().hex[:8]}",),
    )


def test_unmarked_database_is_not_production_until_flagged(flag_db: dict[str, str]) -> None:
    with _rolled_back(flag_db) as conn:
        assert _is_production(conn) is False
        conn.execute("SET LOCAL goliath.environment = 'production'")
        assert _is_production(conn) is True
        conn.execute("RESET goliath.environment")
        assert _is_production(conn) is False
        conn.execute("SELECT portal.sp_database_environment_set('production')")
        assert _is_production(conn) is True


def test_stored_flag_refuses_local_data_keys_without_the_setting(flag_db: dict[str, str]) -> None:
    with _rolled_back(flag_db) as conn:
        conn.execute("SAVEPOINT dev")
        _insert_local_data_key(conn)  # development: allowed
        conn.execute("ROLLBACK TO SAVEPOINT dev")
        assert _fetch_scalar(conn.execute("SELECT portal.sp_database_environment_set('prod')")) == "production"
        with pytest.raises(psycopg.errors.InsufficientPrivilege, match="KEY_PROVIDER_NOT_ALLOWED_IN_PRODUCTION"):
            _insert_local_data_key(conn)


def test_session_setting_cannot_downgrade_the_stored_flag(flag_db: dict[str, str]) -> None:
    with _rolled_back(flag_db) as conn:
        conn.execute("SELECT portal.sp_database_environment_set('production')")
        for value in ("development", "", "off"):
            conn.execute("SELECT set_config('goliath.environment', %s, true)", (value,))
            assert _is_production(conn) is True
        conn.execute("RESET goliath.environment")
        assert _is_production(conn) is True


def test_setter_validates_and_refuses_accidental_downgrade(flag_db: dict[str, str]) -> None:
    with _rolled_back(flag_db) as conn:
        for bad in ("staging", "", None):
            conn.execute("SAVEPOINT s")
            with pytest.raises(psycopg.Error, match="DATABASE_ENVIRONMENT_INVALID"):
                conn.execute("SELECT portal.sp_database_environment_set(%s)", (bad,))
            conn.execute("ROLLBACK TO SAVEPOINT s")
        conn.execute("SELECT portal.sp_database_environment_set('development')")
        conn.execute("SELECT portal.sp_database_environment_set('production')")
        with pytest.raises(psycopg.errors.InsufficientPrivilege, match="DATABASE_ENVIRONMENT_DOWNGRADE_REFUSED"):
            conn.execute("SELECT portal.sp_database_environment_set('development')")
        conn.rollback()
        conn.execute("SELECT portal.sp_database_environment_set('production')")
        conn.execute("SELECT portal.sp_database_environment_set('dev', p_allow_downgrade => true)")
        assert _is_production(conn) is False
        assert _fetch_scalar(conn.execute("SELECT count(*) FROM portal.database_environment")) == 1


def test_flag_is_owner_only_and_visible_to_portal_as_a_boolean(flag_db: dict[str, str]) -> None:
    with _rolled_back(flag_db) as conn:
        conn.execute("SELECT portal.sp_database_environment_set('production')")
        for role in ROLES:
            conn.execute("SAVEPOINT r")
            conn.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(role)))
            if role == "goliath_portal":  # the gateway has no portal schema access at all
                assert _is_production(conn) is True
            for statement in (
                "SELECT * FROM portal.database_environment",
                "UPDATE portal.database_environment SET environment = 'development'",
                "DELETE FROM portal.database_environment",
                "SELECT portal.sp_database_environment_set('development', true)",
            ):
                conn.execute("SAVEPOINT q")
                with pytest.raises(psycopg.errors.InsufficientPrivilege):
                    conn.execute(statement)
                conn.execute("ROLLBACK TO SAVEPOINT q")
            conn.execute("ROLLBACK TO SAVEPOINT r")
        assert _is_production(conn) is True


def test_flag_survives_schema_reapply(flag_db: dict[str, str]) -> None:
    _psql("SELECT portal.sp_database_environment_set('production')", flag_db)
    try:
        subprocess.run(["bash", str(APPLY_SH)], env=flag_db, check=True, capture_output=True)
        assert _psql("SELECT portal.fn_is_production_database()", flag_db) == "t"
        assert _psql("SELECT environment FROM portal.database_environment", flag_db) == "production"
    finally:
        _psql("SELECT portal.sp_database_environment_set('development', true)", flag_db)
