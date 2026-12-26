"""KeyProvider interface (W11) with the Local (dev/CI) and Azure Key Vault (optional) providers.

The default production provider is OpenBao Transit (``goliath_app.security.openbao``);
choose and extend providers through ``goliath_app.security.providers``.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
import base64
from dataclasses import dataclass
import json
import os
from pathlib import Path
import secrets
from typing import Any, Callable, Mapping, Optional
from urllib import request as urllib_request


class KeyProviderSecurityError(RuntimeError):
    """Raised when key provider configuration or environment violates policy."""


class DestroyedKeyError(KeyProviderSecurityError):
    """Raised when attempting to unwrap a destroyed/shredded key."""


@dataclass(frozen=True)
class WrappedKeyResult:
    wrapped_key_b64: str
    kek_version: str


_PRODUCTION_POLICY_VARS = ("GOLIATH_ENV", "NODE_ENV", "APP_ENV", "GOLIATH_REAL_DATA_TARGET")


def is_production_env(env: Optional[Mapping[str, str]] = None) -> bool:
    """Return True when production key/secret provider policy must be enforced."""
    source = env if env is not None else os.environ
    for var in ("GOLIATH_ENV", "NODE_ENV", "APP_ENV"):
        val = str(source.get(var, "") or "").strip().lower()
        if val in ("prod", "production") or val.endswith(("-prod", "_prod", "-production", "_production")):
            return True
    real_data = str(source.get("GOLIATH_REAL_DATA_TARGET", "") or "").strip().lower()
    return real_data in ("1", "true", "yes")


def production_policy_env(env: Optional[Mapping[str, str]]) -> Optional[Mapping[str, str]]:
    """Merge process-environment production markers when a caller passes a partial env mapping.

    Explicit ``env`` values win. An empty mapping ({}) still means "not production" for
    :func:`is_production_env`, but provider factories must fail closed when the process is
    production even if the mapping omitted ``GOLIATH_ENV``.
    """
    if env is None:
        return None
    merged = dict(env)
    for var in _PRODUCTION_POLICY_VARS:
        if var not in merged and var in os.environ:
            merged[var] = os.environ[var]
    return merged


_is_production_env = is_production_env


class KeyProvider(ABC):
    """Abstract platform/KeyProvider interface backed by wrap/unwrap/rotate/destroy."""

    provider_kind: str

    @abstractmethod
    def active_kek_version(self) -> str: ...

    @abstractmethod
    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult: ...

    @abstractmethod
    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes: ...

    @abstractmethod
    def rotate_kek(self) -> str: ...

    @abstractmethod
    def destroy_key(self, data_key_id: str) -> None: ...

    def rewrap_key(self, wrapped_key_b64: str, *, kek_version: str, data_key_id: Optional[str] = None,
                   aad: bytes = b"") -> WrappedKeyResult:
        """Re-wrap a data key under the active KEK version (after ``rotate_kek``).

        Providers that can re-wrap without exposing the data key (OpenBao Transit
        ``rewrap``) override this; the default unwraps and wraps in process.
        """
        plain = self.unwrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id, aad=aad)
        return self.wrap_key(plain, aad=aad)


class LocalKeyProvider(KeyProvider):
    """Filesystem-backed KEK provider for development and CI (refused in production)."""

    provider_kind = "local"

    def __init__(
        self,
        key_file_path: str | Path,
        *,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        if is_production_env(production_policy_env(env)):
            raise KeyProviderSecurityError(
                "LocalKeyProvider is prohibited in production environments; configure a production KeyProvider"
            )
        self.key_file_path = Path(key_file_path)
        self._destroyed_ids: set[str] = set()
        self._state = self._load_state()

    def _load_state(self) -> dict[str, Any]:
        if not self.key_file_path.is_file():
            raise KeyProviderSecurityError(f"Local KEK file not found: {self.key_file_path}")
        raw = json.loads(self.key_file_path.read_text(encoding="utf-8"))
        active = str(raw.get("active_version") or "").strip()
        keys = raw.get("keys")
        if not active or not isinstance(keys, dict) or active not in keys:
            raise KeyProviderSecurityError("Local KEK file must define active_version and keys mapping")
        destroyed = raw.get("destroyed_data_key_ids")
        if isinstance(destroyed, list):
            self._destroyed_ids.update(str(x) for x in destroyed)
        return raw

    def _save_state(self) -> None:
        self._state["destroyed_data_key_ids"] = sorted(self._destroyed_ids)
        self.key_file_path.write_text(json.dumps(self._state, indent=2), encoding="utf-8")

    def _kek_bytes(self, version: str) -> bytes:
        keys = self._state.get("keys", {})
        b64 = keys.get(version)
        if not isinstance(b64, str) or not b64:
            raise KeyProviderSecurityError(f"Unknown KEK version {version!r}")
        key = base64.b64decode(b64)
        if len(key) != 32:
            raise KeyProviderSecurityError(f"KEK {version!r} must decode to 32 bytes")
        return key

    def active_kek_version(self) -> str:
        return str(self._state["active_version"])

    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        version = self.active_kek_version()
        kek = self._kek_bytes(version)
        nonce = os.urandom(12)
        ct = AESGCM(kek).encrypt(nonce, data_key_bytes, aad)
        envelope = base64.b64encode(nonce + ct).decode("ascii")
        return WrappedKeyResult(wrapped_key_b64=envelope, kek_version=version)

    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes:
        from cryptography.hazmat.primitives.ciphers.aead import AESGCM

        if data_key_id and data_key_id in self._destroyed_ids:
            raise DestroyedKeyError(f"Data key {data_key_id!r} has been destroyed")
        if not wrapped_key_b64:
            raise DestroyedKeyError("Wrapped key material is empty or destroyed")
        kek = self._kek_bytes(kek_version)
        raw = base64.b64decode(wrapped_key_b64)
        if len(raw) < 28:
            raise KeyProviderSecurityError("Malformed wrapped key payload")
        nonce, ct = raw[:12], raw[12:]
        return AESGCM(kek).decrypt(nonce, ct, aad)

    def rotate_kek(self) -> str:
        new_version = f"v{len(self._state['keys']) + 1}"
        while new_version in self._state["keys"]:
            new_version = f"v{secrets.token_hex(4)}"
        self._state["keys"][new_version] = base64.b64encode(os.urandom(32)).decode("ascii")
        self._state["active_version"] = new_version
        self._save_state()
        return new_version

    def destroy_key(self, data_key_id: str) -> None:
        self._destroyed_ids.add(data_key_id)
        self._save_state()


class AzureKeyVaultKeyProvider(KeyProvider):
    """Azure Key Vault KEK adapter using Managed Identity / Entra token + REST wrap/unwrap."""

    provider_kind = "azure_key_vault"

    def __init__(
        self,
        *,
        vault_url: str,
        key_name: str,
        key_version: str,
        token_provider: Optional[Callable[[], str]] = None,
        http_post_json: Optional[Callable[[str, dict[str, Any], dict[str, str]], dict[str, Any]]] = None,
    ) -> None:
        clean_vault = vault_url.strip().rstrip("/")
        if not clean_vault.startswith("https://"):
            raise KeyProviderSecurityError("Azure Key Vault URL must use https://")
        self.vault_url = clean_vault
        self.key_name = key_name.strip()
        self._key_version = key_version.strip()
        self._token_provider = token_provider
        self._http_post_json = http_post_json
        self._destroyed_ids: set[str] = set()

    def _bearer_token(self) -> str:
        if self._token_provider is not None:
            return self._token_provider()
        from azure.identity import DefaultAzureCredential  # type: ignore[import-not-found]

        cred = DefaultAzureCredential()
        return cred.get_token("https://vault.azure.net/.default").token

    def _post_kv(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = f"{self.vault_url}/{path.lstrip('/')}?api-version=7.4"
        headers = {
            "Authorization": f"Bearer {self._bearer_token()}",
            "Content-Type": "application/json",
        }
        if self._http_post_json is not None:
            return self._http_post_json(url, payload, headers)
        req = urllib_request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib_request.urlopen(req, timeout=15.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def active_kek_version(self) -> str:
        return self._key_version

    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult:
        _ = aad
        val_b64 = base64.urlsafe_b64encode(data_key_bytes).decode("ascii").rstrip("=")
        res = self._post_kv(
            f"keys/{self.key_name}/{self._key_version}/wrapkey",
            {"alg": "RSA-OAEP-256", "value": val_b64},
        )
        wrapped = str(res["value"])
        return WrappedKeyResult(wrapped_key_b64=wrapped, kek_version=self._key_version)

    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes:
        _ = aad
        if data_key_id and data_key_id in self._destroyed_ids:
            raise DestroyedKeyError(f"Data key {data_key_id!r} has been destroyed")
        if not wrapped_key_b64:
            raise DestroyedKeyError("Wrapped key material is empty or destroyed")
        res = self._post_kv(
            f"keys/{self.key_name}/{kek_version}/unwrapkey",
            {"alg": "RSA-OAEP-256", "value": wrapped_key_b64},
        )
        raw_val = str(res["value"])
        padded = raw_val + "=" * (-len(raw_val) % 4)
        return base64.urlsafe_b64decode(padded)

    def rotate_kek(self) -> str:
        res = self._post_kv(f"keys/{self.key_name}/rotate", {})
        kid = str(res.get("key", {}).get("kid") or "")
        if "/" in kid:
            self._key_version = kid.rstrip("/").rsplit("/", 1)[-1]
        return self._key_version

    def destroy_key(self, data_key_id: str) -> None:
        self._destroyed_ids.add(data_key_id)


def local_wrap_key(provider: LocalKeyProvider, data_key_bytes: bytes) -> WrappedKeyResult:
    return provider.wrap_key(data_key_bytes)


def local_unwrap_key(
    provider: LocalKeyProvider, wrapped_key_b64: str, kek_version: str, data_key_id: str
) -> bytes:
    return provider.unwrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id)


def local_rotate_kek(provider: LocalKeyProvider) -> str:
    return provider.rotate_kek()


def local_destroy_key(provider: LocalKeyProvider, data_key_id: str) -> None:
    provider.destroy_key(data_key_id)


def akv_wrap_key(provider: AzureKeyVaultKeyProvider, data_key_bytes: bytes) -> WrappedKeyResult:
    return provider.wrap_key(data_key_bytes)


def akv_unwrap_key(
    provider: AzureKeyVaultKeyProvider, wrapped_key_b64: str, kek_version: str, data_key_id: str
) -> bytes:
    return provider.unwrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id)


def akv_rotate_kek(provider: AzureKeyVaultKeyProvider) -> str:
    return provider.rotate_kek()


def akv_destroy_key(provider: AzureKeyVaultKeyProvider, data_key_id: str) -> None:
    provider.destroy_key(data_key_id)
