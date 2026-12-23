"""OpenBao providers: Transit key wrapping, KV v2 secrets, and short-lived database logins.

Configuration (environment; secrets are read from files, never from variables):

``GOLIATH_OPENBAO_ADDR``             https://bao.example:8200 (https required)
``GOLIATH_OPENBAO_CACERT``           CA bundle that signed the OpenBao listener certificate
``GOLIATH_OPENBAO_CLIENT_CERT``      optional mTLS client certificate (must pair with CLIENT_KEY)
``GOLIATH_OPENBAO_CLIENT_KEY``       optional mTLS client private key (must pair with CLIENT_CERT)
``GOLIATH_OPENBAO_NAMESPACE``        optional namespace
``GOLIATH_OPENBAO_AUTH``             ``approle`` (default) or ``token``
``GOLIATH_OPENBAO_ROLE_ID``          AppRole role id (not secret on its own)
``GOLIATH_OPENBAO_ROLE_ID_FILE``     file holding the AppRole role id (e.g., Docker secret)
``GOLIATH_OPENBAO_SECRET_ID_FILE``   file holding the AppRole secret id (0600)
``GOLIATH_OPENBAO_APPROLE_MOUNT``    default ``approle``
``GOLIATH_OPENBAO_TOKEN_FILE``       file holding a scoped token (``token`` auth)
``GOLIATH_OPENBAO_TRANSIT_MOUNT``    default ``transit``
``GOLIATH_OPENBAO_TRANSIT_KEY``      default ``goliath-kek``
``GOLIATH_OPENBAO_KV_MOUNT``         default ``goliath-kv``
``GOLIATH_OPENBAO_DATABASE_MOUNT``   default ``database``

Plain http is accepted only for a loopback address with
``GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP=1`` outside production (CI containers).
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timezone
import ipaddress
import re
import json
from pathlib import Path
import ssl
import threading
import time
from typing import Any, Callable, Mapping, Optional
from urllib import error as urllib_error
from urllib import parse as urllib_parse
from urllib import request as urllib_request

from .key_providers import (
    DestroyedKeyError,
    KeyProvider,
    KeyProviderSecurityError,
    WrappedKeyResult,
    is_production_env,
)
from .providers import DatabaseCredential, IssuedSecret, SecretProvider, SecretProviderError

_TOKEN_REFRESH_MARGIN_SECONDS = 60
# Dynamic secrets engines a credential_ref may name: <mount>/creds/<role> or <mount>/sts/<role>.
_DYNAMIC_SECRET_REF = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}/(creds|sts)/[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")
_CIPHERTEXT_PREFIX = "vault:v"


def _read_secret_file(path: str, what: str) -> str:
    p = Path(path)
    if not p.is_file():
        raise SecretProviderError(f"{what} file not found")
    value = p.read_text(encoding="utf-8").strip()
    if not value:
        raise SecretProviderError(f"{what} file is empty")
    return value


def _is_loopback(host: str) -> bool:
    if host in ("localhost",):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


@dataclass(frozen=True)
class OpenBaoConfig:
    addr: str
    ca_cert: Optional[str] = None
    client_cert: Optional[str] = None
    client_key: Optional[str] = None
    namespace: Optional[str] = None
    auth_method: str = "approle"
    role_id: Optional[str] = None
    role_id_file: Optional[str] = None
    secret_id_file: Optional[str] = None
    approle_mount: str = "approle"
    token_file: Optional[str] = None
    transit_mount: str = "transit"
    transit_key: str = "goliath-kek"
    kv_mount: str = "goliath-kv"
    database_mount: str = "database"
    timeout_seconds: float = 10.0
    allow_insecure_http: bool = False

    def __post_init__(self) -> None:
        parsed = urllib_parse.urlparse(self.addr)
        if parsed.scheme == "https":
            pass
        elif parsed.scheme == "http" and self.allow_insecure_http:
            if is_production_env():
                raise KeyProviderSecurityError("OpenBao over plain http is refused in production")
            if not _is_loopback(parsed.hostname or ""):
                raise KeyProviderSecurityError("plain-http OpenBao is only allowed on a loopback address")
        else:
            raise KeyProviderSecurityError("GOLIATH_OPENBAO_ADDR must use https://")
        if self.auth_method not in ("approle", "token"):
            raise KeyProviderSecurityError("GOLIATH_OPENBAO_AUTH must be approle or token")
        if self.auth_method == "approle" and not ((self.role_id or self.role_id_file) and self.secret_id_file):
            raise KeyProviderSecurityError(
                "AppRole auth needs GOLIATH_OPENBAO_ROLE_ID (or GOLIATH_OPENBAO_ROLE_ID_FILE) and GOLIATH_OPENBAO_SECRET_ID_FILE"
            )
        if self.auth_method == "token" and not self.token_file:
            raise KeyProviderSecurityError("token auth needs GOLIATH_OPENBAO_TOKEN_FILE")
        if bool(self.client_cert) != bool(self.client_key):
            raise KeyProviderSecurityError(
                "mTLS requires both GOLIATH_OPENBAO_CLIENT_CERT and GOLIATH_OPENBAO_CLIENT_KEY"
            )

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "OpenBaoConfig":
        def get(name: str, default: str = "") -> str:
            return (env.get(name) or default).strip()

        addr = get("GOLIATH_OPENBAO_ADDR")
        if not addr:
            raise KeyProviderSecurityError("GOLIATH_OPENBAO_ADDR is required for the openbao provider")
        return cls(
            addr=addr.rstrip("/"),
            ca_cert=get("GOLIATH_OPENBAO_CACERT") or None,
            client_cert=get("GOLIATH_OPENBAO_CLIENT_CERT") or None,
            client_key=get("GOLIATH_OPENBAO_CLIENT_KEY") or None,
            namespace=get("GOLIATH_OPENBAO_NAMESPACE") or None,
            auth_method=get("GOLIATH_OPENBAO_AUTH", "approle").lower(),
            role_id=get("GOLIATH_OPENBAO_ROLE_ID") or None,
            role_id_file=get("GOLIATH_OPENBAO_ROLE_ID_FILE") or None,
            secret_id_file=get("GOLIATH_OPENBAO_SECRET_ID_FILE") or None,
            approle_mount=get("GOLIATH_OPENBAO_APPROLE_MOUNT", "approle"),
            token_file=get("GOLIATH_OPENBAO_TOKEN_FILE") or None,
            transit_mount=get("GOLIATH_OPENBAO_TRANSIT_MOUNT", "transit"),
            transit_key=get("GOLIATH_OPENBAO_TRANSIT_KEY", "goliath-kek"),
            kv_mount=get("GOLIATH_OPENBAO_KV_MOUNT", "goliath-kv"),
            database_mount=get("GOLIATH_OPENBAO_DATABASE_MOUNT", "database"),
            allow_insecure_http=get("GOLIATH_OPENBAO_ALLOW_INSECURE_HTTP").lower() in ("1", "true", "yes"),
        )


HttpTransport = Callable[[str, str, Optional[bytes], dict[str, str]], tuple[int, bytes]]


class OpenBaoClient:
    """Minimal OpenBao HTTP API client with AppRole login and token refresh."""

    def __init__(self, config: OpenBaoConfig, *, transport: Optional[HttpTransport] = None) -> None:
        self.config = config
        self._transport = transport or self._urllib_transport
        self._lock = threading.Lock()
        self._token: Optional[str] = None
        self._token_expires_at: float = 0.0
        self._ssl_context = ssl.create_default_context(cafile=config.ca_cert) if config.ca_cert else (
            ssl.create_default_context()
        )
        if config.client_cert and config.client_key:
            self._ssl_context.load_cert_chain(
                certfile=config.client_cert,
                keyfile=config.client_key,
            )

    def _urllib_transport(
        self, method: str, url: str, body: Optional[bytes], headers: dict[str, str]
    ) -> tuple[int, bytes]:
        req = urllib_request.Request(url, data=body, headers=headers, method=method)
        context = self._ssl_context if url.startswith("https://") else None
        try:
            with urllib_request.urlopen(req, timeout=self.config.timeout_seconds, context=context) as resp:
                return resp.status, resp.read()
        except urllib_error.HTTPError as exc:
            return exc.code, exc.read()
        except urllib_error.URLError as exc:
            raise SecretProviderError(f"OpenBao is unreachable: {exc.reason}") from exc

    def _raw(self, method: str, path: str, payload: Optional[Mapping[str, Any]], token: Optional[str]) -> tuple[int, dict[str, Any]]:
        headers = {"Content-Type": "application/json"}
        if token:
            headers["X-Vault-Token"] = token
        if self.config.namespace:
            headers["X-Vault-Namespace"] = self.config.namespace
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        status, raw = self._transport(method, f"{self.config.addr}/v1/{path.lstrip('/')}", body, headers)
        try:
            doc = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            doc = {}
        return status, doc

    def _login(self) -> None:
        if self.config.auth_method == "token":
            self._token = _read_secret_file(str(self.config.token_file), "OpenBao token")
            status, doc = self._raw("GET", "auth/token/lookup-self", None, self._token)
            if status != 200:
                raise SecretProviderError(f"OpenBao token was rejected (HTTP {status})")
            ttl = int((doc.get("data") or {}).get("ttl") or 0)
            self._token_expires_at = time.time() + ttl if ttl > 0 else float("inf")
            return
        role_id = self.config.role_id or _read_secret_file(str(self.config.role_id_file), "OpenBao AppRole role id")
        secret_id = _read_secret_file(str(self.config.secret_id_file), "OpenBao AppRole secret id")
        status, doc = self._raw(
            "POST",
            f"auth/{self.config.approle_mount}/login",
            {"role_id": role_id, "secret_id": secret_id},
            None,
        )
        auth = doc.get("auth") or {}
        if status != 200 or not auth.get("client_token"):
            raise SecretProviderError(f"OpenBao AppRole login failed (HTTP {status})")
        self._token = str(auth["client_token"])
        self._token_expires_at = time.time() + int(auth.get("lease_duration") or 0)

    def token(self) -> str:
        with self._lock:
            if self._token is None or time.time() > self._token_expires_at - _TOKEN_REFRESH_MARGIN_SECONDS:
                self._login()
            assert self._token is not None
            return self._token

    def renew_login(self) -> None:
        """Start a fresh AppRole login now (token auth keeps its scoped token).

        Leases issued with a token are its children: OpenBao revokes them when the token
        expires or is revoked. Issuing a database login right after a fresh login keeps
        the login from dying with an almost-expired token.
        """
        if self.config.auth_method != "approle":
            return
        with self._lock:
            self._login()

    def token_remaining_seconds(self) -> float:
        """Seconds until the current token expires (``inf`` for a non-expiring token)."""
        self.token()
        return self._token_expires_at - time.time()

    def request(self, method: str, path: str, payload: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
        status, doc = self._raw(method, path, payload, self.token())
        if status == 403 and self.config.auth_method == "approle":
            with self._lock:
                self._token = None
            status, doc = self._raw(method, path, payload, self.token())
        if status not in (200, 204):
            errors = "; ".join(str(e) for e in (doc.get("errors") or []))[:300]
            raise SecretProviderError(f"OpenBao {method} {path} failed (HTTP {status}){': ' + errors if errors else ''}")
        return doc


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def ciphertext_version(ciphertext: str) -> str:
    """``vault:v3:...`` -> ``v3``."""
    if not ciphertext.startswith(_CIPHERTEXT_PREFIX):
        raise KeyProviderSecurityError("not an OpenBao Transit ciphertext")
    return "v" + ciphertext[len(_CIPHERTEXT_PREFIX):].split(":", 1)[0]


class OpenBaoTransitKeyProvider(KeyProvider):
    """platform/OpenBaoKeyProvider: data keys wrapped by an OpenBao Transit key (G1).

    The KEK never leaves OpenBao. ``kek_version`` is the Transit key version
    (``v<n>``); rotation adds a version, ``rewrap_key`` moves a data key to the
    latest version without exposing it, and ``retire_versions_below`` raises
    ``min_decryption_version`` once every data key has been re-wrapped.
    """

    provider_kind = "openbao"

    def __init__(self, client: OpenBaoClient, *, mount: str = "transit", key_name: str = "goliath-kek") -> None:
        self.client = client
        self.mount = mount.strip("/")
        self.key_name = key_name
        self._destroyed_ids: set[str] = set()

    def _key_info(self) -> dict[str, Any]:
        return self.client.request("GET", f"{self.mount}/keys/{self.key_name}").get("data") or {}

    def active_kek_version(self) -> str:
        return f"v{int(self._key_info()['latest_version'])}"

    def min_decryption_version(self) -> str:
        return f"v{int(self._key_info()['min_decryption_version'])}"

    def wrap_key(self, data_key_bytes: bytes, *, aad: bytes = b"") -> WrappedKeyResult:
        payload: dict[str, Any] = {"plaintext": _b64(data_key_bytes)}
        if aad:
            payload["associated_data"] = _b64(aad)
        data = self.client.request("POST", f"{self.mount}/encrypt/{self.key_name}", payload).get("data") or {}
        ciphertext = str(data["ciphertext"])
        return WrappedKeyResult(wrapped_key_b64=ciphertext, kek_version=ciphertext_version(ciphertext))

    def unwrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> bytes:
        if data_key_id and data_key_id in self._destroyed_ids:
            raise DestroyedKeyError(f"Data key {data_key_id!r} has been destroyed")
        if not wrapped_key_b64:
            raise DestroyedKeyError("Wrapped key material is empty or destroyed")
        if ciphertext_version(wrapped_key_b64) != kek_version:
            raise KeyProviderSecurityError("kek_version does not match the wrapped key")
        payload: dict[str, Any] = {"ciphertext": wrapped_key_b64}
        if aad:
            payload["associated_data"] = _b64(aad)
        data = self.client.request("POST", f"{self.mount}/decrypt/{self.key_name}", payload).get("data") or {}
        return base64.b64decode(str(data["plaintext"]))

    def rewrap_key(
        self,
        wrapped_key_b64: str,
        *,
        kek_version: str,
        data_key_id: Optional[str] = None,
        aad: bytes = b"",
    ) -> WrappedKeyResult:
        if aad:
            # Transit rewrap does not take associated data; re-wrap in process.
            return super().rewrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id, aad=aad)
        if data_key_id and data_key_id in self._destroyed_ids:
            raise DestroyedKeyError(f"Data key {data_key_id!r} has been destroyed")
        if ciphertext_version(wrapped_key_b64) != kek_version:
            raise KeyProviderSecurityError("kek_version does not match the wrapped key")
        data = self.client.request(
            "POST", f"{self.mount}/rewrap/{self.key_name}", {"ciphertext": wrapped_key_b64}
        ).get("data") or {}
        ciphertext = str(data["ciphertext"])
        return WrappedKeyResult(wrapped_key_b64=ciphertext, kek_version=ciphertext_version(ciphertext))

    def rotate_kek(self) -> str:
        self.client.request("POST", f"{self.mount}/keys/{self.key_name}/rotate", {})
        return self.active_kek_version()

    def retire_versions_below(self, version: str) -> None:
        """Refuse to decrypt with KEK versions older than ``version`` (after re-wrapping)."""
        number = int(version.lstrip("v"))
        latest = int(self._key_info()["latest_version"])
        if number < 1 or number > latest:
            raise KeyProviderSecurityError(f"cannot retire below {version}: latest is v{latest}")
        self.client.request(
            "POST", f"{self.mount}/keys/{self.key_name}/config", {"min_decryption_version": number}
        )

    def destroy_key(self, data_key_id: str) -> None:
        # The wrapped key is erased in portal.data_key by sp_session_data_key_destroy;
        # this only blocks further unwraps in this process.
        self._destroyed_ids.add(data_key_id)


class OpenBaoSecretProvider(SecretProvider):
    """platform/OpenBaoSecretProvider: KV v2 secrets and database secrets engine logins (G2)."""

    provider_kind = "openbao"

    def __init__(self, client: OpenBaoClient, *, kv_mount: str = "goliath-kv", database_mount: str = "database") -> None:
        self.client = client
        self.kv_mount = kv_mount.strip("/")
        self.database_mount = database_mount.strip("/")

    @staticmethod
    def _clean_path(path: str) -> str:
        clean = path.strip().strip("/")
        if not clean or ".." in clean.split("/"):
            raise SecretProviderError("invalid secret path")
        return urllib_parse.quote(clean, safe="/-_.")

    def read_secret(self, path: str, *, version: Optional[int] = None) -> dict[str, Any]:
        suffix = f"?version={version}" if version is not None else ""
        doc = self.client.request("GET", f"{self.kv_mount}/data/{self._clean_path(path)}{suffix}")
        data = (doc.get("data") or {}).get("data")
        if not isinstance(data, dict):
            raise SecretProviderError(f"secret {path!r} has no data")
        return data

    def read_secret_metadata(self, path: str) -> dict[str, Any]:
        return self.client.request("GET", f"{self.kv_mount}/metadata/{self._clean_path(path)}").get("data") or {}

    def list_secrets(self, prefix: str) -> list[str]:
        try:
            doc = self.client.request("GET", f"{self.kv_mount}/metadata/{self._clean_path(prefix)}?list=true")
        except SecretProviderError as exc:
            if "HTTP 404" in str(exc):
                return []
            raise
        return sorted(str(k) for k in ((doc.get("data") or {}).get("keys") or []))

    def issue_secret(self, secret_ref: str) -> IssuedSecret:
        if secret_ref.startswith("kv:"):
            return IssuedSecret(data=self.read_secret(secret_ref[3:]))
        if not _DYNAMIC_SECRET_REF.match(secret_ref):
            raise SecretProviderError("secretRef must be kv:<path> or <mount>/creds/<role>")
        doc = self.client.request("GET", secret_ref)
        data = doc.get("data")
        if not isinstance(data, dict) or not data:
            raise SecretProviderError("OpenBao returned no secret data")
        return IssuedSecret(
            data=data,
            lease_id=str(doc.get("lease_id") or "") or None,
            lease_duration_seconds=int(doc.get("lease_duration") or 0) or None,
            renewable=bool(doc.get("renewable")),
        )

    def write_secret(self, path: str, data: Mapping[str, Any], *, cas: Optional[int] = None) -> int:
        payload: dict[str, Any] = {"data": dict(data)}
        if cas is not None:
            payload["options"] = {"cas": cas}
        doc = self.client.request("POST", f"{self.kv_mount}/data/{self._clean_path(path)}", payload)
        return int((doc.get("data") or {}).get("version") or 0)

    def issue_database_credential(self, role: str) -> DatabaseCredential:
        # The issued login is a child lease of the client token: OpenBao drops the role when
        # that token expires or is revoked, whatever the lease says. Log in afresh first and
        # never report more lifetime than the token has left.
        self.client.renew_login()
        doc = self.client.request("GET", f"{self.database_mount}/creds/{self._clean_path(role)}")
        data = doc.get("data") or {}
        if not data.get("username") or not data.get("password") or not doc.get("lease_id"):
            raise SecretProviderError(f"OpenBao returned no database credential for role {role!r}")
        lease_seconds = int(doc.get("lease_duration") or 0)
        token_left = self.client.token_remaining_seconds()
        if token_left != float("inf"):
            lease_seconds = max(0, min(lease_seconds, int(token_left)))
        return DatabaseCredential(
            username=str(data["username"]),
            password=str(data["password"]),
            lease_id=str(doc["lease_id"]),
            lease_duration_seconds=lease_seconds,
            renewable=bool(doc.get("renewable")),
            issued_at_utc=datetime.now(timezone.utc),
        )

    def renew_lease(self, lease_id: str, *, increment_seconds: Optional[int] = None) -> int:
        payload: dict[str, Any] = {"lease_id": lease_id}
        if increment_seconds is not None:
            payload["increment"] = increment_seconds
        doc = self.client.request("PUT", "sys/leases/renew", payload)
        return int(doc.get("lease_duration") or 0)

    def revoke_lease(self, lease_id: str) -> None:
        self.client.request("PUT", "sys/leases/revoke", {"lease_id": lease_id})


# Meta method implementations (platform/OpenBaoKeyProvider, platform/OpenBaoSecretProvider).
def openbao_wrap_key(provider: OpenBaoTransitKeyProvider, data_key_bytes: bytes) -> WrappedKeyResult:
    return provider.wrap_key(data_key_bytes)


def openbao_unwrap_key(
    provider: OpenBaoTransitKeyProvider, wrapped_key_b64: str, kek_version: str, data_key_id: str
) -> bytes:
    return provider.unwrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id)


def openbao_rewrap_key(
    provider: OpenBaoTransitKeyProvider, wrapped_key_b64: str, kek_version: str, data_key_id: str
) -> WrappedKeyResult:
    return provider.rewrap_key(wrapped_key_b64, kek_version=kek_version, data_key_id=data_key_id)


def openbao_rotate_kek(provider: OpenBaoTransitKeyProvider) -> str:
    return provider.rotate_kek()


def openbao_retire_kek_versions_below(provider: OpenBaoTransitKeyProvider, version: str) -> None:
    provider.retire_versions_below(version)


def openbao_destroy_key(provider: OpenBaoTransitKeyProvider, data_key_id: str) -> None:
    provider.destroy_key(data_key_id)


def openbao_read_secret(provider: OpenBaoSecretProvider, path: str) -> dict[str, Any]:
    return provider.read_secret(path)


def openbao_write_secret(provider: OpenBaoSecretProvider, path: str, data: Mapping[str, Any]) -> int:
    return provider.write_secret(path, data)


def openbao_issue_database_credential(provider: OpenBaoSecretProvider, role: str) -> DatabaseCredential:
    return provider.issue_database_credential(role)


def openbao_revoke_lease(provider: OpenBaoSecretProvider, lease_id: str) -> None:
    provider.revoke_lease(lease_id)
