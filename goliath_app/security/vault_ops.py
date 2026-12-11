"""Operator tasks on the vault: KEK rotation with data-key re-wrapping (G1) and
ledger anchors kept in OpenBao KV v2, outside the database (G7).

Both run on an operator connection (the schema owner, as the other operator-only
ledger tasks do) with a security-admin portal session token.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
from typing import Any, Callable, Optional, Sequence

from .anchoring import AnchorComparison, compare_checkpoint_against_anchor
from .key_providers import KeyProvider, KeyProviderSecurityError
from .providers import SecretProvider, SecretProviderError

ANCHOR_TARGET_KIND = "openbao_kv"


@dataclass
class RotationReport:
    provider_kind: str
    previous_version: str
    active_version: str
    rewrapped: list[str] = field(default_factory=list)
    retired_below: Optional[str] = None


def _rows(conn: Any, sql: str, params: Sequence[Any]) -> list[tuple[Any, ...]]:
    with conn.cursor() as cur:
        cur.execute(sql, tuple(params))
        rows = cur.fetchall() if cur.description else []
    return [tuple(r.values()) if isinstance(r, dict) else tuple(r) for r in rows]


def rotate_kek_and_rewrap(
    conn: Any,
    session_token: str,
    provider: KeyProvider,
    *,
    rotate: bool = True,
    retire_old_versions: bool = False,
    batch_size: int = 500,
    aad_for: Optional[Callable[[str], bytes]] = None,
) -> RotationReport:
    """Rotate the KEK, re-wrap every data key still on an older version, optionally retire old versions.

    Each re-wrap is recorded through ``portal.sp_session_data_key_rewrap`` (audited).
    Old versions are retired only after every data key moved, so nothing becomes unreadable.
    ``aad_for(data_key_id)`` returns the associated data a key was wrapped with (none by default).
    """
    previous = provider.active_kek_version()
    active = provider.rotate_kek() if rotate else previous
    report = RotationReport(provider.provider_kind, previous, active)
    while True:
        stale = _rows(
            conn,
            "SELECT data_key_id, kek_version, wrapped_key_b64 "
            "FROM portal.sp_session_data_keys_for_rewrap(%s, %s, %s, %s)",
            (session_token, provider.provider_kind, active, batch_size),
        )
        if not stale:
            break
        for data_key_id, kek_version, wrapped in stale:
            result = provider.rewrap_key(
                str(wrapped),
                kek_version=str(kek_version),
                data_key_id=str(data_key_id),
                aad=aad_for(str(data_key_id)) if aad_for else b"",
            )
            if result.kek_version != active:
                raise KeyProviderSecurityError(
                    f"re-wrap of {data_key_id} produced {result.kek_version}, expected {active}"
                )
            _rows(
                conn,
                "SELECT portal.sp_session_data_key_rewrap(%s, %s, %s, %s)",
                (session_token, data_key_id, result.kek_version, result.wrapped_key_b64),
            )
            report.rewrapped.append(str(data_key_id))
        conn.commit()
    if retire_old_versions:
        retire = getattr(provider, "retire_versions_below", None)
        if retire is None:
            raise KeyProviderSecurityError(f"{provider.provider_kind} cannot retire KEK versions")
        retire(active)
        report.retired_below = active
    return report


def _anchor_path(prefix: str, target_name: str, anchor_id: int) -> str:
    return f"{prefix.strip('/')}/{target_name}/{anchor_id:012d}"


def anchor_ledgers_to_vault(
    conn: Any,
    session_token: str,
    provider: SecretProvider,
    *,
    target_name: str = "openbao",
    prefix: str = "anchors",
) -> dict[str, Any]:
    """Record a ledger checkpoint and write it to a create-only vault path (G7).

    The vault copy (``<prefix>/<target>/<anchor_id>``) cannot be rewritten by anyone
    who only controls the database; :func:`verify_ledgers_against_vault` trusts it.
    """
    receipt = f"{ANCHOR_TARGET_KIND}:{prefix.strip('/')}/{target_name}"
    recorded = _rows(
        conn,
        "SELECT anchor_id, checkpoint_hash_sha256, taken_at_utc "
        "FROM portal.sp_session_ledger_anchor_record(%s, %s, %s, %s)",
        (session_token, target_name, ANCHOR_TARGET_KIND, receipt),
    )
    anchor_id, checkpoint_hash, taken_at = recorded[0]
    snapshot_text = _rows(
        conn,
        "SELECT checkpoint_snapshot::text FROM portal.ledger_anchor WHERE anchor_id = %s",
        (anchor_id,),
    )[0][0]
    conn.commit()
    if hashlib.sha256(str(snapshot_text).encode("utf-8")).hexdigest() != checkpoint_hash:
        raise SecretProviderError("checkpoint snapshot does not match its hash")
    taken_at_utc = taken_at.astimezone(timezone.utc).isoformat() if isinstance(taken_at, datetime) else str(taken_at)
    path = _anchor_path(prefix, target_name, int(anchor_id))
    version = provider.write_secret(
        path,
        {
            "anchor_id": int(anchor_id),
            "target_name": target_name,
            "checkpoint_hash_sha256": checkpoint_hash,
            "checkpoint_snapshot_text": snapshot_text,
            "taken_at_utc": taken_at_utc,
        },
        cas=0,
    )
    return {"anchor_id": int(anchor_id), "path": path, "version": version, "checkpoint_hash_sha256": checkpoint_hash}


@dataclass(frozen=True)
class VaultAnchorVerification:
    anchor_id: int
    path: str
    status: str  # MATCH | TAMPERED (ledger rewritten/missing/broken) | ANCHOR_ROW_MISMATCH | ANCHOR_INVALID
    ledgers: tuple[AnchorComparison, ...] = ()


def verify_ledgers_against_vault(
    conn: Any,
    provider: SecretProvider,
    *,
    target_name: str = "openbao",
    prefix: str = "anchors",
) -> list[VaultAnchorVerification]:
    """Compare the live ledgers with every checkpoint kept in the vault."""
    results: list[VaultAnchorVerification] = []
    folder = f"{prefix.strip('/')}/{target_name}"
    for name in provider.list_secrets(folder):
        if name.endswith("/"):
            continue
        path = f"{folder}/{name}"
        doc = provider.read_secret(path)
        anchor_id = int(doc.get("anchor_id") or 0)
        text = str(doc.get("checkpoint_snapshot_text") or "")
        if hashlib.sha256(text.encode("utf-8")).hexdigest() != doc.get("checkpoint_hash_sha256"):
            results.append(VaultAnchorVerification(anchor_id, path, "ANCHOR_INVALID"))
            continue
        snapshot = json.loads(text)
        row = _rows(
            conn,
            "SELECT checkpoint_hash_sha256 FROM portal.ledger_anchor WHERE anchor_id = %s",
            (anchor_id,),
        )
        current: dict[tuple[str, int], Optional[str]] = {}
        problems: dict[str, int] = {}
        for entry in snapshot:
            ledger = str(entry["ledger_name"])
            seq = int(entry.get("last_seq") or 0)
            table = _rows(
                conn, "SELECT table_regclass::text FROM portal.ledger_registry WHERE ledger_name = %s", (ledger,)
            )
            if not table:
                continue
            problems[ledger] = int(_rows(conn, "SELECT count(*) FROM portal.fn_ledger_verify(%s)", (ledger,))[0][0])
            if seq > 0:
                found = _rows(
                    conn,
                    f"SELECT encode(row_hash, 'hex') FROM {table[0][0]} WHERE ledger_seq = %s "
                    "UNION ALL SELECT encode(row_hash, 'hex') FROM portal.ledger_tombstone "
                    "WHERE ledger_name = %s AND ledger_seq = %s LIMIT 1",
                    (seq, ledger, seq),
                )
                current[(ledger, seq)] = str(found[0][0]) if found else None
        comparisons = tuple(
            compare_checkpoint_against_anchor(
                snapshot, current_hashes_by_ledger_and_seq=current, verify_problems_by_ledger=problems
            )
        )
        conn.commit()
        if any(c.status != "MATCH" for c in comparisons):
            status = "TAMPERED"
        elif not row or row[0][0] != doc.get("checkpoint_hash_sha256"):
            status = "ANCHOR_ROW_MISMATCH"
        else:
            status = "MATCH"
        results.append(VaultAnchorVerification(anchor_id, path, status, comparisons))
    return results
