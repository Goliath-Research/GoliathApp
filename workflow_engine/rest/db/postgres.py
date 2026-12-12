"""PostgreSQL gateway database backend (psycopg3)."""

from __future__ import annotations

import json
import queue
import threading
import time
from contextlib import contextmanager
from typing import Any, Generator, Optional, cast

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from goliath_worker.pg_tls import require_verified_tls

from goliath_app.security.db_credentials import (
    IssuedDatabaseLogins,
    database_logins_from_env,
    enforce_non_owner_login,
)

from ..azure_auth import get_database_access_token
from .base import (
    EventIngestForbidden,
    GatewayDbBase,
    StorageKeyAccessError,
    WorkerAuthError,
    WorkerCallAuth,
    WorkerEnrollError,
    parse_json_value,
)


def _check_login(conn: psycopg.Connection[Any]) -> None:
    """Refuse owner/superuser logins in production, then leave the connection idle."""
    enforce_non_owner_login(conn)
    if not conn.closed:
        conn.commit()


class _PgPool:
    """Thread-safe pool for logins that expire: Entra tokens (MI) or OpenBao-issued logins (G2).

    Each connection is opened with a fresh token or the current issued login and is
    closed instead of reused once that login is about to expire.
    """

    def __init__(
        self,
        conninfo: str,
        *,
        use_managed_identity: bool = False,
        db_logins: Optional[IssuedDatabaseLogins] = None,
        max_size: int = 8,
    ) -> None:
        self._conninfo = conninfo
        self._use_managed_identity = use_managed_identity
        self._db_logins = db_logins
        self._max_size = max_size
        self._pool: queue.Queue[psycopg.Connection[Any]] = queue.Queue(maxsize=max_size)
        self._lock = threading.Lock()
        self._created = 0
        self._expires_at: dict[int, float] = {}

    def _new_connection(self) -> psycopg.Connection[Any]:
        if self._db_logins is not None:
            login = self._db_logins.login()
            conn = psycopg.connect(
                self._conninfo, user=login.user, password=login.password, row_factory=dict_row
            )
            self._expires_at[id(conn)] = login.expires_at_epoch
        elif self._use_managed_identity:
            token = get_database_access_token()
            conn = psycopg.connect(self._conninfo, password=token, row_factory=dict_row)
        else:
            conn = psycopg.connect(self._conninfo, row_factory=dict_row)
        _check_login(conn)
        return conn

    def _expired(self, conn: psycopg.Connection[Any]) -> bool:
        expires = self._expires_at.get(id(conn))
        return conn.closed or (expires is not None and time.time() >= expires)

    def _discard(self, conn: psycopg.Connection[Any]) -> None:
        self._expires_at.pop(id(conn), None)
        try:
            conn.close()
        finally:
            with self._lock:
                self._created -= 1

    @contextmanager
    def connection(self) -> Generator[psycopg.Connection[Any], None, None]:
        conn: Optional[psycopg.Connection] = None
        try:
            conn = self._pool.get_nowait()
            if self._expired(conn):
                self._discard(conn)
                conn = None
        except queue.Empty:
            pass
        if conn is None:
            with self._lock:
                if self._created < self._max_size:
                    conn = self._new_connection()
                    self._created += 1
                else:
                    conn = None
            if conn is None:
                conn = self._pool.get()
                if self._expired(conn):
                    self._discard(conn)
                    conn = self._new_connection()
                    with self._lock:
                        self._created += 1
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            if self._expired(conn):
                self._discard(conn)
            else:
                try:
                    self._pool.put_nowait(conn)
                except queue.Full:
                    self._discard(conn)

    def close(self) -> None:
        while True:
            try:
                conn = self._pool.get_nowait()
            except queue.Empty:
                break
            conn.close()
        with self._lock:
            self._created = 0
            self._expires_at.clear()


class PostgresGatewayDb(GatewayDbBase):
    backend = "postgres"

    def __init__(
        self,
        conninfo: str,
        *,
        schema_name: str = "wf",
        use_managed_identity: bool = False,
        db_logins: Optional[IssuedDatabaseLogins] = None,
        min_size: int = 1,
        max_size: int = 8,
    ) -> None:
        super().__init__(schema_name)
        conninfo = require_verified_tls(conninfo)
        self._use_managed_identity = use_managed_identity
        if db_logins is None and not use_managed_identity:
            db_logins = database_logins_from_env()
        if use_managed_identity or db_logins is not None:
            self._pool: ConnectionPool | _PgPool = _PgPool(
                conninfo, use_managed_identity=use_managed_identity, db_logins=db_logins, max_size=max_size
            )
        else:
            self._pool = ConnectionPool(
                conninfo,
                min_size=min_size,
                max_size=max_size,
                kwargs={"row_factory": dict_row},
                configure=_check_login,
                open=True,
            )

    @contextmanager
    def _connection(self) -> Generator[psycopg.Connection[dict[str, Any]], None, None]:
        with self._pool.connection() as conn:
            # Both pools set row_factory=dict_row; the pool types do not say so.
            yield cast(psycopg.Connection[dict[str, Any]], conn)

    def close(self) -> None:
        self._pool.close()

    def _exec_proc(self, sql: str, params: tuple[Any, ...] = ()) -> None:
        try:
            with self._connection() as conn:
                with conn.cursor() as cur:
                    cur.execute(sql, params)  # pyrefly: ignore[bad-argument-type]
                conn.commit()
        except psycopg.Error as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise

    def _fetch_all(self, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
        try:
            with self._connection() as conn:
                with conn.cursor() as cur:
                    cur.execute(sql, params)  # pyrefly: ignore[bad-argument-type]
                    rows = cur.fetchall()
                conn.commit()
                return list(rows)
        except psycopg.Error as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise

    def _fetch_one(self, sql: str, params: tuple[Any, ...] = ()) -> Optional[dict[str, Any]]:
        rows = self._fetch_all(sql, params)
        return rows[0] if rows else None

    def worker_open_session(self, identity_token: str, client_ip: str) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT session_token, worker_id, expires_at_utc
            FROM {self._qual('sp_worker_open_session')}(%s, %s)
            """,
            (identity_token, client_ip),
        )
        if not row or row.get("session_token") is None:
            raise WorkerAuthError("worker session open failed")
        return {
            "session_token": str(row["session_token"]),
            "worker_id": int(row["worker_id"]),
            "expires_at_utc": row.get("expires_at_utc"),
        }

    def worker_resolve_session_for_wake(
        self,
        session_token: str,
        identity_token: str,
        client_ip: str,
    ) -> dict[str, Any]:
        try:
            row = self._fetch_one(
                f"""
                SELECT worker_id, cluster_key, capabilities
                FROM {self._qual('fn_worker_resolve_session_for_wake')}(%s, %s, %s)
                """,
                (session_token, identity_token, client_ip),
            )
        except Exception as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise
        if not row or row.get("worker_id") is None:
            raise WorkerAuthError("worker session resolve failed")
        caps_raw = row.get("capabilities")
        caps: list[Any]
        if caps_raw is None:
            caps = []
        elif isinstance(caps_raw, list):
            caps = caps_raw
        else:
            parsed = parse_json_value(caps_raw)
            caps = parsed if isinstance(parsed, list) else []
        return {
            "worker_id": int(row["worker_id"]),
            "cluster_key": str(row["cluster_key"]),
            "capabilities": caps,
        }

    def worker_enroll(
        self,
        *,
        cluster_key: str,
        external_worker_key: str,
        client_ip: str,
        worker_token: str,
        capabilities: Optional[list[Any]] = None,
        arc_resource_id: Optional[str] = None,
    ) -> int:
        import hashlib

        token_hash_hex = hashlib.sha256(worker_token.encode("utf-8")).hexdigest()
        caps = json.dumps(capabilities if capabilities is not None else [])
        try:
            row = self._fetch_one(
                f"""
                SELECT worker_id FROM {self._qual('sp_worker_enroll')}(
                    %s, %s, %s, %s, %s::jsonb, %s
                )
                """,
                (
                    cluster_key,
                    external_worker_key,
                    client_ip,
                    token_hash_hex,
                    caps,
                    arc_resource_id,
                ),
            )
        except Exception as exc:
            if self._is_enroll_forbidden(exc):
                raise WorkerEnrollError(str(exc), forbidden=True) from exc
            raise
        if not row or row.get("worker_id") is None:
            raise WorkerEnrollError("worker enroll failed", forbidden=False)
        return int(row["worker_id"])

    def worker_request_task(
        self,
        auth: WorkerCallAuth,
        capability: Optional[str],
        max_lease_seconds: int,
    ) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT * FROM {self._qual('sp_worker_request_task')}(
                %s, %s, %s, %s, %s, %s
            )
            """,
            (
                auth.worker_id,
                auth.session_token,
                auth.identity_token,
                auth.client_ip,
                capability,
                max_lease_seconds,
            ),
        )
        return self._format_task_claim(row)

    def worker_submit_result(
        self,
        node_execution_id: int,
        auth: WorkerCallAuth,
        result_code: int,
        output_json: Optional[dict[str, Any]],
    ) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT * FROM {self._qual('sp_worker_submit_result')}(
                %s, %s, %s, %s, %s, %s, %s
            )
            """,
            (
                node_execution_id,
                auth.worker_id,
                auth.session_token,
                auth.identity_token,
                auth.client_ip,
                result_code,
                json.dumps(output_json) if output_json is not None else None,
            ),
        )
        return row if row else {"accepted": False}

    def worker_heartbeat(
        self,
        node_execution_id: int,
        auth: WorkerCallAuth,
        extend_seconds: int,
    ) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT * FROM {self._qual('sp_worker_heartbeat')}(
                %s, %s, %s, %s, %s, %s
            )
            """,
            (
                node_execution_id,
                auth.worker_id,
                auth.session_token,
                auth.identity_token,
                auth.client_ip,
                extend_seconds,
            ),
        )
        if not row:
            return {"rows_updated": 0, "desired_state": "ACTIVE", "command": "NONE"}
        return {
            "rows_updated": int(row["rows_updated"] or 0),
            "desired_state": str(row.get("desired_state") or "ACTIVE"),
            "command": str(row.get("command") or "NONE"),
        }

    def worker_fail_task(
        self,
        node_execution_id: int,
        auth: WorkerCallAuth,
        error_code: int,
        error_message: Optional[str],
    ) -> None:
        self._exec_proc(
            f"""
            CALL {self._qual('sp_worker_fail_task')}(
                %s, %s, %s, %s, %s, %s, %s
            )
            """,
            (
                node_execution_id,
                auth.worker_id,
                auth.session_token,
                auth.identity_token,
                auth.client_ip,
                error_code,
                error_message,
            ),
        )

    def ingest_event(
        self,
        *,
        event_type: str,
        source: str,
        idempotency_key: str,
        payload_json: Optional[dict[str, Any]] = None,
        correlation_key: Optional[str] = None,
        occurred_at_utc: Optional[str] = None,
    ) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT event_id, duplicate, applied_count, ignored_count
            FROM {self._qual('sp_ingest_event')}(
                %s, %s, %s, %s::jsonb, %s, %s::timestamptz
            )
            """,
            (
                event_type,
                source,
                idempotency_key,
                json.dumps(payload_json or {}),
                correlation_key,
                occurred_at_utc,
            ),
        )
        if not row:
            raise RuntimeError("wf.sp_ingest_event returned no row")
        return {
            "event_id": int(row["event_id"]),
            "duplicate": bool(row["duplicate"]),
            "applied_count": int(row["applied_count"]),
            "ignored_count": int(row["ignored_count"]),
        }

    def fetch_worker_event_ingest_overlay(self, worker_id: int) -> dict[str, str]:
        row = self._fetch_one(
            f"""
            SELECT event_ingest_binding
            FROM wf.worker WHERE id = %s
            """,
            (worker_id,),
        )
        if not row:
            raise EventIngestForbidden("unknown worker for event ingest overlay")
        raw = row.get("event_ingest_binding")
        if raw is None:
            return {}
        binding = parse_json_value(raw) if not isinstance(raw, dict) else raw
        if not isinstance(binding, dict):
            return {}
        out: dict[str, str] = {}
        org = binding.get("org_key")
        if org is not None and str(org).strip() and str(org).strip() != "*":
            out["organization_key"] = str(org).strip()
        dev = binding.get("device_id")
        if dev is not None and str(dev).strip():
            out["device_key"] = str(dev).strip()
        return out

    def ingest_event_worker(
        self,
        auth: WorkerCallAuth,
        *,
        event_type: str,
        source: str,
        idempotency_key: str,
        payload_json: Optional[dict[str, Any]] = None,
        correlation_key: Optional[str] = None,
        occurred_at_utc: Optional[str] = None,
    ) -> dict[str, Any]:
        try:
            row = self._fetch_one(
                f"""
                SELECT event_id, duplicate, applied_count, ignored_count
                FROM {self._qual('sp_worker_ingest_event')}(
                    %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s::timestamptz
                )
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    event_type,
                    source,
                    idempotency_key,
                    json.dumps(payload_json or {}),
                    correlation_key,
                    occurred_at_utc,
                ),
            )
        except Exception as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            if self._is_event_ingest_forbidden(exc):
                raise EventIngestForbidden(str(exc)) from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_ingest_event returned no row")
        return {
            "event_id": int(row["event_id"]),
            "duplicate": bool(row["duplicate"]),
            "applied_count": int(row["applied_count"]),
            "ignored_count": int(row["ignored_count"]),
        }

    def ingest_event_with_api_key(
        self,
        key_hash_hex: str,
        *,
        event_type: str,
        source: str,
        idempotency_key: str,
        payload_json: Optional[dict[str, Any]] = None,
        correlation_key: Optional[str] = None,
        occurred_at_utc: Optional[str] = None,
    ) -> dict[str, Any]:
        try:
            row = self._fetch_one(
                f"""
                SELECT event_id, duplicate, applied_count, ignored_count
                FROM {self._qual('sp_ingest_event_with_api_key')}(
                    decode(%s, 'hex'), %s, %s, %s, %s::jsonb, %s, %s::timestamptz
                )
                """,
                (
                    key_hash_hex.lower().strip(),
                    event_type,
                    source,
                    idempotency_key,
                    json.dumps(payload_json or {}),
                    correlation_key,
                    occurred_at_utc,
                ),
            )
        except Exception as exc:
            if self._is_event_ingest_forbidden(exc):
                raise EventIngestForbidden(str(exc)) from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_ingest_event_with_api_key returned no row")
        return {
            "event_id": int(row["event_id"]),
            "duplicate": bool(row["duplicate"]),
            "applied_count": int(row["applied_count"]),
            "ignored_count": int(row["ignored_count"]),
        }

    def worker_record_storage_access(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        provider: str,
        operation: str,
        bucket_or_container: str,
        object_key: str,
        outcome: str = "allowed",
        object_version_id: Optional[str] = None,
        bytes_transferred: Optional[int] = None,
        content_sha256: Optional[str] = None,
        error_code: Optional[str] = None,
        correlation_id: Optional[str] = None,
        workflow_instance_id: Optional[int] = None,
        node_execution_id: Optional[int] = None,
    ) -> dict[str, Any]:
        try:
            row = self._fetch_one(
                f"""
                SELECT audit_id, recorded_at_utc
                FROM {self._qual('sp_worker_record_storage_access')}(
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    storage_endpoint_name,
                    provider,
                    operation,
                    bucket_or_container,
                    object_key,
                    outcome,
                    object_version_id,
                    bytes_transferred,
                    content_sha256,
                    error_code,
                    correlation_id,
                    workflow_instance_id,
                    node_execution_id,
                ),
            )
        except Exception as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_record_storage_access returned no row")
        return {
            "audit_id": int(row["audit_id"]),
            "recorded_at_utc": str(row["recorded_at_utc"]),
        }

    def worker_issue_storage_credential(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        node_execution_id: int,
        correlation_id: str,
        outcome: str = "allowed",
        error_code: Optional[str] = None,
    ) -> dict[str, Any]:
        """Authorize and record a credential issuance in the storage ledger (G6) before any secret leaves the vault."""
        try:
            row = self._fetch_one(
                f"""
                SELECT audit_id, provider, bucket_or_container, object_prefix,
                       credential_name, secret_ref, recorded_at_utc
                FROM {self._qual('sp_worker_storage_credential_issue')}(%s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    storage_endpoint_name,
                    node_execution_id,
                    correlation_id,
                    outcome,
                    error_code,
                ),
            )
        except Exception as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_storage_credential_issue returned no row")
        return {
            "audit_id": int(row["audit_id"]),
            "provider": str(row["provider"]),
            "bucket_or_container": str(row["bucket_or_container"]),
            "object_prefix": str(row["object_prefix"]),
            "credential_name": str(row["credential_name"]),
            "secret_ref": row["secret_ref"],
            "recorded_at_utc": str(row["recorded_at_utc"]),
        }

    def _map_storage_key_error(self, exc: BaseException) -> BaseException:
        if self._is_auth_error(exc):
            return WorkerAuthError(str(exc))
        msg = str(exc)
        sqlstate = getattr(exc, "sqlstate", None) or getattr(exc, "pgcode", None)
        if "DATA_KEY_DESTROYED" in msg:
            return StorageKeyAccessError(
                410,
                "DATA_KEY_DESTROYED",
                "storage object data key has been shredded",
            )
        if sqlstate == "42501":
            return StorageKeyAccessError(
                403,
                "STORAGE_KEY_FORBIDDEN",
                "storage object data key access denied",
            )
        if sqlstate == "P0002":
            return StorageKeyAccessError(
                404,
                "STORAGE_KEY_NOT_FOUND",
                "storage object data key or endpoint not found",
            )
        if sqlstate == "22023":
            return StorageKeyAccessError(
                400,
                "INVALID_STORAGE_KEY_REQUEST",
                "invalid storage object data key request",
            )
        return exc

    def worker_authorize_storage_data_key(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        object_key: str,
        node_execution_id: int,
    ) -> dict[str, Any]:
        """Verify worker active lease and endpoint/object scope before wrapping a DEK (G3)."""
        try:
            row = self._fetch_one(
                f"""
                SELECT workflow_instance_id, study_row_id, site_id, provider,
                       bucket_or_container, object_prefix, lease_expires_at_utc
                FROM {self._qual('sp_worker_storage_data_key_authorize')}(%s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    storage_endpoint_name,
                    object_key,
                    node_execution_id,
                ),
            )
        except Exception as exc:
            mapped = self._map_storage_key_error(exc)
            if mapped is not exc:
                raise mapped from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_storage_data_key_authorize returned no row")
        return {
            "workflow_instance_id": int(row["workflow_instance_id"]),
            "study_row_id": int(row["study_row_id"]) if row.get("study_row_id") is not None else None,
            "site_id": int(row["site_id"]) if row.get("site_id") is not None else None,
            "provider": str(row["provider"]),
            "bucket_or_container": str(row["bucket_or_container"]),
            "object_prefix": str(row["object_prefix"]),
            "lease_expires_at_utc": str(row["lease_expires_at_utc"]),
        }

    def worker_issue_storage_data_key(
        self,
        auth: WorkerCallAuth,
        *,
        data_key_id: str,
        storage_endpoint_name: str,
        object_key: str,
        subject_ref: Optional[str],
        provider_kind: str,
        provider_ref: str,
        kek_version: str,
        wrapped_key_b64: str,
        node_execution_id: int,
        correlation_id: str,
    ) -> dict[str, Any]:
        """Persist a wrapped storage_object data key and record data_key_issue in the storage ledger (G3)."""
        try:
            row = self._fetch_one(
                f"""
                SELECT audit_id, data_key_id, storage_endpoint_name, provider,
                       bucket_or_container, object_key, subject_ref,
                       lease_expires_at_utc, recorded_at_utc
                FROM {self._qual('sp_worker_storage_data_key_issue')}(
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    data_key_id,
                    storage_endpoint_name,
                    object_key,
                    subject_ref,
                    provider_kind,
                    provider_ref,
                    kek_version,
                    wrapped_key_b64,
                    node_execution_id,
                    correlation_id,
                ),
            )
        except Exception as exc:
            mapped = self._map_storage_key_error(exc)
            if mapped is not exc:
                raise mapped from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_storage_data_key_issue returned no row")
        return {
            "audit_id": int(row["audit_id"]),
            "data_key_id": str(row["data_key_id"]),
            "storage_endpoint_name": str(row["storage_endpoint_name"]),
            "provider": str(row["provider"]),
            "bucket_or_container": str(row["bucket_or_container"]),
            "object_key": str(row["object_key"]),
            "subject_ref": str(row["subject_ref"]) if row.get("subject_ref") is not None else None,
            "lease_expires_at_utc": str(row["lease_expires_at_utc"]),
            "recorded_at_utc": str(row["recorded_at_utc"]),
        }

    def worker_release_storage_data_key(
        self,
        auth: WorkerCallAuth,
        *,
        data_key_id: str,
        storage_endpoint_name: str,
        object_key: str,
        node_execution_id: int,
        correlation_id: str,
    ) -> dict[str, Any]:
        """Authorize lease-bound release of a wrapped storage_object data key and record data_key_release (G3)."""
        try:
            row = self._fetch_one(
                f"""
                SELECT audit_id, data_key_id, storage_endpoint_name, provider,
                       bucket_or_container, object_key, subject_ref,
                       provider_kind, provider_ref, kek_version, wrapped_key_b64,
                       lease_expires_at_utc, recorded_at_utc
                FROM {self._qual('sp_worker_storage_data_key_release')}(
                    %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    data_key_id,
                    storage_endpoint_name,
                    object_key,
                    node_execution_id,
                    correlation_id,
                ),
            )
        except Exception as exc:
            mapped = self._map_storage_key_error(exc)
            if mapped is not exc:
                raise mapped from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_storage_data_key_release returned no row")
        return {
            "audit_id": int(row["audit_id"]),
            "data_key_id": str(row["data_key_id"]),
            "storage_endpoint_name": str(row["storage_endpoint_name"]),
            "provider": str(row["provider"]),
            "bucket_or_container": str(row["bucket_or_container"]),
            "object_key": str(row["object_key"]),
            "subject_ref": str(row["subject_ref"]) if row.get("subject_ref") is not None else None,
            "provider_kind": str(row["provider_kind"]),
            "provider_ref": str(row["provider_ref"]),
            "kek_version": str(row["kek_version"]),
            "wrapped_key_b64": str(row["wrapped_key_b64"]),
            "lease_expires_at_utc": str(row["lease_expires_at_utc"]),
            "recorded_at_utc": str(row["recorded_at_utc"]),
        }

    def worker_audit_storage_data_key_event(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        object_key: str,
        operation: str,
        outcome: str,
        error_code: Optional[str],
        correlation_id: str,
        node_execution_id: Optional[int] = None,
    ) -> dict[str, Any]:
        """Record a denied or failed worker data_key_issue/data_key_release attempt in the storage ledger (G3)."""
        try:
            row = self._fetch_one(
                f"""
                SELECT audit_id, recorded_at_utc
                FROM {self._qual('sp_worker_storage_data_key_audit_event')}(
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s
                )
                """,
                (
                    auth.worker_id,
                    auth.session_token,
                    auth.identity_token,
                    auth.client_ip,
                    storage_endpoint_name,
                    object_key,
                    operation,
                    outcome,
                    error_code,
                    correlation_id,
                    node_execution_id,
                ),
            )
        except Exception as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise
        if not row:
            raise RuntimeError("wf.sp_worker_storage_data_key_audit_event returned no row")
        return {
            "audit_id": int(row["audit_id"]),
            "recorded_at_utc": str(row["recorded_at_utc"]),
        }

    def fetch_worker_wake_hints_for_event(self, event_id: int) -> list[Any]:
        from rest.worker_wake import WorkerWakeHint

        rows = self._fetch_all(
            f"""
            SELECT pool, capability, program_id, workflow_instance_id
            FROM {self._qual('fn_worker_wake_hints_for_event')}(%s)
            """,
            (event_id,),
        )
        return [
            WorkerWakeHint(
                pool=str(r["pool"]) if r.get("pool") not in (None, "") else None,
                capability=str(r["capability"]) if r.get("capability") not in (None, "") else None,
                program_id=str(r["program_id"]) if r.get("program_id") not in (None, "") else None,
                workflow_instance_id=int(r["workflow_instance_id"])
                if r.get("workflow_instance_id") is not None
                else None,
            )
            for r in rows
        ]

    def fetch_worker_wake_hints_for_instances(self, instance_ids: list[int]) -> list[Any]:
        from rest.worker_wake import WorkerWakeHint

        if not instance_ids:
            return []
        rows = self._fetch_all(
            f"""
            SELECT pool, capability, program_id, workflow_instance_id
            FROM {self._qual('fn_worker_wake_hints_for_instances')}(%s::bigint[])
            """,
            (instance_ids,),
        )
        return [
            WorkerWakeHint(
                pool=str(r["pool"]) if r.get("pool") not in (None, "") else None,
                capability=str(r["capability"]) if r.get("capability") not in (None, "") else None,
                program_id=str(r["program_id"]) if r.get("program_id") not in (None, "") else None,
                workflow_instance_id=int(r["workflow_instance_id"])
                if r.get("workflow_instance_id") is not None
                else None,
            )
            for r in rows
        ]

    def fetch_worker_wake_hints_for_node_executions(
        self, node_execution_ids: list[int]
    ) -> list[Any]:
        from rest.worker_wake import WorkerWakeHint

        if not node_execution_ids:
            return []
        rows = self._fetch_all(
            f"""
            SELECT pool, capability, program_id, workflow_instance_id
            FROM {self._qual('fn_worker_wake_hints_for_node_executions')}(%s::bigint[])
            """,
            (node_execution_ids,),
        )
        return [
            WorkerWakeHint(
                pool=str(r["pool"]) if r.get("pool") not in (None, "") else None,
                capability=str(r["capability"]) if r.get("capability") not in (None, "") else None,
                program_id=str(r["program_id"]) if r.get("program_id") not in (None, "") else None,
                workflow_instance_id=int(r["workflow_instance_id"])
                if r.get("workflow_instance_id") is not None
                else None,
            )
            for r in rows
        ]

    def create_workflow_instance(
        self,
        workflow_version_id: int,
        context_json: Optional[dict[str, Any]],
    ) -> int:
        row = self._fetch_one(
            f"SELECT id FROM {self._qual('wf_repo_create_workflow_instance')}(%s, %s)",
            (workflow_version_id, json.dumps(context_json or {})),
        )
        if not row:
            raise RuntimeError("wf_repo_create_workflow_instance returned no id")
        return int(row["id"])

    def start_workflow_instance(self, instance_id: int) -> None:
        self._exec_proc(
            f"CALL {self._qual('sp_start_workflow_instance')}(%s)",
            (instance_id,),
        )
        from rest.worker_wake import publish_wakes_after_workflow_instance_start

        publish_wakes_after_workflow_instance_start(self, instance_id)

    def get_workflow_instance(self, instance_id: int) -> dict[str, Any]:
        row = self._fetch_one(
            f"SELECT id, workflow_version_id, status FROM {self._qual('wf_repo_get_workflow_instance')}(%s)",
            (instance_id,),
        )
        if not row:
            raise KeyError(f"instance {instance_id} not found")
        return row

    def delete_workflow_definition(self, name: str, delete_instances: bool) -> dict[str, int]:
        row = self._fetch_one(
            f"SELECT * FROM {self._qual('sp_delete_workflow_def')}(NULL, %s, %s)",
            (name, delete_instances),
        )
        if not row:
            return {"deleted_instance_count": 0, "deleted_version_count": 0}
        return {
            "deleted_instance_count": int(row["deleted_instance_count"]),
            "deleted_version_count": int(row["deleted_version_count"]),
        }

    def apply_validation_plan(
        self,
        workflow_instance_id: int,
        context_json: dict[str, Any],
        *,
        persist_extension: bool = True,
    ) -> None:
        self._exec_proc(
            f"CALL {self._qual('wf_apply_validation_plan')}(%s, %s, %s)",
            (workflow_instance_id, json.dumps(context_json), persist_extension),
        )

    def apply_execution_scope(
        self,
        workflow_instance_id: int,
        *,
        set_key: str,
        display_name: Optional[str] = None,
        config_json: Optional[dict[str, Any]] = None,
        persist_extension: bool = True,
    ) -> None:
        self._exec_proc(
            f"CALL {self._qual('wf_apply_execution_scope')}(%s, %s, %s, %s, %s)",
            (
                workflow_instance_id,
                set_key,
                display_name,
                json.dumps(config_json or {}),
                persist_extension,
            ),
        )

    def get_action_submit_context(self, node_execution_id: int) -> Optional[dict[str, Any]]:
        row = self._fetch_one(
            f"SELECT * FROM {self._qual('wf_repo_get_action_submit_context')}(%s)",
            (node_execution_id,),
        )
        if not row:
            return None
        return {
            "workflow_instance_id": row["workflow_instance_id"],
            "execution_scope_key": row.get("execution_scope_key"),
            "action_name": row.get("action_name"),
            "input_json": parse_json_value(row.get("input_json")) or {},
        }

    def upsert_execution_scope_action_entry(
        self,
        *,
        set_key: str,
        workflow_instance_id: int,
        action_name: str,
        run_key: str,
        content_key: str,
    ) -> None:
        self._exec_proc(
            f"CALL {self._qual('wf_repo_upsert_execution_scope_action_entry')}(%s, %s, %s, %s, %s)",
            (set_key, workflow_instance_id, action_name, run_key, content_key),
        )

    def start_hyperparam_search(
        self,
        *,
        study_row_id: Optional[int] = None,
        display_name: Optional[str] = None,
        grid_json: Optional[dict[str, Any]] = None,
        objective_json: Optional[dict[str, Any]] = None,
        base_context_hash: Optional[str] = None,
        created_by: Optional[str] = None,
    ) -> int:
        row = self._fetch_one(
            "SELECT portal.sp_start_hyperparam_grid(%s, %s, %s::jsonb, %s::jsonb, %s, %s) AS search_id",
            (
                study_row_id,
                display_name,
                json.dumps(grid_json or {}),
                json.dumps(objective_json or {}),
                base_context_hash,
                created_by,
            ),
        )
        if not row or row.get("search_id") is None:
            raise RuntimeError("portal.sp_start_hyperparam_grid returned no search_id")
        return int(row["search_id"])

    def add_hyperparam_trial(
        self,
        *,
        search_id: int,
        trial_index: int,
        overrides_json: Optional[dict[str, Any]] = None,
        workflow_instance_id: Optional[int] = None,
        execution_scope_key: Optional[str] = None,
    ) -> None:
        self._exec_proc(
            "CALL portal.sp_add_hyperparam_trial(%s, %s, %s::jsonb, %s, %s)",
            (
                search_id,
                trial_index,
                json.dumps(overrides_json or {}),
                workflow_instance_id,
                execution_scope_key,
            ),
        )

    def score_hyperparam_trial(
        self,
        *,
        search_id: int,
        trial_index: int,
        objective: Optional[float] = None,
        feasible: Optional[bool] = None,
        result_json: Optional[dict[str, Any]] = None,
    ) -> None:
        self._exec_proc(
            "CALL portal.sp_score_hyperparam_trial(%s, %s, %s, %s, %s::jsonb)",
            (
                search_id,
                trial_index,
                objective,
                feasible,
                json.dumps(result_json) if result_json is not None else None,
            ),
        )

    def get_hyperparam_search(self, search_id: int) -> list[dict[str, Any]]:
        rows = self._fetch_all(
            f"SELECT * FROM portal.sp_get_hyperparam_search(%s)",
            (search_id,),
        )
        out: list[dict[str, Any]] = []
        for r in rows:
            out.append(
                {
                    "search_id": r.get("search_id"),
                    "search_status": r.get("search_status"),
                    "trial_index": r.get("trial_index"),
                    "overrides_json": parse_json_value(r.get("overrides_json")),
                    "workflow_instance_id": r.get("workflow_instance_id"),
                    "execution_scope_key": r.get("execution_scope_key"),
                    "instance_status": r.get("instance_status"),
                    "trial_status": r.get("trial_status"),
                    "objective": r.get("objective"),
                    "feasible": r.get("feasible"),
                }
            )
        return out

    def list_workflow_actions(self) -> list[dict[str, Any]]:
        rows = self._fetch_all(f"SELECT * FROM {self._qual('wf_repo_list_actions')}()")
        return [self._format_action_row(row) for row in rows]

    def get_action_schema(self, action_name: str, direction: str) -> dict[str, Any]:
        if direction not in ("input", "output"):
            raise ValueError("direction must be 'input' or 'output'")
        row = self._fetch_one(
            f"SELECT * FROM {self._qual('wf_repo_get_action_schema')}(%s, %s)",
            (action_name, direction),
        )
        if not row:
            raise KeyError(f"schema not found for action={action_name!r} direction={direction!r}")
        return self._format_schema_row(row)

    def upsert_workflow_action(
        self,
        action_name: str,
        capability: Optional[str],
        payload_schema_ref: Optional[str] = None,
        *,
        execution_mode: Optional[str] = None,
        cli_tool: Optional[str] = None,
        in_process_handler: Optional[str] = None,
        argv_map: Optional[dict[str, Any]] = None,
        max_per_worker: Optional[int] = None,
        exclusive_worker: bool = False,
        affinity_key_field: Optional[str] = None,
        prefer_previous_worker: bool = False,
        prefer_continue_group: bool = False,
        require_previous_worker: bool = False,
    ) -> None:
        self._exec_proc(
            f"CALL {self._qual('wf_repo_upsert_workflow_action')}"
            "(%s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s, %s, %s)",
            (
                action_name,
                capability,
                payload_schema_ref,
                execution_mode,
                cli_tool,
                in_process_handler,
                json.dumps(argv_map) if argv_map is not None else None,
                max_per_worker,
                exclusive_worker,
                affinity_key_field,
                prefer_previous_worker,
                prefer_continue_group,
                require_previous_worker,
            ),
        )

    def upsert_action_schema(
        self,
        action_name: str,
        direction: str,
        schema_json: dict[str, Any],
        schema_id: Optional[str] = None,
    ) -> None:
        if direction not in ("input", "output"):
            raise ValueError("direction must be 'input' or 'output'")
        self._exec_proc(
            f"CALL {self._qual('wf_repo_upsert_action_schema')}(%s, %s, %s::jsonb, %s)",
            (action_name, direction, json.dumps(schema_json), schema_id),
        )

    def create_workflow_definition(self, spec: dict[str, Any]) -> dict[str, Any]:
        row = self._fetch_one(
            f"SELECT {self._qual('wf_repo_create_workflow_graph')}(%s) AS payload",
            (json.dumps(spec),),
        )
        if not row or row.get("payload") is None:
            raise RuntimeError("wf_repo_create_workflow_graph returned no result")
        payload = parse_json_value(row["payload"])
        if not isinstance(payload, dict):
            raise RuntimeError("wf_repo_create_workflow_graph returned invalid payload")
        return {
            "workflow_def_id": int(payload["workflow_def_id"]),
            "workflow_version_id": int(payload["workflow_version_id"]),
            "root_node_id": int(payload["root_node_id"]),
            "name": payload.get("name"),
        }

    def deploy_workflow_graph(
        self, spec: dict[str, Any], *, activate: bool = True
    ) -> dict[str, Any]:
        """Deploy a compiled graph without deleting anything.

        A new name creates the definition (``wf_repo_create_workflow_graph``). An existing
        name gets a new version (next minor in the same major) through
        ``wf_repo_create_workflow_graph_version``; ``activate`` makes it the active version.
        Earlier versions, and the runs that reference them, are kept.
        """
        name = str(spec.get("name") or "").strip()
        if not name:
            raise ValueError("workflow spec missing name")
        try:
            row = self._fetch_one(
                f"SELECT {self._qual('wf_repo_deploy_workflow_graph')}(%s, %s) AS payload",
                (json.dumps(spec), activate),
            )
        except psycopg.Error as exc:
            if self._is_auth_error(exc):
                raise WorkerAuthError(str(exc)) from exc
            raise
        if not row or row.get("payload") is None:
            raise RuntimeError("wf_repo_deploy_workflow_graph returned no result")
        payload = parse_json_value(row["payload"])
        if not isinstance(payload, dict):
            raise RuntimeError("wf_repo_deploy_workflow_graph returned invalid payload")
        return {
            "workflow_def_id": int(payload["workflow_def_id"]),
            "workflow_version_id": int(payload["workflow_version_id"]),
            "root_node_id": int(payload["root_node_id"]),
            "name": payload.get("name") or name,
            "created_definition": bool(payload.get("created_definition")),
            "active": bool(payload.get("active")),
        }

    def reclaim_expired_leases(
        self, *, workflow_instance_id: Optional[int] = None, grace_seconds: int = 60
    ) -> list[dict[str, Any]]:
        return self._fetch_all(
            f"SELECT * FROM {self._qual('sp_reclaim_expired_leases')}(%s, %s, false)",
            (workflow_instance_id, int(grace_seconds)),
        )

    def list_workflow_definitions(
        self, *, source_filter: Optional[str] = None
    ) -> list[dict[str, Any]]:
        rows = self._fetch_all(
            f"""
            SELECT wd.id AS workflow_def_id,
                   wd.name,
                   COALESCE(wd.source, 'system') AS source,
                   wv.id AS workflow_version_id,
                   wv.version_major,
                   wv.version_minor
            FROM {self._qual('workflow_def')} wd
            LEFT JOIN LATERAL (
                SELECT id, version_major, version_minor
                FROM {self._qual('workflow_version')}
                WHERE workflow_def_id = wd.id AND is_active = true
                ORDER BY version_major DESC, version_minor DESC
                LIMIT 1
            ) wv ON true
            WHERE (%s IS NULL OR COALESCE(wd.source, 'system') = %s)
            ORDER BY wd.name
            """,
            (source_filter, source_filter),
        )
        return rows

    def get_workflow_definition_by_name(self, name: str) -> dict[str, Any]:
        row = self._fetch_one(
            f"""
            SELECT wd.id AS workflow_def_id,
                   wd.name,
                   wd.description,
                   COALESCE(wd.source, 'system') AS source,
                   wv.id AS workflow_version_id,
                   wv.version_major,
                   wv.version_minor
            FROM {self._qual('workflow_def')} wd
            LEFT JOIN LATERAL (
                SELECT id, version_major, version_minor
                FROM {self._qual('workflow_version')}
                WHERE workflow_def_id = wd.id AND is_active = true
                ORDER BY version_major DESC, version_minor DESC
                LIMIT 1
            ) wv ON true
            WHERE wd.name = %s
            """,
            (name,),
        )
        if not row:
            raise KeyError(f"workflow definition not found: {name!r}")
        return row

    def get_worker_cluster_security(self, worker_id: int) -> Optional[dict[str, Any]]:
        return self._fetch_one(
            f"""
            SELECT
                c.allowed_source_cidrs,
                c.entra_client_id,
                c.arc_resource_id,
                COALESCE(c.ip_bind_opt_out, false) AS ip_bind_opt_out,
                c.attestation_kind
            FROM {self._qual('worker')} AS w
            INNER JOIN {self._qual('cluster')} AS c ON c.id = w.cluster_id
            WHERE w.id = %s
            """,
            (worker_id,),
        )

    def get_worker_capabilities(self, worker_id: int) -> list[str]:
        row = self._fetch_one(
            f"SELECT capabilities FROM {self._qual('worker')} WHERE id = %s",
            (worker_id,),
        )
        if not row:
            return []
        raw = row.get("capabilities")
        if raw is None:
            return []
        if isinstance(raw, list):
            return [str(x) for x in raw]
        parsed = parse_json_value(raw)
        if isinstance(parsed, list):
            return [str(x) for x in parsed]
        return []
