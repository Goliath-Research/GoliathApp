"""Field-level AES-256-GCM envelope encryption and keyed blind indexing (W12/W14)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
from typing import Any, Callable, Mapping, Optional

from .key_providers import DestroyedKeyError

ENVELOPE_VERSION = "v1"
ENVELOPE_ALG = "AES-256-GCM"
SHREDDED_PLACEHOLDER = "[SHREDDED]"
REDACTED_PLACEHOLDER = "[REDACTED]"


def is_encrypted_envelope(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and value.get("$goliath_enc") == ENVELOPE_VERSION
        and value.get("alg") == ENVELOPE_ALG
        and isinstance(value.get("data_key_id"), str)
        and bool(value["data_key_id"].strip())
        and isinstance(value.get("nonce_b64"), str)
        and isinstance(value.get("ciphertext_b64"), str)
    )


def encrypt_value(
    value: Any,
    *,
    data_key: bytes,
    data_key_id: str,
    aad: str = "",
) -> dict[str, str]:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if len(data_key) != 32:
        raise ValueError("data_key must be 32 bytes for AES-256-GCM")
    nonce = os.urandom(12)
    plaintext = json.dumps(value, separators=(",", ":"), sort_keys=True).encode("utf-8")
    ct = AESGCM(data_key).encrypt(nonce, plaintext, aad.encode("utf-8"))
    return {
        "$goliath_enc": ENVELOPE_VERSION,
        "alg": ENVELOPE_ALG,
        "data_key_id": data_key_id,
        "nonce_b64": base64.b64encode(nonce).decode("ascii"),
        "ciphertext_b64": base64.b64encode(ct).decode("ascii"),
    }


def decrypt_value(
    envelope: Mapping[str, Any],
    *,
    data_key: bytes,
    aad: str = "",
) -> Any:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    if not is_encrypted_envelope(envelope):
        raise ValueError("Expected $goliath_enc=v1 AES-256-GCM envelope")
    nonce = base64.b64decode(str(envelope["nonce_b64"]))
    ct = base64.b64decode(str(envelope["ciphertext_b64"]))
    plaintext = AESGCM(data_key).decrypt(nonce, ct, aad.encode("utf-8"))
    return json.loads(plaintext.decode("utf-8"))


def encrypt_restricted_fields(
    document: Mapping[str, Any],
    *,
    restricted_fields: set[str],
    data_key: bytes,
    data_key_id: str,
    class_name: str,
) -> dict[str, Any]:
    out = dict(document)
    for field in restricted_fields:
        if field not in out or out[field] is None or is_encrypted_envelope(out[field]):
            continue
        out[field] = encrypt_value(
            out[field],
            data_key=data_key,
            data_key_id=data_key_id,
            aad=f"{class_name}:{field}",
        )
    return out


def decrypt_restricted_fields(
    document: Mapping[str, Any],
    *,
    restricted_fields: set[str],
    class_name: str,
    authorized: bool,
    resolve_data_key: Callable[[str], Optional[bytes]],
) -> dict[str, Any]:
    out = dict(document)
    for field in restricted_fields:
        if field not in out or out[field] is None:
            continue
        val = out[field]
        if not is_encrypted_envelope(val):
            if not authorized:
                out[field] = REDACTED_PLACEHOLDER
            continue
        if not authorized:
            out[field] = REDACTED_PLACEHOLDER
            continue
        dk_id = str(val["data_key_id"])
        try:
            key = resolve_data_key(dk_id)
        except DestroyedKeyError:
            key = None
        if key is None:
            out[field] = SHREDDED_PLACEHOLDER
            continue
        out[field] = decrypt_value(val, data_key=key, aad=f"{class_name}:{field}")
    return out


def compute_blind_index(
    plaintext: str,
    *,
    blind_index_key: bytes,
    class_name: str,
    field_name: str,
) -> str:
    msg = f"{class_name}:{field_name}:{plaintext.strip().lower()}".encode("utf-8")
    return hmac.new(blind_index_key, msg, hashlib.sha256).hexdigest()
