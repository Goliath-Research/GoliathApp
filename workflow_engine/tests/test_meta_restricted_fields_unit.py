"""Unit tests for G1 live Meta restricted-field encryption on write and decryption on read."""

from __future__ import annotations

import base64
import json
import os
from pathlib import Path
from typing import Any, Optional, Sequence

import pytest

from goliath_app.security import (
    DestroyedKeyError,
    KeyProvider,
    KeyProviderSecurityError,
    LocalKeyProvider,
    REDACTED_PLACEHOLDER,
    SHREDDED_PLACEHOLDER,
    WrappedKeyResult,
    is_encrypted_envelope,
    meta_obj_get_decrypted,
    meta_obj_insert_encrypted,
    meta_obj_update_encrypted,
)


class _FakeCursor:
    def __init__(self, conn: _FakeConn) -> None:
        self._conn = conn
        self._rows: list[tuple[Any, ...]] = []
        self.description: Optional[tuple[Any, ...]] = None

    def __enter__(self) -> _FakeCursor:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def execute(self, sql: str, params: Sequence[Any] = ()) -> None:
        self._conn.calls.append((sql, tuple(params)))
        self._rows = self._conn.handle(sql, tuple(params))
        self.description = (("col",),) if self._rows is not None else None

    def fetchall(self) -> list[tuple[Any, ...]]:
        return list(self._rows)


class _FakeConn:
    def __init__(self, *, restricted_fields: list[str], authorized_decrypt: bool = True) -> None:
        self.restricted_fields = restricted_fields
        self.authorized_decrypt = authorized_decrypt
        self.data_keys: dict[str, dict[str, Any]] = {}
        self.objects: dict[int, dict[str, Any]] = {}
        self.calls: list[tuple[str, tuple[Any, ...]]] = []
        self._next_id = 1

    def cursor(self) -> _FakeCursor:
        return _FakeCursor(self)

    def handle(self, sql: str, params: tuple[Any, ...]) -> list[tuple[Any, ...]]:
        if "sp_session_meta_restricted_fields" in sql:
            return [(f,) for f in self.restricted_fields]
        if "sp_session_meta_obj_restricted_fields" in sql:
            obj_id = int(params[1])
            cls = self.objects[obj_id]["class_name"]
            if "SELECT class_name, field_name" in sql:
                return [(cls, f) for f in self.restricted_fields]
            return [(f,) for f in self.restricted_fields]
        if "sp_session_data_key_register" in sql:
            _, dk_id, subj, purpose, kind, pref, ver, wrapped = params
            self.data_keys[str(dk_id)] = {
                "data_key_id": str(dk_id),
                "subject_ref": subj,
                "purpose": purpose,
                "provider_kind": str(kind),
                "provider_ref": str(pref),
                "kek_version": str(ver),
                "wrapped_key_b64": str(wrapped),
                "status": "ACTIVE",
            }
            return [(str(dk_id),)]
        if "sp_session_data_key_get" in sql:
            dk_id = str(params[1])
            rec = self.data_keys.get(dk_id)
            if not rec:
                return []
            return [
                (
                    rec["data_key_id"],
                    rec["provider_kind"],
                    rec["kek_version"],
                    rec["wrapped_key_b64"],
                    rec["status"],
                )
            ]
        if "sp_session_meta_obj_insert" in sql:
            _, cls, doc_json = params
            obj_id = self._next_id
            self._next_id += 1
            self.objects[obj_id] = {
                "obj_id": obj_id,
                "class_id": 100,
                "class_name": str(cls),
                "document": json.loads(str(doc_json)),
            }
            return [(obj_id,)]
        if "sp_session_meta_obj_update" in sql:
            _, obj_id, doc_json = params
            self.objects[int(obj_id)]["document"].update(json.loads(str(doc_json)))
            return []
        if "sp_session_meta_obj_get" in sql:
            obj_id = int(params[1])
            obj = self.objects.get(obj_id)
            if not obj:
                return []
            return [(obj["obj_id"], obj["class_id"], obj["class_name"], obj["document"])]
        if "sp_session_can_decrypt_restricted" in sql:
            return [(self.authorized_decrypt,)]
        raise AssertionError(f"unexpected SQL: {sql}")


class _FailingKeyProvider(KeyProvider):
    provider_kind = "openbao"

    def active_kek_version(self) -> str:
        return "v1"

    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult:
        raise KeyProviderSecurityError("vault unavailable")

    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes:
        raise KeyProviderSecurityError("vault unavailable")

    def rotate_kek(self) -> str:
        raise KeyProviderSecurityError("vault unavailable")

    def destroy_key(self, data_key_id: str) -> None:
        raise KeyProviderSecurityError("vault unavailable")


def _make_local_provider(tmp_path: Path) -> LocalKeyProvider:
    kek_file = tmp_path / "kek.json"
    kek_file.write_text(
        json.dumps({"active_version": "v1", "keys": {"v1": base64.b64encode(os.urandom(32)).decode()}}),
        encoding="utf-8",
    )
    return LocalKeyProvider(kek_file)


def test_insert_update_and_authorized_read_round_trip(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    conn = _FakeConn(restricted_fields=["SecretId"], authorized_decrypt=True)

    obj_id = meta_obj_insert_encrypted(
        conn,
        "tok-writer",
        "domain/Subject",
        {"Label": "Alice", "SecretId": "SSN-111"},
        key_provider=provider,
    )
    stored = conn.objects[obj_id]["document"]
    assert stored["Label"] == "Alice"
    assert is_encrypted_envelope(stored["SecretId"])
    assert "SSN-111" not in json.dumps(stored)

    got = meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=provider)
    assert got["document"] == {"Label": "Alice", "SecretId": "SSN-111"}

    meta_obj_update_encrypted(
        conn,
        "tok-writer",
        obj_id,
        {"SecretId": "SSN-222"},
        key_provider=provider,
    )
    stored_after = conn.objects[obj_id]["document"]
    assert is_encrypted_envelope(stored_after["SecretId"])
    assert "SSN-222" not in json.dumps(stored_after)

    got_after = meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=provider)
    assert got_after["document"]["SecretId"] == "SSN-222"


def test_unauthorized_reader_receives_redacted_and_never_fetches_key(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    conn = _FakeConn(restricted_fields=["SecretId"], authorized_decrypt=False)

    obj_id = meta_obj_insert_encrypted(
        conn,
        "tok-writer",
        "domain/Subject",
        {"Label": "Bob", "SecretId": "TOP-SECRET"},
        key_provider=provider,
    )
    conn.calls.clear()

    got = meta_obj_get_decrypted(conn, "tok-unauth", obj_id, key_provider=_FailingKeyProvider())
    assert got["document"]["Label"] == "Bob"
    assert got["document"]["SecretId"] == REDACTED_PLACEHOLDER
    assert not any("sp_session_data_key_get" in sql for sql, _ in conn.calls)


def test_destroyed_key_returns_shredded_placeholder(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    conn = _FakeConn(restricted_fields=["SecretId"], authorized_decrypt=True)

    obj_id = meta_obj_insert_encrypted(
        conn,
        "tok-writer",
        "domain/Subject",
        {"Label": "Carol", "SecretId": "ERASE-ME"},
        key_provider=provider,
    )
    for rec in conn.data_keys.values():
        rec["status"] = "DESTROYED"
        rec["wrapped_key_b64"] = None

    got = meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=provider)
    assert got["document"]["SecretId"] == SHREDDED_PLACEHOLDER

    # Also when provider itself raises DestroyedKeyError
    dk_id = next(iter(conn.data_keys))
    conn.data_keys[dk_id]["status"] = "ACTIVE"
    conn.data_keys[dk_id]["wrapped_key_b64"] = "d3JhcHBlZA=="
    provider.destroy_key(dk_id)
    got2 = meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=provider)
    assert got2["document"]["SecretId"] == SHREDDED_PLACEHOLDER


def test_key_provider_error_fails_closed_on_write_and_read(tmp_path: Path) -> None:
    provider = _make_local_provider(tmp_path)
    failing = _FailingKeyProvider()
    conn = _FakeConn(restricted_fields=["SecretId"], authorized_decrypt=True)

    with pytest.raises(KeyProviderSecurityError, match="vault unavailable"):
        meta_obj_insert_encrypted(
            conn,
            "tok-writer",
            "domain/Subject",
            {"SecretId": "NO-PLAINTEXT"},
            key_provider=failing,
        )
    assert conn.objects == {}
    assert conn.data_keys == {}

    obj_id = meta_obj_insert_encrypted(
        conn,
        "tok-writer",
        "domain/Subject",
        {"SecretId": "SECRET-VAL"},
        key_provider=provider,
    )
    with pytest.raises(KeyProviderSecurityError, match="vault unavailable"):
        meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=failing)


def test_non_restricted_class_skips_key_provider() -> None:
    conn = _FakeConn(restricted_fields=[], authorized_decrypt=True)
    failing = _FailingKeyProvider()
    obj_id = meta_obj_insert_encrypted(
        conn,
        "tok-writer",
        "domain/PublicItem",
        {"Label": "Open"},
        key_provider=failing,
    )
    got = meta_obj_get_decrypted(conn, "tok-reader", obj_id, key_provider=failing)
    assert got["document"] == {"Label": "Open"}
