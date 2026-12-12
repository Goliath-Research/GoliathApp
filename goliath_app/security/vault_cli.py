"""``goliath-vault``: operator commands for the configured key and secret providers.

    goliath-vault providers
    goliath-vault rotate-kek --session-token-file F [--no-rotate] [--retire-old-versions]
    goliath-vault anchor --session-token-file F [--target openbao]
    goliath-vault verify-anchors [--target openbao]

The database connection uses the usual PG* / GOLIATH_DATABASE_URL settings (TLS
verify-full); run it as the operator (schema owner). Exit code 1 when a
verification finds tampering.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any, Optional, Sequence

from .providers import key_provider_from_env, key_provider_kinds, secret_provider_from_env, secret_provider_kinds


def _connect() -> Any:
    import psycopg

    from goliath_worker.pg_tls import require_verified_tls
    from goliath_worker.platform_env import resolve_database_url_override

    url = resolve_database_url_override()
    return psycopg.connect(require_verified_tls(url) if url else "")


def _token(path: Optional[str]) -> str:
    if not path:
        raise SystemExit("--session-token-file is required")
    value = Path(path).read_text(encoding="utf-8").strip()
    if not value:
        raise SystemExit("session token file is empty")
    return value


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = argparse.ArgumentParser(prog="goliath-vault")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("providers", help="list registered key and secret provider kinds")
    rot = sub.add_parser("rotate-kek", help="rotate the KEK and re-wrap data keys")
    rot.add_argument("--session-token-file")
    rot.add_argument("--no-rotate", action="store_true", help="only re-wrap keys still on old versions")
    rot.add_argument("--retire-old-versions", action="store_true")
    anc = sub.add_parser("anchor", help="write a ledger checkpoint to the vault")
    anc.add_argument("--session-token-file")
    anc.add_argument("--target", default="openbao")
    ver = sub.add_parser("verify-anchors", help="compare live ledgers with the vault checkpoints")
    ver.add_argument("--target", default="openbao")
    args = parser.parse_args(argv)

    if args.command == "providers":
        doc = {
            "key_providers": {k: {"production_allowed": r.production_allowed, "description": r.description}
                              for k, r in key_provider_kinds().items()},
            "secret_providers": {k: {"production_allowed": r.production_allowed, "description": r.description}
                                 for k, r in secret_provider_kinds().items()},
        }
        print(json.dumps(doc, indent=2))
        return 0

    from .vault_ops import anchor_ledgers_to_vault, rotate_kek_and_rewrap, verify_ledgers_against_vault

    with _connect() as conn:
        if args.command == "rotate-kek":
            report = rotate_kek_and_rewrap(
                conn,
                _token(args.session_token_file),
                key_provider_from_env(),
                rotate=not args.no_rotate,
                retire_old_versions=args.retire_old_versions,
                aad_for=str.encode,
            )
            print(json.dumps({"provider_kind": report.provider_kind, "previous_version": report.previous_version,
                              "active_version": report.active_version, "rewrapped": len(report.rewrapped),
                              "retired_below": report.retired_below}))
            return 0
        if args.command == "anchor":
            print(json.dumps(anchor_ledgers_to_vault(
                conn, _token(args.session_token_file), secret_provider_from_env(), target_name=args.target)))
            return 0
        results = verify_ledgers_against_vault(conn, secret_provider_from_env(), target_name=args.target)
        print(json.dumps([{"anchor_id": r.anchor_id, "path": r.path, "status": r.status} for r in results]))
        return 0 if all(r.status == "MATCH" for r in results) else 1


if __name__ == "__main__":
    sys.exit(main())
