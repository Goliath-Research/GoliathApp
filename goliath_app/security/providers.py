"""Pluggable key and secret providers (platform/KeyProvider, platform/SecretProvider).

The platform ships three kinds:

* ``openbao``: the default, OpenBao Transit (keys), KV v2 (secrets) and the
  database secrets engine (short-lived database logins).
* ``local``: development and CI only. It is refused whenever the environment is
  production (``GOLIATH_ENV``/``NODE_ENV``/``APP_ENV`` = ``production``).
* ``azure_key_vault``: an optional plugin (``pip install goliath-gateway[azure]``).

A deployment can add or override a kind without changing the platform: register
a builder with :func:`register_key_provider` / :func:`register_secret_provider`,
or publish it under the ``goliath.key_providers`` / ``goliath.secret_providers``
entry-point groups. Every kind declares whether production may use it, and that
policy is enforced here, so a plugin cannot quietly re-enable a dev provider.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from importlib.metadata import entry_points
import json
import os
from pathlib import Path
from typing import Any, Callable, Mapping, Optional

from .key_providers import KeyProvider, KeyProviderSecurityError, is_production_env, production_policy_env

KEY_PROVIDER_ENTRY_POINT = "goliath.key_providers"
SECRET_PROVIDER_ENTRY_POINT = "goliath.secret_providers"
DEFAULT_PROVIDER_KIND = "openbao"


class SecretProviderError(KeyProviderSecurityError):
    """A secret provider is misconfigured, unreachable, or refused the request."""


@dataclass(frozen=True)
class DatabaseCredential:
    """A short-lived database login issued by a secret provider (never logged)."""

    username: str
    password: str = field(repr=False)
    lease_id: str
    lease_duration_seconds: int
    renewable: bool
    issued_at_utc: datetime

    @property
    def expires_at_utc(self) -> datetime:
        return self.issued_at_utc + timedelta(seconds=self.lease_duration_seconds)

    def remaining_seconds(self, now: Optional[datetime] = None) -> float:
        now = now or datetime.now(timezone.utc)
        return (self.expires_at_utc - now).total_seconds()


@dataclass(frozen=True)
class IssuedSecret:
    """A secret handed to a caller, with its lease when the provider issued it dynamically."""

    data: dict[str, Any] = field(repr=False)
    lease_id: Optional[str] = None
    lease_duration_seconds: Optional[int] = None
    renewable: bool = False


class SecretProvider(ABC):
    """Abstract platform/SecretProvider: versioned secrets plus short-lived credentials."""

    provider_kind: str

    @abstractmethod
    def read_secret(self, path: str, *, version: Optional[int] = None) -> dict[str, Any]: ...

    @abstractmethod
    def write_secret(self, path: str, data: Mapping[str, Any], *, cas: Optional[int] = None) -> int:
        """Store a new version; return its version number."""

    @abstractmethod
    def issue_database_credential(self, role: str) -> DatabaseCredential: ...

    @abstractmethod
    def renew_lease(self, lease_id: str, *, increment_seconds: Optional[int] = None) -> int:
        """Renew a lease; return the new lease duration in seconds."""

    @abstractmethod
    def revoke_lease(self, lease_id: str) -> None: ...

    def list_secrets(self, prefix: str) -> list[str]:
        """Names directly under ``prefix`` (keys ending in ``/`` are folders)."""
        raise SecretProviderError(f"{self.provider_kind} cannot list secrets")

    def issue_secret(self, secret_ref: str) -> IssuedSecret:
        """Resolve a ``credential_ref`` secret reference (``kv:<path>`` reads a versioned secret)."""
        if secret_ref.startswith("kv:"):
            return IssuedSecret(data=self.read_secret(secret_ref[3:]))
        raise SecretProviderError(f"{self.provider_kind} cannot issue {secret_ref!r}")


class LocalSecretProvider(SecretProvider):
    """JSON-file secret store for development and CI (refused in production).

    It cannot issue short-lived database logins; callers fall back to the static
    development login, which is itself refused in production.
    """

    provider_kind = "local"

    def __init__(
        self,
        store_path: str | Path,
        *,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        if is_production_env(production_policy_env(env)):
            raise SecretProviderError(
                "LocalSecretProvider is prohibited in production environments; configure OpenBao"
            )
        self.store_path = Path(store_path)

    def _load(self) -> dict[str, Any]:
        if not self.store_path.is_file():
            return {}
        return json.loads(self.store_path.read_text(encoding="utf-8"))

    def read_secret(self, path: str, *, version: Optional[int] = None) -> dict[str, Any]:
        versions = self._load().get(path)
        if not versions:
            raise SecretProviderError(f"secret {path!r} not found")
        idx = (version or len(versions)) - 1
        if idx < 0 or idx >= len(versions):
            raise SecretProviderError(f"secret {path!r} has no version {version}")
        return dict(versions[idx])

    def write_secret(self, path: str, data: Mapping[str, Any], *, cas: Optional[int] = None) -> int:
        state = self._load()
        versions = state.setdefault(path, [])
        if cas is not None and cas != len(versions):
            raise SecretProviderError(f"check-and-set failed for {path!r}")
        versions.append(dict(data))
        self.store_path.parent.mkdir(parents=True, exist_ok=True)
        self.store_path.write_text(json.dumps(state, indent=2), encoding="utf-8")
        os.chmod(self.store_path, 0o600)
        return len(versions)

    def list_secrets(self, prefix: str) -> list[str]:
        clean = prefix.strip("/") + "/"
        names = {k[len(clean):].split("/", 1)[0] + ("/" if "/" in k[len(clean):] else "")
                 for k in self._load() if k.startswith(clean)}
        return sorted(names)

    def issue_database_credential(self, role: str) -> DatabaseCredential:
        raise SecretProviderError("the local secret provider cannot issue database credentials")

    def renew_lease(self, lease_id: str, *, increment_seconds: Optional[int] = None) -> int:
        raise SecretProviderError("the local secret provider has no leases")

    def revoke_lease(self, lease_id: str) -> None:
        raise SecretProviderError("the local secret provider has no leases")


KeyProviderFactory = Callable[[Mapping[str, str]], KeyProvider]
SecretProviderFactory = Callable[[Mapping[str, str]], SecretProvider]


@dataclass(frozen=True)
class ProviderRegistration:
    kind: str
    builder: Callable[[Mapping[str, str]], Any]
    production_allowed: bool
    description: str


_KEY_PROVIDERS: dict[str, ProviderRegistration] = {}
_SECRET_PROVIDERS: dict[str, ProviderRegistration] = {}
_ENTRY_POINTS_LOADED = False


def _register(
    table: dict[str, ProviderRegistration],
    kind: str,
    builder: Callable[[Mapping[str, str]], Any],
    *,
    production_allowed: bool,
    description: str,
    replace: bool,
) -> None:
    key = kind.strip().lower()
    if not key:
        raise ValueError("provider kind is required")
    if key in table and not replace:
        raise ValueError(f"provider kind {key!r} is already registered (pass replace=True to override)")
    if key == "local" and production_allowed:
        raise ValueError("the local provider can never be allowed in production")
    table[key] = ProviderRegistration(key, builder, production_allowed, description)


def register_key_provider(
    kind: str,
    builder: KeyProviderFactory,
    *,
    production_allowed: bool,
    description: str = "",
    replace: bool = False,
) -> None:
    _register(
        _KEY_PROVIDERS, kind, builder,
        production_allowed=production_allowed, description=description, replace=replace,
    )


def register_secret_provider(
    kind: str,
    builder: SecretProviderFactory,
    *,
    production_allowed: bool,
    description: str = "",
    replace: bool = False,
) -> None:
    _register(
        _SECRET_PROVIDERS, kind, builder,
        production_allowed=production_allowed, description=description, replace=replace,
    )


def _load_entry_points() -> None:
    """Plugins call register_* from their entry-point target (a module or a callable)."""
    global _ENTRY_POINTS_LOADED
    if _ENTRY_POINTS_LOADED:
        return
    _ENTRY_POINTS_LOADED = True
    for group in (KEY_PROVIDER_ENTRY_POINT, SECRET_PROVIDER_ENTRY_POINT):
        for ep in entry_points(group=group):
            target = ep.load()
            if callable(target):
                target()


def key_provider_kinds() -> dict[str, ProviderRegistration]:
    _load_entry_points()
    return dict(_KEY_PROVIDERS)


def secret_provider_kinds() -> dict[str, ProviderRegistration]:
    _load_entry_points()
    return dict(_SECRET_PROVIDERS)


def enforce_provider_policy(
    registration: ProviderRegistration,
    *,
    env: Optional[Mapping[str, str]] = None,
) -> None:
    """G8: production refuses providers that are not production-approved (always ``local``)."""
    policy_env = production_policy_env(env) if env is not None else env
    if is_production_env(policy_env) and not registration.production_allowed:
        raise KeyProviderSecurityError(
            f"provider {registration.kind!r} is not allowed in production; configure OpenBao "
            "(GOLIATH_KEY_PROVIDER=openbao) or another production-approved provider"
        )


def _resolve(table: dict[str, ProviderRegistration], env_name: str, env: Mapping[str, str], kind: Optional[str]):
    _load_entry_points()
    chosen = (kind or env.get(env_name) or DEFAULT_PROVIDER_KIND).strip().lower()
    reg = table.get(chosen)
    if reg is None:
        raise KeyProviderSecurityError(
            f"unknown provider kind {chosen!r} in {env_name}; registered: {', '.join(sorted(table))}"
        )
    enforce_provider_policy(reg, env=env)
    return reg.builder(env)


def key_provider_from_env(env: Optional[Mapping[str, str]] = None, *, kind: Optional[str] = None) -> KeyProvider:
    """Build the configured KeyProvider (``GOLIATH_KEY_PROVIDER``, default ``openbao``)."""
    return _resolve(_KEY_PROVIDERS, "GOLIATH_KEY_PROVIDER", env if env is not None else os.environ, kind)


def secret_provider_from_env(
    env: Optional[Mapping[str, str]] = None, *, kind: Optional[str] = None
) -> SecretProvider:
    """Build the configured SecretProvider (``GOLIATH_SECRET_PROVIDER``, default ``openbao``)."""
    return _resolve(_SECRET_PROVIDERS, "GOLIATH_SECRET_PROVIDER", env if env is not None else os.environ, kind)


def _required(env: Mapping[str, str], name: str) -> str:
    value = (env.get(name) or "").strip()
    if not value:
        raise KeyProviderSecurityError(f"{name} is required for this provider")
    return value


def _local_key_factory(env: Mapping[str, str]) -> KeyProvider:
    from .key_providers import LocalKeyProvider

    return LocalKeyProvider(_required(env, "GOLIATH_LOCAL_KEK_FILE"), env=production_policy_env(env))


def _local_secret_factory(env: Mapping[str, str]) -> SecretProvider:
    return LocalSecretProvider(_required(env, "GOLIATH_LOCAL_SECRET_FILE"), env=production_policy_env(env))


def _openbao_key_factory(env: Mapping[str, str]) -> KeyProvider:
    from .openbao import OpenBaoClient, OpenBaoConfig, OpenBaoTransitKeyProvider

    config = OpenBaoConfig.from_env(env)
    return OpenBaoTransitKeyProvider(OpenBaoClient(config), mount=config.transit_mount, key_name=config.transit_key)


def _openbao_secret_factory(env: Mapping[str, str]) -> SecretProvider:
    from .openbao import OpenBaoClient, OpenBaoConfig, OpenBaoSecretProvider

    config = OpenBaoConfig.from_env(env)
    return OpenBaoSecretProvider(OpenBaoClient(config), kv_mount=config.kv_mount, database_mount=config.database_mount)


def _azure_key_factory(env: Mapping[str, str]) -> KeyProvider:
    try:
        import azure.identity  # type: ignore[import-not-found]  # noqa: F401
    except ImportError as exc:
        raise KeyProviderSecurityError(
            "the azure_key_vault provider is an optional plugin: pip install 'goliath-gateway[azure]'"
        ) from exc
    from .key_providers import AzureKeyVaultKeyProvider

    return AzureKeyVaultKeyProvider(
        vault_url=_required(env, "GOLIATH_AZURE_KEY_VAULT_URL"),
        key_name=_required(env, "GOLIATH_AZURE_KEY_NAME"),
        key_version=_required(env, "GOLIATH_AZURE_KEY_VERSION"),
    )


def _register_builtins() -> None:
    register_key_provider(
        "local", _local_key_factory, production_allowed=False,
        description="Filesystem KEK bundle (development and CI only)",
    )
    register_key_provider(
        "openbao", _openbao_key_factory, production_allowed=True,
        description="OpenBao Transit (default)",
    )
    register_key_provider(
        "azure_key_vault", _azure_key_factory, production_allowed=True,
        description="Azure Key Vault (optional plugin)",
    )
    register_secret_provider(
        "local", _local_secret_factory, production_allowed=False,
        description="JSON file (development and CI only)",
    )
    register_secret_provider(
        "openbao", _openbao_secret_factory, production_allowed=True,
        description="OpenBao KV v2 and database secrets engine (default)",
    )


_register_builtins()
