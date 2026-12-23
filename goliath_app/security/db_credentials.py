"""Short-lived database logins for the gateway and workers (G2).

With ``GOLIATH_DB_CREDENTIAL_ROLE`` set, every new database connection uses a
login issued by the configured SecretProvider (OpenBao's database secrets
engine by default) instead of a long-lived password. Logins are reissued
before they expire, and connections never outlive the login they were opened
with.

``enforce_non_owner_login`` refuses a connection whose login is a superuser or
owns the platform schemas, so a gateway or worker can never run with owner
rights in production (opt out only with ``GOLIATH_ALLOW_OWNER_DB_LOGIN=1``, for
schema maintenance tools).
"""

from __future__ import annotations

from dataclasses import dataclass
import logging
import os
import threading
from typing import Any, Mapping, Optional

from .key_providers import KeyProviderSecurityError, is_production_env
from .providers import DatabaseCredential, SecretProvider, secret_provider_from_env

_LOG = logging.getLogger(__name__)
PLATFORM_SCHEMAS = ("wf", "cfg", "portal", "RBAC", "Meta")


class DatabaseLoginPolicyError(KeyProviderSecurityError):
    """The database login violates the platform policy (owner or superuser login)."""


@dataclass(frozen=True)
class DatabaseLogin:
    user: str
    password: str
    expires_at_epoch: float


class IssuedDatabaseLogins:
    """Caches one issued login and reissues it when less than ``refresh_fraction`` of its TTL is left."""

    def __init__(self, provider: SecretProvider, role: str, *, refresh_fraction: float = 0.33,
                 min_margin_seconds: float = 30.0) -> None:
        if not role.strip():
            raise ValueError("database credential role is required")
        self.provider = provider
        self.role = role.strip()
        self.refresh_fraction = refresh_fraction
        self.min_margin_seconds = min_margin_seconds
        self._lock = threading.Lock()
        self._current: Optional[DatabaseCredential] = None

    def _needs_refresh(self, cred: DatabaseCredential) -> bool:
        margin = max(self.min_margin_seconds, cred.lease_duration_seconds * self.refresh_fraction)
        return cred.remaining_seconds() <= margin

    def current(self) -> DatabaseCredential:
        with self._lock:
            if self._current is None or self._needs_refresh(self._current):
                self._current = self.provider.issue_database_credential(self.role)
                _LOG.info(
                    "issued database login for role %s (lease ttl %ss)",
                    self.role, self._current.lease_duration_seconds,
                )
            return self._current

    def login(self) -> DatabaseLogin:
        cred = self.current()
        # Close pooled connections a little before the login itself expires.
        margin = max(self.min_margin_seconds, cred.lease_duration_seconds * self.refresh_fraction)
        return DatabaseLogin(cred.username, cred.password, cred.expires_at_utc.timestamp() - margin)

    def revoke_current(self) -> None:
        with self._lock:
            if self._current is not None:
                self.provider.revoke_lease(self._current.lease_id)
                self._current = None


def database_logins_from_env(env: Optional[Mapping[str, str]] = None) -> Optional[IssuedDatabaseLogins]:
    """``GOLIATH_DB_CREDENTIAL_ROLE`` -> issued logins, else ``None`` (static development login)."""
    env = env if env is not None else os.environ
    role = (env.get("GOLIATH_DB_CREDENTIAL_ROLE") or "").strip()
    if not role:
        if is_production_env(env) and (env.get("GOLIATH_REQUIRE_ISSUED_DB_LOGIN") or "").strip() in ("1", "true"):
            raise DatabaseLoginPolicyError(
                "GOLIATH_REQUIRE_ISSUED_DB_LOGIN is set but GOLIATH_DB_CREDENTIAL_ROLE is not"
            )
        return None
    return IssuedDatabaseLogins(secret_provider_from_env(env), role)


_OWNER_SQL = """
SELECT r.rolsuper
    OR EXISTS (
        SELECT 1 FROM pg_namespace n
        WHERE n.nspname = ANY(%s) AND pg_has_role(current_user, n.nspowner, 'USAGE')
    ) AS is_owner
FROM pg_roles r
WHERE r.rolname = current_user
"""


def enforce_non_owner_login(conn: Any, env: Optional[Mapping[str, str]] = None) -> None:
    """Refuse superuser or schema-owner logins in production (G2)."""
    env = env if env is not None else os.environ
    if not is_production_env(env):
        return
    if (env.get("GOLIATH_ALLOW_OWNER_DB_LOGIN") or "").strip() in ("1", "true"):
        _LOG.warning("GOLIATH_ALLOW_OWNER_DB_LOGIN is set: owner database logins are allowed")
        return
    with conn.cursor() as cur:
        cur.execute(_OWNER_SQL, (list(PLATFORM_SCHEMAS),))
        row = cur.fetchone()
    is_owner = bool(row["is_owner"] if isinstance(row, Mapping) else row[0]) if row else True
    if is_owner:
        conn.close()
        raise DatabaseLoginPolicyError(
            "refusing a superuser or schema-owner database login in production; use the "
            "goliath_gateway/goliath_portal roles (issued by OpenBao: GOLIATH_DB_CREDENTIAL_ROLE)"
        )
