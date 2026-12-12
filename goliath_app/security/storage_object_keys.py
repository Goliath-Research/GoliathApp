"""storage_object data keys and envelope encryption/decryption helpers (G3)."""

from __future__ import annotations

import base64
import os
import re
from typing import Any, Callable, Mapping, Optional, Sequence
import uuid

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .key_providers import DestroyedKeyError, KeyProvider
from .providers import key_provider_from_env

STORAGE_OBJECT_KEY_PURPOSE = "storage_object"
STORAGE_OBJECT_ENVELOPE_VERSION = "v1"
STORAGE_OBJECT_ENVELOPE_ALG = "AES-256-GCM"

_PATH_TRAVERSAL_RE = re.compile(r"(^|/)\.\.(/|$)")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")


def _query_rows(conn: Any, sql: str, params: Sequence[Any]) -> list[tuple[Any, ...]]:
    with conn.cursor() as cur:
        cur.execute(sql, tuple(params))
        rows = cur.fetchall() if cur.description else []
    return [tuple(r.values()) if isinstance(r, dict) else tuple(r) for r in rows]


def _resolve_provider_ref(
    provider: KeyProvider,
    env: Optional[Mapping[str, str]] = None,
) -> str:
    if provider.provider_kind == "openbao":
        src = env if env is not None else os.environ
        mount = (src.get("GOLIATH_OPENBAO_TRANSIT_MOUNT") or "transit").strip().strip("/") or "transit"
        key = (src.get("GOLIATH_OPENBAO_TRANSIT_KEY") or "goliath-kek").strip() or "goliath-kek"
        return f"{mount}/{key}"
    return provider.provider_kind


def validate_storage_object_key(object_key: str) -> str:
    """Validate and normalize a storage object key (reject empty, leading slash, traversal, control chars)."""
    key = (object_key or "").strip()
    if not key or len(key) > 1024:
        raise ValueError("object_key must be between 1 and 1024 characters")
    if key.startswith("/") or _CONTROL_CHAR_RE.search(key) or _PATH_TRAVERSAL_RE.search(key):
        raise ValueError("object_key contains disallowed path syntax")
    return key


def storage_object_aad(storage_endpoint_name: str, object_key: str) -> bytes:
    """Build deterministic AAD binding ciphertext to its storage endpoint and object key."""
    ep = (storage_endpoint_name or "").strip()
    if not ep:
        raise ValueError("storage_endpoint_name is required")
    key = validate_storage_object_key(object_key)
    return f"storage_object:{ep}:{key}".encode("utf-8")


def encrypt_storage_object_bytes(
    plaintext: bytes,
    *,
    data_key: bytes,
    data_key_id: str,
    storage_endpoint_name: str,
    object_key: str,
) -> dict[str, str]:
    """Encrypt raw storage object bytes with AES-256-GCM bound to endpoint and object_key AAD."""
    if len(data_key) != 32:
        raise ValueError("data_key must be 32 bytes for AES-256-GCM")
    if not (data_key_id or "").strip():
        raise ValueError("data_key_id is required")
    aad = storage_object_aad(storage_endpoint_name, object_key)
    nonce = os.urandom(12)
    ciphertext = AESGCM(data_key).encrypt(nonce, plaintext, aad)
    return {
        "$goliath_enc": STORAGE_OBJECT_ENVELOPE_VERSION,
        "alg": STORAGE_OBJECT_ENVELOPE_ALG,
        "purpose": STORAGE_OBJECT_KEY_PURPOSE,
        "data_key_id": data_key_id.strip(),
        "storage_endpoint_name": storage_endpoint_name.strip(),
        "object_key": validate_storage_object_key(object_key),
        "nonce_b64": base64.b64encode(nonce).decode("ascii"),
        "ciphertext_b64": base64.b64encode(ciphertext).decode("ascii"),
    }


def decrypt_storage_object_bytes(
    envelope: Mapping[str, Any],
    *,
    data_key: bytes,
    storage_endpoint_name: Optional[str] = None,
    object_key: Optional[str] = None,
) -> bytes:
    """Decrypt a storage_object AES-256-GCM envelope, verifying endpoint/object AAD binding."""
    if len(data_key) != 32:
        raise ValueError("data_key must be 32 bytes for AES-256-GCM")
    if (
        envelope.get("$goliath_enc") != STORAGE_OBJECT_ENVELOPE_VERSION
        or envelope.get("alg") != STORAGE_OBJECT_ENVELOPE_ALG
    ):
        raise ValueError("Expected $goliath_enc=v1 AES-256-GCM storage_object envelope")
    ep = (storage_endpoint_name or str(envelope.get("storage_endpoint_name") or "")).strip()
    obj_key = validate_storage_object_key(object_key or str(envelope.get("object_key") or ""))
    aad = storage_object_aad(ep, obj_key)
    nonce = base64.b64decode(str(envelope["nonce_b64"]))
    ciphertext = base64.b64decode(str(envelope["ciphertext_b64"]))
    return AESGCM(data_key).decrypt(nonce, ciphertext, aad)


def storage_object_key_issue(
    conn: Any,
    session_token: str,
    *,
    storage_endpoint_name: str,
    object_key: str,
    subject_ref: Optional[str] = None,
    key_provider: Optional[KeyProvider] = None,
    provider_ref: Optional[str] = None,
    correlation_id: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    """Generate, wrap, and register a ``storage_object`` DEK for an authorized portal session."""
    ep = (storage_endpoint_name or "").strip()
    key = validate_storage_object_key(object_key)
    if not ep:
        raise ValueError("storage_endpoint_name is required")

    provider = key_provider if key_provider is not None else key_provider_from_env(env)
    data_key_id = f"dk-{uuid.uuid4()}"
    dek = os.urandom(32)
    wrapped = provider.wrap_key(dek, aad=data_key_id.encode("utf-8"))

    rows = _query_rows(
        conn,
        "SELECT data_key_id, storage_endpoint_name, bucket_or_container, object_key, "
        "subject_ref, status, audit_id, created_at_utc "
        "FROM portal.sp_session_storage_data_key_register(%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)",
        (
            session_token,
            data_key_id,
            ep,
            key,
            subject_ref,
            provider.provider_kind,
            provider_ref or _resolve_provider_ref(provider, env),
            wrapped.kek_version,
            wrapped.wrapped_key_b64,
            correlation_id,
        ),
    )
    if not rows:
        raise RuntimeError("sp_session_storage_data_key_register returned no row")

    rec_id, rec_ep, rec_bucket, rec_obj_key, rec_sub, rec_status, rec_audit_id, rec_created = rows[0]
    return {
        "data_key_id": str(rec_id),
        "data_key": dek,
        "data_key_b64": base64.b64encode(dek).decode("ascii"),
        "alg": STORAGE_OBJECT_ENVELOPE_ALG,
        "aad": storage_object_aad(str(rec_ep), str(rec_obj_key)).decode("utf-8"),
        "storage_endpoint_name": str(rec_ep),
        "bucket_or_container": str(rec_bucket),
        "object_key": str(rec_obj_key),
        "subject_ref": str(rec_sub) if rec_sub is not None else None,
        "status": str(rec_status),
        "audit_id": int(rec_audit_id),
        "created_at_utc": str(rec_created),
    }


def storage_object_key_release(
    conn: Any,
    session_token: str,
    *,
    data_key_id: str,
    storage_endpoint_name: str,
    object_key: str,
    key_provider: Optional[KeyProvider] = None,
    key_provider_for_kind: Optional[Callable[[str], KeyProvider]] = None,
    correlation_id: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    """Release and unwrap a ``storage_object`` DEK for an authorized portal session."""
    dk_id = (data_key_id or "").strip()
    ep = (storage_endpoint_name or "").strip()
    key = validate_storage_object_key(object_key)
    if not dk_id or not ep:
        raise ValueError("data_key_id and storage_endpoint_name are required")

    rows = _query_rows(
        conn,
        "SELECT data_key_id, storage_endpoint_name, bucket_or_container, object_key, "
        "subject_ref, provider_kind, provider_ref, kek_version, wrapped_key_b64, status, "
        "audit_id, recorded_at_utc "
        "FROM portal.sp_session_storage_data_key_release(%s, %s, %s, %s, %s)",
        (session_token, dk_id, ep, key, correlation_id),
    )
    if not rows:
        raise LookupError(f"storage_object data key {dk_id!r} not found")

    (
        rec_id,
        rec_ep,
        rec_bucket,
        rec_obj_key,
        rec_sub,
        rec_kind,
        _rec_ref,
        rec_ver,
        rec_wrapped,
        rec_status,
        rec_audit_id,
        rec_ts,
    ) = rows[0]

    if str(rec_status) == "DESTROYED" or rec_wrapped is None:
        raise DestroyedKeyError(f"storage_object data key {rec_id!r} has been shredded")

    if key_provider is not None:
        provider = key_provider
    elif key_provider_for_kind is not None:
        provider = key_provider_for_kind(str(rec_kind))
    else:
        provider = key_provider_from_env(env, kind=str(rec_kind))

    dek = provider.unwrap_key(
        str(rec_wrapped),
        kek_version=str(rec_ver),
        data_key_id=str(rec_id),
        aad=str(rec_id).encode("utf-8"),
    )

    return {
        "data_key_id": str(rec_id),
        "data_key": dek,
        "data_key_b64": base64.b64encode(dek).decode("ascii"),
        "alg": STORAGE_OBJECT_ENVELOPE_ALG,
        "aad": storage_object_aad(str(rec_ep), str(rec_obj_key)).decode("utf-8"),
        "storage_endpoint_name": str(rec_ep),
        "bucket_or_container": str(rec_bucket),
        "object_key": str(rec_obj_key),
        "subject_ref": str(rec_sub) if rec_sub is not None else None,
        "status": str(rec_status),
        "audit_id": int(rec_audit_id),
        "recorded_at_utc": str(rec_ts),
    }
