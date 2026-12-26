"""Live Meta object restricted-field encryption on write and authorized decryption on read (G1)."""

from __future__ import annotations

import json
import os
from typing import Any, Callable, Mapping, Optional, Sequence
import uuid

from .envelope import (
    decrypt_restricted_fields,
    encrypt_restricted_fields,
    is_encrypted_envelope,
)
from .key_providers import KeyProvider, KeyProviderSecurityError, is_production_env, production_policy_env
from .providers import key_provider_from_env


def _assert_key_provider_allowed(
    provider: KeyProvider,
    env: Optional[Mapping[str, str]] = None,
) -> None:
    """Fail closed if a local dev KeyProvider is supplied when running in production mode."""
    kind = str(getattr(provider, "provider_kind", "") or "").strip().lower()
    if is_production_env(production_policy_env(env)) and kind == "local":
        raise KeyProviderSecurityError(
            "LocalKeyProvider is prohibited in production environments; configure OpenBao "
            "(GOLIATH_KEY_PROVIDER=openbao) or another production-approved KeyProvider"
        )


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


def _has_plaintext_restricted(
    document: Mapping[str, Any],
    restricted_fields: set[str],
) -> bool:
    for field in restricted_fields:
        val = document.get(field)
        if val is not None and not is_encrypted_envelope(val):
            return True
    return False


def _has_any_restricted_value(
    document: Mapping[str, Any],
    restricted_fields: set[str],
) -> bool:
    for field in restricted_fields:
        if document.get(field) is not None:
            return True
    return False


def _parse_document(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str):
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    return {}


def meta_obj_insert_encrypted(
    conn: Any,
    session_token: str,
    class_name: str,
    document: Mapping[str, Any],
    *,
    key_provider: Optional[KeyProvider] = None,
    subject_ref: Optional[str] = None,
    provider_ref: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> int:
    """Encrypt any plaintext ``restricted`` fields on ``class_name`` and insert the Meta object.

    Fails closed if the key provider is missing, prohibited, or errors while wrapping a DEK.
    """
    restricted_rows = _query_rows(
        conn,
        "SELECT field_name FROM portal.sp_session_meta_restricted_fields(%s, %s)",
        (session_token, class_name),
    )
    restricted_fields = {str(r[0]) for r in restricted_rows}
    payload: dict[str, Any] = dict(document)

    if restricted_fields and _has_plaintext_restricted(payload, restricted_fields):
        provider = key_provider if key_provider is not None else key_provider_from_env(env)
        _assert_key_provider_allowed(provider, env)
        data_key_id = f"dk-{uuid.uuid4()}"
        dek = os.urandom(32)
        wrapped = provider.wrap_key(dek, aad=data_key_id.encode("utf-8"))
        _query_rows(
            conn,
            "SELECT data_key_id FROM portal.sp_session_data_key_register(%s, %s, %s, %s, %s, %s, %s, %s)",
            (
                session_token,
                data_key_id,
                subject_ref,
                "meta_field",
                provider.provider_kind,
                provider_ref or _resolve_provider_ref(provider, env),
                wrapped.kek_version,
                wrapped.wrapped_key_b64,
            ),
        )
        payload = encrypt_restricted_fields(
            payload,
            restricted_fields=restricted_fields,
            data_key=dek,
            data_key_id=data_key_id,
            class_name=class_name,
        )

    inserted = _query_rows(
        conn,
        "SELECT portal.sp_session_meta_obj_insert(%s, %s, %s::jsonb)",
        (session_token, class_name, json.dumps(payload)),
    )
    if not inserted or inserted[0][0] is None:
        raise RuntimeError("sp_session_meta_obj_insert returned no row")
    return int(inserted[0][0])


def meta_obj_update_encrypted(
    conn: Any,
    session_token: str,
    obj_id: int,
    document: Mapping[str, Any],
    *,
    key_provider: Optional[KeyProvider] = None,
    subject_ref: Optional[str] = None,
    provider_ref: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> None:
    """Encrypt any plaintext ``restricted`` fields on ``obj_id`` and update the Meta object."""
    restricted_rows = _query_rows(
        conn,
        "SELECT class_name, field_name FROM portal.sp_session_meta_obj_restricted_fields(%s, %s)",
        (session_token, obj_id),
    )
    restricted_fields = {str(r[1]) for r in restricted_rows}
    class_name = str(restricted_rows[0][0]) if restricted_rows else ""
    payload: dict[str, Any] = dict(document)

    if class_name and restricted_fields and _has_plaintext_restricted(payload, restricted_fields):
        provider = key_provider if key_provider is not None else key_provider_from_env(env)
        _assert_key_provider_allowed(provider, env)
        data_key_id = f"dk-{uuid.uuid4()}"
        dek = os.urandom(32)
        wrapped = provider.wrap_key(dek, aad=data_key_id.encode("utf-8"))
        _query_rows(
            conn,
            "SELECT data_key_id FROM portal.sp_session_data_key_register(%s, %s, %s, %s, %s, %s, %s, %s)",
            (
                session_token,
                data_key_id,
                subject_ref if subject_ref is not None else f"meta:obj:{obj_id}",
                "meta_field",
                provider.provider_kind,
                provider_ref or _resolve_provider_ref(provider, env),
                wrapped.kek_version,
                wrapped.wrapped_key_b64,
            ),
        )
        payload = encrypt_restricted_fields(
            payload,
            restricted_fields=restricted_fields,
            data_key=dek,
            data_key_id=data_key_id,
            class_name=class_name,
        )

    _query_rows(
        conn,
        "SELECT portal.sp_session_meta_obj_update(%s, %s, %s::jsonb)",
        (session_token, obj_id, json.dumps(payload)),
    )


def meta_obj_get_decrypted(
    conn: Any,
    session_token: str,
    obj_id: int,
    *,
    key_provider: Optional[KeyProvider] = None,
    key_provider_for_kind: Optional[Callable[[str], KeyProvider]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    """Read a Meta object and decrypt ``restricted`` fields only when the session is authorized.

    Unauthorized readers receive ``[REDACTED]`` without touching key material.
    KeyProvider errors fail closed.
    """
    rows = _query_rows(
        conn,
        "SELECT obj_id, class_id, class_name, document FROM portal.sp_session_meta_obj_get(%s, %s)",
        (session_token, obj_id),
    )
    if not rows:
        raise LookupError(f"meta object {obj_id} not found")

    got_obj_id, got_class_id, got_class_name, raw_doc = rows[0]
    class_name = str(got_class_name)
    document = _parse_document(raw_doc)

    restricted_rows = _query_rows(
        conn,
        "SELECT field_name FROM portal.sp_session_meta_obj_restricted_fields(%s, %s)",
        (session_token, obj_id),
    )
    restricted_fields = {str(r[0]) for r in restricted_rows}

    if restricted_fields and _has_any_restricted_value(document, restricted_fields):
        auth_rows = _query_rows(
            conn,
            "SELECT portal.sp_session_can_decrypt_restricted(%s, %s)",
            (session_token, obj_id),
        )
        authorized = bool(auth_rows and auth_rows[0][0])

        unwrapped_cache: dict[str, Optional[bytes]] = {}

        def _resolve_key(data_key_id: str) -> Optional[bytes]:
            if data_key_id in unwrapped_cache:
                return unwrapped_cache[data_key_id]
            dk_rows = _query_rows(
                conn,
                "SELECT data_key_id, provider_kind, kek_version, wrapped_key_b64, status "
                "FROM portal.sp_session_data_key_get(%s, %s)",
                (session_token, data_key_id),
            )
            if not dk_rows:
                unwrapped_cache[data_key_id] = None
                return None
            rec_id, rec_kind, rec_ver, rec_wrapped, rec_status = dk_rows[0]
            if str(rec_status) == "DESTROYED" or rec_wrapped is None:
                unwrapped_cache[data_key_id] = None
                return None
            if key_provider is not None:
                provider = key_provider
            elif key_provider_for_kind is not None:
                provider = key_provider_for_kind(str(rec_kind))
            else:
                provider = key_provider_from_env(env, kind=str(rec_kind))
            _assert_key_provider_allowed(provider, env)
            key = provider.unwrap_key(
                str(rec_wrapped),
                kek_version=str(rec_ver),
                data_key_id=str(rec_id),
                aad=str(rec_id).encode("utf-8"),
            )
            unwrapped_cache[data_key_id] = key
            return key

        document = decrypt_restricted_fields(
            document,
            restricted_fields=restricted_fields,
            class_name=class_name,
            authorized=authorized,
            resolve_data_key=_resolve_key,
        )

    return {
        "obj_id": int(got_obj_id),
        "class_id": int(got_class_id),
        "class_name": class_name,
        "document": document,
    }
