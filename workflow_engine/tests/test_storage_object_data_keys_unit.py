"""Unit tests for G3 storage_object data keys, lease-bound gateway routes, and worker client."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
from typing import Any, Optional

import pytest

from goliath_app.security.key_providers import (
    DestroyedKeyError,
    KeyProvider,
    KeyProviderSecurityError,
    LocalKeyProvider,
    WrappedKeyResult,
)
from goliath_app.security.storage_object_keys import (
    STORAGE_OBJECT_ENVELOPE_ALG,
    STORAGE_OBJECT_ENVELOPE_VERSION,
    STORAGE_OBJECT_KEY_PURPOSE,
    decrypt_storage_object_bytes,
    encrypt_storage_object_bytes,
    storage_object_aad,
    storage_object_key_issue,
    storage_object_key_release,
    validate_storage_object_key,
)
from goliath_worker.client import WorkflowRestClient
from rest.db.base import StorageKeyAccessError, WorkerCallAuth
from rest.gateway import RestGateway


def _make_local_provider(tmp_path: Path) -> LocalKeyProvider:
    key_file = tmp_path / "local_kek.json"
    key_file.write_text(
        json.dumps(
            {
                "active_version": "v1",
                "keys": {"v1": base64.b64encode(os.urandom(32)).decode("ascii")},
                "destroyed_data_key_ids": [],
            }
        ),
        encoding="utf-8",
    )
    return LocalKeyProvider(str(key_file))


class _FailingKeyProvider(KeyProvider):
    provider_kind = "openbao"

    def active_kek_version(self) -> str:
        return "v1"

    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult:
        raise KeyProviderSecurityError("openbao transit unavailable")

    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes:
        raise KeyProviderSecurityError("openbao transit unavailable")

    def rotate_kek(self) -> str:
        raise KeyProviderSecurityError("openbao transit unavailable")

    def destroy_key(self, data_key_id: str) -> None:
        raise KeyProviderSecurityError("openbao transit unavailable")


class _FakePortalCursor:
    def __init__(self, conn: "_FakePortalConn") -> None:
        self._conn = conn
        self.description: Any = None
        self._rows: list[tuple[Any, ...]] = []

    def __enter__(self) -> "_FakePortalCursor":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def execute(self, sql: str, params: tuple[Any, ...]) -> None:
        if "sp_session_storage_data_key_register" in sql:
            (
                _tok,
                dk_id,
                ep,
                obj_key,
                sub_ref,
                prov_kind,
                prov_ref,
                kek_ver,
                wrapped_b64,
                _corr,
            ) = params
            self._conn.keys[dk_id] = {
                "data_key_id": dk_id,
                "storage_endpoint_name": ep,
                "bucket_or_container": "lab-bucket",
                "object_key": obj_key,
                "subject_ref": sub_ref or f"storage:{ep}:{obj_key}",
                "provider_kind": prov_kind,
                "provider_ref": prov_ref,
                "kek_version": kek_ver,
                "wrapped_key_b64": wrapped_b64,
                "status": "ACTIVE",
            }
            self.description = [("data_key_id",)]
            self._rows = [
                (
                    dk_id,
                    ep,
                    "lab-bucket",
                    obj_key,
                    self._conn.keys[dk_id]["subject_ref"],
                    "ACTIVE",
                    42,
                    "2026-12-12T00:00:00+00:00",
                )
            ]
        elif "sp_session_storage_data_key_release" in sql:
            _tok, dk_id, ep, obj_key, _corr = params
            rec = self._conn.keys.get(dk_id)
            if not rec:
                self.description = [("data_key_id",)]
                self._rows = []
                return
            assert rec["storage_endpoint_name"] == ep and rec["object_key"] == obj_key
            self.description = [("data_key_id",)]
            self._rows = [
                (
                    rec["data_key_id"],
                    rec["storage_endpoint_name"],
                    rec["bucket_or_container"],
                    rec["object_key"],
                    rec["subject_ref"],
                    rec["provider_kind"],
                    rec["provider_ref"],
                    rec["kek_version"],
                    rec["wrapped_key_b64"],
                    rec["status"],
                    43,
                    "2026-12-12T00:01:00+00:00",
                )
            ]
        else:
            raise AssertionError(f"unexpected SQL: {sql}")

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)


class _FakePortalConn:
    def __init__(self) -> None:
        self.keys: dict[str, dict[str, Any]] = {}

    def cursor(self) -> _FakePortalCursor:
        return _FakePortalCursor(self)


class _FakeGatewayDb:
    backend = "postgres"

    def __init__(self) -> None:
        self.keys: dict[str, dict[str, Any]] = {}
        self.audit_events: list[dict[str, Any]] = []
        self.authorize_error: Optional[Exception] = None
        self.release_error: Optional[Exception] = None
        self.authorize_calls: int = 0

    def worker_authorize_storage_data_key(
        self,
        auth: WorkerCallAuth,
        *,
        storage_endpoint_name: str,
        object_key: str,
        node_execution_id: int,
    ) -> dict[str, Any]:
        self.authorize_calls += 1
        if self.authorize_error is not None:
            raise self.authorize_error
        return {
            "workflow_instance_id": 100,
            "study_row_id": 7,
            "site_id": 3,
            "provider": "s3",
            "bucket_or_container": "lab-bucket",
            "object_prefix": "runs/",
            "lease_expires_at_utc": "2026-12-12T01:00:00+00:00",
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
        sub = subject_ref or f"storage:{storage_endpoint_name}:{object_key}"
        self.keys[data_key_id] = {
            "data_key_id": data_key_id,
            "storage_endpoint_name": storage_endpoint_name,
            "provider": "s3",
            "bucket_or_container": "lab-bucket",
            "object_key": object_key,
            "subject_ref": sub,
            "provider_kind": provider_kind,
            "provider_ref": provider_ref,
            "kek_version": kek_version,
            "wrapped_key_b64": wrapped_key_b64,
            "lease_expires_at_utc": "2026-12-12T01:00:00+00:00",
        }
        self.audit_events.append(
            {
                "operation": "data_key_issue",
                "outcome": "allowed",
                "correlation_id": correlation_id,
                "object_key": object_key,
            }
        )
        return {
            "audit_id": len(self.audit_events),
            "data_key_id": data_key_id,
            "storage_endpoint_name": storage_endpoint_name,
            "provider": "s3",
            "bucket_or_container": "lab-bucket",
            "object_key": object_key,
            "subject_ref": sub,
            "lease_expires_at_utc": "2026-12-12T01:00:00+00:00",
            "recorded_at_utc": "2026-12-12T00:00:00+00:00",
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
        if self.release_error is not None:
            raise self.release_error
        rec = self.keys.get(data_key_id)
        if not rec:
            raise StorageKeyAccessError(404, "STORAGE_KEY_NOT_FOUND", "not found")
        if rec["storage_endpoint_name"] != storage_endpoint_name or rec["object_key"] != object_key:
            raise StorageKeyAccessError(403, "STORAGE_KEY_FORBIDDEN", "scope mismatch")
        self.audit_events.append(
            {
                "operation": "data_key_release",
                "outcome": "allowed",
                "correlation_id": correlation_id,
                "object_key": object_key,
            }
        )
        return {
            "audit_id": len(self.audit_events),
            **rec,
            "recorded_at_utc": "2026-12-12T00:01:00+00:00",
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
        self.audit_events.append(
            {
                "operation": operation,
                "outcome": outcome,
                "error_code": error_code,
                "correlation_id": correlation_id,
                "object_key": object_key,
                "storage_endpoint_name": storage_endpoint_name,
            }
        )
        return {"audit_id": len(self.audit_events), "recorded_at_utc": "2026-12-12T00:02:00+00:00"}


def test_storage_object_aad_and_envelope_roundtrip() -> None:
    assert validate_storage_object_key("runs/subject-1/data.bin") == "runs/subject-1/data.bin"
    assert storage_object_aad("ep-raw", "runs/subject-1/data.bin") == b"storage_object:ep-raw:runs/subject-1/data.bin"

    for bad in ("", "   ", "/abs/path.bin", "runs/../secret.bin", "runs/bad\x00key"):
        with pytest.raises(ValueError):
            validate_storage_object_key(bad)

    dek = os.urandom(32)
    raw = b"binary-storage-payload-\x00\xff"
    env = encrypt_storage_object_bytes(
        raw,
        data_key=dek,
        data_key_id="dk-test-1",
        storage_endpoint_name="ep-raw",
        object_key="runs/subject-1/data.bin",
    )
    assert env["$goliath_enc"] == STORAGE_OBJECT_ENVELOPE_VERSION
    assert env["alg"] == STORAGE_OBJECT_ENVELOPE_ALG
    assert env["purpose"] == STORAGE_OBJECT_KEY_PURPOSE
    assert decrypt_storage_object_bytes(env, data_key=dek) == raw

    with pytest.raises(Exception):
        decrypt_storage_object_bytes(env, data_key=dek, storage_endpoint_name="ep-other")
    with pytest.raises(Exception):
        decrypt_storage_object_bytes(env, data_key=dek, object_key="runs/subject-2/data.bin")


def test_portal_session_storage_object_key_lifecycle_and_kek_rotation(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    conn = _FakePortalConn()

    issued = storage_object_key_issue(
        conn,
        "sess-tok",
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/file.bin",
        subject_ref="subject:1",
        key_provider=provider,
    )
    assert issued["audit_id"] == 42
    assert issued["aad"] == "storage_object:ep-raw:runs/s1/file.bin"

    envelope = encrypt_storage_object_bytes(
        b"sensitive-file-bytes",
        data_key=issued["data_key"],
        data_key_id=issued["data_key_id"],
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/file.bin",
    )

    released = storage_object_key_release(
        conn,
        "sess-tok",
        data_key_id=issued["data_key_id"],
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/file.bin",
        key_provider=provider,
    )
    assert decrypt_storage_object_bytes(envelope, data_key=released["data_key"]) == b"sensitive-file-bytes"

    # KEK rotation + rewrap using data_key_id as AAD (matching goliath-vault rotate-kek).
    rec = conn.keys[issued["data_key_id"]]
    new_ver = provider.rotate_kek()
    rewrapped = provider.rewrap_key(
        rec["wrapped_key_b64"],
        kek_version=rec["kek_version"],
        data_key_id=rec["data_key_id"],
        aad=rec["data_key_id"].encode("utf-8"),
    )
    assert rewrapped.kek_version == new_ver
    rec["kek_version"] = rewrapped.kek_version
    rec["wrapped_key_b64"] = rewrapped.wrapped_key_b64

    released_after = storage_object_key_release(
        conn,
        "sess-tok",
        data_key_id=issued["data_key_id"],
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/file.bin",
        key_provider=provider,
    )
    assert decrypt_storage_object_bytes(envelope, data_key=released_after["data_key"]) == b"sensitive-file-bytes"

    # Destroyed key refuses release cleanly.
    rec["status"] = "DESTROYED"
    rec["wrapped_key_b64"] = None
    with pytest.raises(DestroyedKeyError):
        storage_object_key_release(
            conn,
            "sess-tok",
            data_key_id=issued["data_key_id"],
            storage_endpoint_name="ep-raw",
            object_key="runs/s1/file.bin",
            key_provider=provider,
        )


def test_gateway_storage_data_key_routes_and_fail_closed_auditing(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    db = _FakeGatewayDb()
    gw = RestGateway(db, key_provider=provider)  # type: ignore[arg-type]
    auth = WorkerCallAuth(worker_id=10, session_token="sess", identity_token="ident", client_ip="127.0.0.1")

    # Unauthenticated calls fail closed with 401.
    assert gw.dispatch("POST", "/v1/workers/storage/data-keys/issue", {}, worker_auth=None)[0] == 401
    assert gw.dispatch("POST", "/v1/workers/storage/data-keys/release", {}, worker_auth=None)[0] == 401

    # Authorized issue + release round-trip.
    status, issued = gw.dispatch(
        "POST",
        "/v1/workers/storage/data-keys/issue",
        {
            "storage_endpoint_name": "ep-raw",
            "object_key": "runs/s1/obj.bin",
            "node_execution_id": 55,
            "subject_ref": "subject:1",
        },
        worker_auth=auth,
    )
    assert status == 200
    assert db.authorize_calls == 1
    dek = base64.b64decode(issued["data_key_b64"])
    envelope = encrypt_storage_object_bytes(
        b"worker-object-bytes",
        data_key=dek,
        data_key_id=issued["data_key_id"],
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/obj.bin",
    )

    status, released = gw.dispatch(
        "POST",
        "/v1/workers/storage/data-keys/release",
        {
            "data_key_id": issued["data_key_id"],
            "storage_endpoint_name": "ep-raw",
            "object_key": "runs/s1/obj.bin",
            "node_execution_id": 55,
        },
        worker_auth=auth,
    )
    assert status == 200
    assert decrypt_storage_object_bytes(envelope, data_key=base64.b64decode(released["data_key_b64"])) == b"worker-object-bytes"

    # Denied authorization records outcome='denied' and re-raises StorageKeyAccessError.
    db.authorize_error = StorageKeyAccessError(403, "STORAGE_KEY_FORBIDDEN", "lease expired")
    with pytest.raises(StorageKeyAccessError) as exc_info:
        gw.dispatch(
            "POST",
            "/v1/workers/storage/data-keys/issue",
            {
                "storage_endpoint_name": "ep-raw",
                "object_key": "runs/s1/denied.bin",
                "node_execution_id": 55,
            },
            worker_auth=auth,
        )
    assert exc_info.value.status_code == 403
    assert db.audit_events[-1]["operation"] == "data_key_issue"
    assert db.audit_events[-1]["outcome"] == "denied"
    assert db.audit_events[-1]["error_code"] == "STORAGE_KEY_FORBIDDEN"
    db.authorize_error = None

    # Shredded key at KeyProvider layer returns 410 and audits denied.
    provider.destroy_key(issued["data_key_id"])
    status, body = gw.dispatch(
        "POST",
        "/v1/workers/storage/data-keys/release",
        {
            "data_key_id": issued["data_key_id"],
            "storage_endpoint_name": "ep-raw",
            "object_key": "runs/s1/obj.bin",
            "node_execution_id": 55,
        },
        worker_auth=auth,
    )
    assert status == 410
    assert body["error_code"] == "DATA_KEY_DESTROYED"
    assert db.audit_events[-1]["operation"] == "data_key_release"
    assert db.audit_events[-1]["outcome"] == "denied"

    # KeyProvider failure on issue returns 503 and audits error.
    failing_gw = RestGateway(db, key_provider=_FailingKeyProvider())  # type: ignore[arg-type]
    status, body = failing_gw.dispatch(
        "POST",
        "/v1/workers/storage/data-keys/issue",
        {
            "storage_endpoint_name": "ep-raw",
            "object_key": "runs/s1/fail.bin",
            "node_execution_id": 55,
        },
        worker_auth=auth,
    )
    assert status == 503
    assert db.audit_events[-1]["operation"] == "data_key_issue"
    assert db.audit_events[-1]["outcome"] == "error"


def test_worker_client_storage_data_key_requests() -> None:
    calls: list[tuple[str, dict[str, Any]]] = []
    client = WorkflowRestClient("https://gateway.example/v1")
    client._session_token = "sess-tok"
    client._identity_token = "ident-tok"

    def _fake_post(path: str, body: dict[str, Any]) -> dict[str, Any]:
        calls.append((path, body))
        return {"ok": True}

    client._post_json = _fake_post  # type: ignore[method-assign]

    client.issue_storage_data_key(
        11,
        "ident-tok",
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/a.bin",
        node_execution_id=77,
        subject_ref="subject:1",
    )
    client.release_storage_data_key(
        11,
        "ident-tok",
        data_key_id="dk-123",
        storage_endpoint_name="ep-raw",
        object_key="runs/s1/a.bin",
        node_execution_id=77,
    )

    assert calls == [
        (
            "/workers/storage/data-keys/issue",
            {
                "worker_id": 11,
                "storage_endpoint_name": "ep-raw",
                "object_key": "runs/s1/a.bin",
                "node_execution_id": 77,
                "subject_ref": "subject:1",
            },
        ),
        (
            "/workers/storage/data-keys/release",
            {
                "worker_id": 11,
                "data_key_id": "dk-123",
                "storage_endpoint_name": "ep-raw",
                "object_key": "runs/s1/a.bin",
                "node_execution_id": 77,
            },
        ),
    ]
