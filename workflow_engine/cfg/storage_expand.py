"""Expand named storage endpoints + credentials into worker wire-format JSON."""

from __future__ import annotations

import re
from copy import deepcopy
from typing import Any, Dict, Mapping, Optional

from .store import ConfigStore


_REFERENCE_AUTH_MODES = frozenset(
    {
        "azure_key_vault",
        "encrypted_file",
        "instance_profile",
        "default_credential",
        "application_default",
        "workload_identity",
        "credential_ref",
    }
)

_SENSITIVE_CREDENTIAL_KEYS = frozenset(
    {
        "secretAccessKey",
        "accessKeyId",
        "sasToken",
        "connectionString",
        "password",
        "clientSecret",
        "privateKey",
        "apiKey",
        "token",
        "applicationKey",
        "ciphertext_b64",
        "nonce_b64",
        "$goliath_enc",
    }
)


def redact_credential(secret: Dict[str, Any]) -> Dict[str, Any]:
    """Return non-secret authMode/reference summary for list/portal APIs."""
    out: Dict[str, Any] = {"authMode": secret.get("authMode", "unknown")}
    if secret.get("data_key_id"):
        out["dataKeyId"] = secret["data_key_id"]
    if secret.get("$goliath_enc") == "v1":
        out["encrypted"] = True
    return out


def _strip_sensitive_fields(raw: Mapping[str, Any]) -> Dict[str, Any]:
    return {
        k: v
        for k, v in raw.items()
        if k not in _SENSITIVE_CREDENTIAL_KEYS and not k.lower().endswith("secret")
    }


def assemble_storage_location(
    location: Dict[str, Any],
    *,
    provider: str,
    prefix: Optional[str] = None,
    endpoint_name: Optional[str] = None,
    credential_name: Optional[str] = None,
    credential_version: Optional[str] = None,
    content_hash: Optional[str] = None,
    secret: Optional[Dict[str, Any]] = None,
    auth_hint: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Build typed storage location JSON for workers without leaking plaintext secrets (W13).

    Reference auth modes (``azure_key_vault``, ``encrypted_file``, managed identity /
    ``instance_profile``, ``default_credential``, ``application_default``) pass only non-secret
    reference attributes. Stored concrete or encrypted credentials emit a ``credential_ref``
    descriptor so workers obtain short-lived scoped credentials locally and log access via
    ``POST /v1/workers/storage/audit``.
    """
    out = _strip_sensitive_fields(deepcopy(location))
    out["type"] = provider

    if prefix is not None:
        out["prefix"] = prefix

    out.pop("credentialName", None)
    out.pop("credential_name", None)
    out.pop("authMode", None)

    if isinstance(out.get("credentials"), dict):
        out["credentials"] = _strip_sensitive_fields(out["credentials"])

    if secret is not None:
        auth = str(secret.get("authMode") or "")
        if auth in ("azure_key_vault", "encrypted_file"):
            out["credentials"] = {
                k: v
                for k, v in secret.items()
                if k
                in (
                    "authMode",
                    "vaultUrl",
                    "secretName",
                    "path",
                    "materializeAs",
                    "azure_key_vault_url",
                    "azure_secret_name",
                    "encrypted_file_path",
                )
            }
        elif auth == "vault_ref":
            # Vault-backed credential: the worker asks the gateway, which records the
            # issuance in the storage ledger and returns a short-lived secret (G2/G6).
            cred_ref: Dict[str, Any] = {
                "authMode": "credential_ref",
                "provider": provider,
                "auditRequired": True,
                "issuer": "gateway",
                "issueEndpoint": "/v1/workers/storage/credentials",
            }
            if endpoint_name:
                cred_ref["storageEndpointName"] = endpoint_name
            out["credentials"] = cred_ref
        elif auth in _REFERENCE_AUTH_MODES:
            out["credentials"] = {"authMode": auth}
        else:
            ref_creds: Dict[str, Any] = {
                "authMode": "credential_ref",
                "provider": provider,
                "auditRequired": True,
            }
            if secret.get("data_key_id"):
                ref_creds["dataKeyId"] = secret["data_key_id"]
            if auth:
                ref_creds["underlyingAuthMode"] = auth
            out["credentials"] = ref_creds
    elif provider in ("file",):
        pass
    elif auth_hint in ("instance_profile", "default_credential", "application_default", "workload_identity"):
        out["credentials"] = {"authMode": auth_hint}
    elif "credentials" not in out:
        if provider == "s3":
            out["credentials"] = {"authMode": "instance_profile"}
        elif provider == "azure_blob":
            out["credentials"] = {"authMode": "default_credential"}
        elif provider == "gcs":
            out["credentials"] = {"authMode": "application_default"}

    if endpoint_name:
        out["storageEndpointName"] = endpoint_name

    if credential_name:
        out["credentialName"] = credential_name
        if credential_version is not None:
            out["credentialVersion"] = credential_version
        if content_hash is not None:
            out["contentHash"] = content_hash
        creds = out.get("credentials")
        if isinstance(creds, dict):
            creds = dict(creds)
            creds["credentialName"] = credential_name
            if credential_version is not None:
                creds["credentialVersion"] = credential_version
            if content_hash is not None:
                creds["contentHash"] = content_hash
            creds["auditRequired"] = True
            out["credentials"] = creds

    if provider != "file":
        out["auditRequired"] = True

    return out


def expand_storage_endpoint(
    store: ConfigStore,
    endpoint_name: str,
    *,
    prefix: Optional[str] = None,
    endpoint_version: Optional[str] = None,
    credential_version: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Build a typed storage location (source or destination) JSON for workers.

    Location comes from ``cfg.storage_endpoint``; secrets from ``cfg.credential``
    referenced by ``credentialName`` (or embedded auth modes that need no secret).
    """
    ep = store.get(
        "storage_endpoint",
        endpoint_name,
        version=endpoint_version,
        published_only=True,
    )
    if ep is None:
        # Fall back to any status for local draft workflows
        ep = store.get("storage_endpoint", endpoint_name, version=endpoint_version)
    if ep is None:
        raise KeyError(f"storage_endpoint not found: {endpoint_name}")

    location = deepcopy(ep.document)
    provider = (
        ep.extra.get("provider")
        or location.get("type")
        or location.get("provider")
        or "file"
    )
    cred_name = (
        ep.extra.get("credentialName")
        or location.get("credentialName")
        or location.get("credential_name")
    )
    auth_hint = location.get("authMode")

    secret: Optional[Dict[str, Any]] = None
    cred_ver: Optional[str] = None
    cred_hash: Optional[str] = None
    if cred_name:
        cred = store.get(
            "credential",
            cred_name,
            version=credential_version,
            published_only=False,
            include_secret=True,
        )
        if cred is None or not cred.secret:
            raise KeyError(f"credential not found: {cred_name}")
        secret = deepcopy(cred.secret)
        cred_ver = cred.version
        cred_hash = cred.content_hash

    return assemble_storage_location(
        location,
        provider=str(provider),
        prefix=prefix,
        endpoint_name=endpoint_name,
        credential_name=cred_name,
        credential_version=cred_ver,
        content_hash=cred_hash,
        secret=secret,
        auth_hint=str(auth_hint) if auth_hint else None,
    )


# A storage_profile names endpoints by role: ``<role>StorageEndpoint`` expands to ``<role>Storage``.
# Roles are chosen by the child app (for example ``inputStorageEndpoint`` → ``inputStorage``);
# the platform does not know any domain role names.
_PROFILE_ENDPOINT_KEY = re.compile(r"^([a-z][A-Za-z0-9]*)StorageEndpoint$")


def expand_storage_profile(
    store: ConfigStore,
    profile_name: str,
    *,
    sample_prefix: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Expand a storage_profile document that references named endpoints by role.

    Expected profile shape (role names are the child app's)::

        {
          "inputStorageEndpoint": "lab-aws",
          "archiveStorageEndpoint": "archive-azure",
          ...
        }

    Every ``<role>StorageEndpoint`` key with a non-empty value becomes ``<role>Storage`` in the result.
    """
    rec = store.get("storage_profile", profile_name, published_only=True) or store.get(
        "storage_profile", profile_name
    )
    if rec is None:
        raise KeyError(f"storage_profile not found: {profile_name}")
    doc = deepcopy(rec.document)
    out: Dict[str, Any] = {"name": profile_name, "document": doc}
    for key in sorted(doc):
        match = _PROFILE_ENDPOINT_KEY.match(str(key))
        endpoint = doc.get(key)
        if match and isinstance(endpoint, str) and endpoint:
            out[f"{match.group(1)}Storage"] = expand_storage_endpoint(store, endpoint, prefix=sample_prefix)
    return out
