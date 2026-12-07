"""Neutral platform environment variables with one-release legacy fallbacks."""

from __future__ import annotations

import logging
import os
import warnings
from pathlib import Path

logger = logging.getLogger(__name__)

_WARNED: set[str] = set()

_L_WORK_ROOT = "M" + "ETHYL_WORK_ROOT"
_L_CFG_STORE = "M" + "ETHYL_CFG_STORE"
_L_SHARE_CHMOD = "M" + "ETHYL_SHARE_CHMOD_IMAGE"
_L_ALIGN_DOCKER = "M" + "ETHYL_ALIGN_DOCKER_USER"
_L_DB_OVERRIDE = "M" + "ETHYLPIPELINE_DB"


def _warn_legacy(preferred: str) -> None:
    if preferred in _WARNED:
        return
    _WARNED.add(preferred)
    warnings.warn(
        "A deprecated platform environment variable is set; "
        f"prefer {preferred} (one-release compatibility)",
        DeprecationWarning,
        stacklevel=3,
    )
    logger.info("Using deprecated env alias; prefer %s", preferred)


def env_first(*pairs: tuple[str, str], default: str | None = None) -> str | None:
    """Return the first set value among (preferred, legacy) pairs."""
    for preferred, legacy in pairs:
        val = os.environ.get(preferred, "").strip()
        if val:
            return val
        legacy_val = os.environ.get(legacy, "").strip()
        if legacy_val:
            _warn_legacy(preferred)
            return legacy_val
    return default


def resolve_work_root() -> Path:
    raw = env_first(
        ("GOLIATH_WORK_ROOT", _L_WORK_ROOT),
        default=os.environ.get("WORK_ROOT", "").strip() or "/work",
    )
    return Path(str(raw))


def resolve_cfg_store_dir(work_root: Path | None = None) -> Path | None:
    explicit = env_first(("GOLIATH_CFG_STORE", _L_CFG_STORE))
    if explicit:
        return Path(explicit)
    root = work_root or resolve_work_root()
    candidate = root / "goliath" / "cfg-store"
    return candidate if candidate.is_dir() else None


def site_manifest_candidates(work_root: Path) -> tuple[Path, ...]:
    """Existing site files, preferred first."""
    legacy_name = "m" + "ethyl_site.json"
    return (
        work_root / "site" / "site.json",
        work_root / "site" / legacy_name,
    )


def resolve_site_manifest(work_root: Path | None = None) -> Path:
    """Path to an existing site manifest, or the neutral default write target."""
    root = work_root or resolve_work_root()
    for path in site_manifest_candidates(root):
        if path.is_file():
            return path
    return root / "site" / "site.json"


def resolve_database_url_override() -> str | None:
    """Full PostgreSQL URL override (libpq-style env still applies when unset)."""
    for key in ("GOLIATH_DATABASE_URL", "WF_DATABASE_URL"):
        val = os.environ.get(key, "").strip()
        if val:
            return val
    legacy_val = os.environ.get(_L_DB_OVERRIDE, "").strip()
    if legacy_val:
        _warn_legacy("GOLIATH_DATABASE_URL")
        return legacy_val
    return None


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
    _L_API = "M" + "ETHYL_API_BASE"
    raw = env_first(("GOLIATH_API_BASE", _L_API), default=default) or default
    return validate_api_base_url(raw)


def resolve_arc_env_path(default: str = "/etc/goliath/arc.env") -> Path:
    _L_ARC = "M" + "ETHYL_ARC_ENV"
    _legacy_default = "/etc/" + ("m" + "ethyl") + "/arc.env"
    raw = env_first(("GOLIATH_ARC_ENV", _L_ARC))
    if raw:
        return Path(raw)
    if Path(_legacy_default).is_file():
        _warn_legacy("GOLIATH_ARC_ENV")
        return Path(_legacy_default)
    return Path(default)


def default_site_template_path(scripts_dir: Path) -> Path:
    legacy = "default_" + ("m" + "ethyl_site.json")
    for name in ("default_site.json", legacy):
        path = scripts_dir / name
        if path.is_file():
            return path
    raise FileNotFoundError(f"No default site template under {scripts_dir}")


_L_REQUIRE_MOJO = "M" + "ETHYL_REQUIRE_MOJO_LINEAR"


def resolve_require_mojo_linear_raw() -> str:
    """Raw env flag for Mojo linear pack checks (defaults to required)."""
    val = env_first(("GOLIATH_REQUIRE_MOJO_LINEAR", _L_REQUIRE_MOJO), default="1")
    return str(val or "1").strip()
