"""Neutral platform environment variables with opt-in legacy aliases.

The platform reads only ``GOLIATH_*`` names. A child application that still
deploys an older environment can opt in to aliases without the platform naming
that application:

``GOLIATH_LEGACY_ENV_PREFIXES``
    Comma-separated prefixes (for example ``ACME``). ``GOLIATH_WORK_ROOT`` then
    also accepts ``ACME_WORK_ROOT``; legacy file names derive from the lowercase
    prefix (``/etc/acme/arc.env``, ``site/acme_site.json``,
    ``default_acme_site.json``).
``GOLIATH_LEGACY_ENV_ALIASES``
    Explicit ``PREFERRED=LEGACY`` pairs separated by ``,`` or ``;`` for names that
    do not follow the prefix rule.

Every legacy hit logs a deprecation warning naming the preferred variable.
"""

from __future__ import annotations

import logging
import os
import warnings
from pathlib import Path

logger = logging.getLogger(__name__)

_WARNED: set[str] = set()

_PLATFORM_PREFIX = "GOLIATH_"


def _warn_legacy(preferred: str) -> None:
    if preferred in _WARNED:
        return
    _WARNED.add(preferred)
    warnings.warn(
        "A deprecated platform environment variable is set; "
        f"prefer {preferred} (legacy alias opted in by the deployment)",
        DeprecationWarning,
        stacklevel=3,
    )
    logger.info("Using deprecated env alias; prefer %s", preferred)


def legacy_env_prefixes() -> tuple[str, ...]:
    """Deployment-declared legacy prefixes (uppercase, no trailing underscore)."""
    raw = os.environ.get("GOLIATH_LEGACY_ENV_PREFIXES", "")
    out: list[str] = []
    for part in raw.split(","):
        name = part.strip().rstrip("_").upper()
        if name and name.replace("_", "").isalnum() and name not in out:
            out.append(name)
    return tuple(out)


def _explicit_aliases() -> dict[str, list[str]]:
    raw = os.environ.get("GOLIATH_LEGACY_ENV_ALIASES", "")
    aliases: dict[str, list[str]] = {}
    for part in raw.replace(";", ",").split(","):
        if "=" not in part:
            continue
        preferred, legacy = (x.strip() for x in part.split("=", 1))
        if preferred and legacy:
            aliases.setdefault(preferred, []).append(legacy)
    return aliases


def legacy_env_names(preferred: str) -> tuple[str, ...]:
    """Legacy names accepted for ``preferred`` under the deployment's opt-in."""
    names: list[str] = list(_explicit_aliases().get(preferred, []))
    if preferred.startswith(_PLATFORM_PREFIX):
        suffix = preferred[len(_PLATFORM_PREFIX) :]
        names.extend(f"{prefix}_{suffix}" for prefix in legacy_env_prefixes())
    return tuple(dict.fromkeys(n for n in names if n != preferred))


def env_first(*preferred_names: str, default: str | None = None) -> str | None:
    """Return the first set value among ``preferred_names`` and their opted-in aliases."""
    for preferred in preferred_names:
        val = os.environ.get(preferred, "").strip()
        if val:
            return val
        for legacy in legacy_env_names(preferred):
            legacy_val = os.environ.get(legacy, "").strip()
            if legacy_val:
                _warn_legacy(preferred)
                return legacy_val
    return default


def resolve_work_root() -> Path:
    raw = env_first(
        "GOLIATH_WORK_ROOT",
        default=os.environ.get("WORK_ROOT", "").strip() or "/work",
    )
    return Path(str(raw))


def resolve_cfg_store_dir(work_root: Path | None = None) -> Path | None:
    explicit = env_first("GOLIATH_CFG_STORE")
    if explicit:
        return Path(explicit)
    root = work_root or resolve_work_root()
    candidate = root / "goliath" / "cfg-store"
    return candidate if candidate.is_dir() else None


def site_manifest_candidates(work_root: Path) -> tuple[Path, ...]:
    """Existing site files, preferred first (legacy names only when opted in)."""
    return (work_root / "site" / "site.json",) + tuple(
        work_root / "site" / f"{prefix.lower()}_site.json" for prefix in legacy_env_prefixes()
    )


def resolve_site_manifest(work_root: Path | None = None) -> Path:
    """Path to an existing site manifest, or the neutral default write target.

    ``GOLIATH_SITE_CONFIG`` names an explicit manifest path.
    """
    explicit = env_first("GOLIATH_SITE_CONFIG")
    if explicit:
        return Path(explicit)
    root = work_root or resolve_work_root()
    for path in site_manifest_candidates(root):
        if path.is_file():
            return path
    return root / "site" / "site.json"


def resolve_database_url_override() -> str | None:
    """Full PostgreSQL URL override (libpq-style env still applies when unset)."""
    return env_first("GOLIATH_DATABASE_URL", "WF_DATABASE_URL")


class InsecureGatewayUrlError(ValueError):
    """Gateway API URL must use https:// unless loopback debugging is explicitly allowed."""


def validate_api_base_url(
    raw_url: str,
    *,
    allow_insecure_loopback: bool | None = None,
) -> str:
    """Validate that a worker gateway URL uses HTTPS (or explicitly opted-in loopback HTTP)."""
    import ipaddress
    from urllib.parse import urlparse

    url = raw_url.strip().rstrip("/")
    parsed = urlparse(url)
    scheme = (parsed.scheme or "").lower()
    if scheme == "https":
        if not parsed.netloc:
            raise ValueError(f"Gateway API URL must include a host: {raw_url!r}")
        return url
    if scheme != "http":
        raise InsecureGatewayUrlError(
            f"Unsupported gateway API scheme {scheme!r} in {raw_url!r}; expected 'https'"
        )
    host = (parsed.hostname or "").strip().lower()
    is_loopback = host == "localhost"
    if not is_loopback and host:
        try:
            is_loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            is_loopback = False
    if allow_insecure_loopback is None:
        allow_insecure_loopback = (
            os.environ.get("GOLIATH_ALLOW_INSECURE_LOOPBACK_API", "").strip().lower()
            in ("1", "true", "yes")
        )
    if is_loopback and allow_insecure_loopback:
        return url
    raise InsecureGatewayUrlError(
        f"Refusing unencrypted gateway API URL {raw_url!r}; use https:// "
        "(or set GOLIATH_ALLOW_INSECURE_LOOPBACK_API=1 for localhost/loopback dev only)"
    )


def resolve_api_base(default: str = "https://localhost:8080/v1") -> str:
    raw = env_first("GOLIATH_API_BASE", default=default) or default
    return validate_api_base_url(raw)


def resolve_arc_env_path(default: str = "/etc/goliath/arc.env") -> Path:
    raw = env_first("GOLIATH_ARC_ENV")
    if raw:
        return Path(raw)
    for prefix in legacy_env_prefixes():
        legacy_default = Path("/etc") / prefix.lower() / "arc.env"
        if legacy_default.is_file():
            _warn_legacy("GOLIATH_ARC_ENV")
            return legacy_default
    return Path(default)


def default_site_template_path(scripts_dir: Path) -> Path:
    names = ["default_site.json"] + [
        f"default_{prefix.lower()}_site.json" for prefix in legacy_env_prefixes()
    ]
    for name in names:
        path = scripts_dir / name
        if path.is_file():
            return path
    raise FileNotFoundError(f"No default site template under {scripts_dir}")
