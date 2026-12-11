"""W19 backup/restore rebuild and integrity verification runner."""

from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[2]
SQL_PG = REPO_ROOT / "workflow_engine" / "sql_pg"

OFFICIAL_POPULATE_STEPS: tuple[list[str], ...] = (
    ["bash", str(SQL_PG / "apply_schema.sh")],
    [sys.executable, str(SQL_PG / "seed_semantic_catalog.py")],
    [sys.executable, str(SQL_PG / "seed_action_catalog.py"), "--use-db"],
    ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-f", str(SQL_PG / "seed_platform_nav_tree.sql")],
)


@dataclass(frozen=True)
class RestoreDrillReport:
    performed_at_utc: str
    measured_rto_seconds: int
    shred_keys_replayed: int
    ledger_problems: int
    checkpoint_count: int
    security_meta_verified: bool
    passed: bool


def evaluate_restore_checks(
    *,
    elapsed_seconds: float,
    shred_keys_replayed: int,
    ledger_problems: list[Any],
    checkpoint_rows: list[Any],
    security_meta_verified: bool,
) -> RestoreDrillReport:
    problems_count = len(ledger_problems)
    checkpoints_count = len(checkpoint_rows)
    passed = problems_count == 0 and checkpoints_count > 0 and security_meta_verified
    return RestoreDrillReport(
        performed_at_utc=datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        measured_rto_seconds=max(0, int(round(elapsed_seconds))),
        shred_keys_replayed=shred_keys_replayed,
        ledger_problems=problems_count,
        checkpoint_count=checkpoints_count,
        security_meta_verified=security_meta_verified,
        passed=passed,
    )


def _psql_scalar(env: dict[str, str], sql: str) -> str:
    proc = subprocess.run(
        ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-t", "-A", "-c", sql],
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout.strip()


def run_restore_drill(*, dry_run: bool = False) -> RestoreDrillReport:
    if dry_run:
        return evaluate_restore_checks(
            elapsed_seconds=0.0,
            shred_keys_replayed=0,
            ledger_problems=[],
            checkpoint_rows=[{"ledger_name": "portal.access_audit", "last_seq": 0}],
            security_meta_verified=True,
        )

    env = os.environ.copy()
    start = time.monotonic()

    for cmd in OFFICIAL_POPULATE_STEPS:
        subprocess.run(cmd, env=env, cwd=str(REPO_ROOT), check=True)

    shred_raw = _psql_scalar(env, "SELECT portal.sp_replay_shred_ledger()")
    shred_count = int(shred_raw or "0")

    problems_raw = _psql_scalar(
        env,
        "SELECT json_agg(row_to_json(t)) FROM portal.fn_ledger_verify_all() t",
    )
    problems = json.loads(problems_raw) if problems_raw and problems_raw != "" else []

    checkpoint_raw = _psql_scalar(
        env,
        "SELECT COALESCE(json_agg(row_to_json(t)), '[]'::json) FROM portal.fn_ledger_checkpoint() t",
    )
    checkpoints = json.loads(checkpoint_raw) if checkpoint_raw else []

    _psql_scalar(env, "SELECT portal.sp_security_meta_verify_production()")
    elapsed = time.monotonic() - start

    return evaluate_restore_checks(
        elapsed_seconds=elapsed,
        shred_keys_replayed=shred_count,
        ledger_problems=problems,
        checkpoint_rows=checkpoints,
        security_meta_verified=True,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify official GoliathApp restore drill steps.")
    parser.add_argument("--dry-run", action="store_true", help="Print plan and synthetic report without DB.")
    parser.add_argument("--output-json", type=Path, default=None)
    args = parser.parse_args(argv)

    report = run_restore_drill(dry_run=args.dry_run)
    rendered = json.dumps(asdict(report), indent=2)
    print(rendered)
    if args.output_json is not None:
        args.output_json.write_text(rendered + "\n", encoding="utf-8")
    return 0 if report.passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
