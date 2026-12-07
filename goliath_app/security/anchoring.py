"""External ledger checkpoint hashing and tamper comparison helpers (W15)."""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from typing import Any, Mapping, Sequence


@dataclass(frozen=True)
class AnchorComparison:
    ledger_name: str
    anchored_seq: int
    anchored_hash_hex: str | None
    current_hash_at_seq_hex: str | None
    status: str  # MATCH | REWRITTEN | MISSING | CHAIN_BROKEN


def compute_checkpoint_hash(checkpoint_rows: Sequence[Mapping[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    canonical = sorted(
        [
            {
                "ledger_name": str(row["ledger_name"]),
                "last_seq": int(row.get("last_seq") or 0),
                "last_hash_hex": (
                    str(row["last_hash_hex"]) if row.get("last_hash_hex") is not None else None
                ),
            }
            for row in checkpoint_rows
        ],
        key=lambda item: item["ledger_name"],
    )
    digest = hashlib.sha256(
        json.dumps(canonical, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    return digest, canonical


def compare_checkpoint_against_anchor(
    anchor_snapshot: Sequence[Mapping[str, Any]],
    *,
    current_hashes_by_ledger_and_seq: Mapping[tuple[str, int], str | None],
    verify_problems_by_ledger: Mapping[str, int] | None = None,
) -> list[AnchorComparison]:
    problems_map = verify_problems_by_ledger or {}
    results: list[AnchorComparison] = []
    for entry in anchor_snapshot:
        name = str(entry["ledger_name"])
        seq = int(entry.get("last_seq") or 0)
        anchored_hex = (
            str(entry["last_hash_hex"]) if entry.get("last_hash_hex") is not None else None
        )
        curr_hex = current_hashes_by_ledger_and_seq.get((name, seq))
        if int(problems_map.get(name, 0)) > 0:
            status = "CHAIN_BROKEN"
        elif seq > 0 and curr_hex is None:
            status = "MISSING"
        elif seq > 0 and curr_hex != anchored_hex:
            status = "REWRITTEN"
        else:
            status = "MATCH"
        results.append(
            AnchorComparison(
                ledger_name=name,
                anchored_seq=seq,
                anchored_hash_hex=anchored_hex,
                current_hash_at_seq_hex=curr_hex,
                status=status,
            )
        )
    return results
