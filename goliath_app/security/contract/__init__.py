"""GoliathApp security contract: the enterprise controls every release must keep.

``contract.json`` (next to this module) lists features. Each feature names the
database objects, grants, source invariants and guarding tests that make it
real. ``contract.lock.json`` pins a fingerprint of every check so that removing
or weakening one is a visible, reviewed contract change:

* Adding a feature or a check is a **minor** version bump (``--write-lock``).
* Removing or changing a check is a **major** version bump and needs a
  ``changes`` entry with a reason and an approval reference.

Child applications inherit the contract. They can assert it against their own
database with :func:`assert_security_contract` (or the SQL function
``portal.fn_security_contract_assert``) without pinning a GoliathApp commit:
they require a minimum contract version and the features they rely on.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Sequence

CONTRACT_DIR = Path(__file__).resolve().parent
CONTRACT_PATH = CONTRACT_DIR / "contract.json"
LOCK_PATH = CONTRACT_DIR / "contract.lock.json"

SqlRunner = Callable[[str], str]

DB_CHECK_TYPES = frozenset(
    {
        "sql_object",
        "sql_column",
        "ledger",
        "no_execute",
        "no_public_execute",
        "prosrc_contains",
        "sql_true",
    }
)
SOURCE_CHECK_TYPES = frozenset({"source_contains", "file_exists", "test_exists"})
CHECK_TYPES = DB_CHECK_TYPES | SOURCE_CHECK_TYPES

_SEMVER = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
_IDENT = re.compile(r"^[a-z][a-z0-9_]{0,63}$")


class SecurityContractError(AssertionError):
    """The contract is malformed, weakened without approval, or not satisfied."""


@dataclass(frozen=True)
class CheckFailure:
    feature: str
    check_id: str
    detail: str

    def __str__(self) -> str:
        return f"{self.feature}.{self.check_id}: {self.detail}"


def parse_version(version: object) -> tuple[int, int, int]:
    m = _SEMVER.match(str(version or ""))
    if not m:
        raise SecurityContractError(f"contract version {version!r} is not MAJOR.MINOR.PATCH")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


def load_contract(path: Path | None = None) -> dict[str, Any]:
    return json.loads((path or CONTRACT_PATH).read_text(encoding="utf-8"))


def load_lock(path: Path | None = None) -> dict[str, Any]:
    return json.loads((path or LOCK_PATH).read_text(encoding="utf-8"))


def contract_version(contract: Mapping[str, Any] | None = None) -> str:
    return str((contract or load_contract())["version"])


def feature_names(contract: Mapping[str, Any] | None = None) -> list[str]:
    return sorted((contract or load_contract())["features"])


def check_fingerprint(check: Mapping[str, Any]) -> str:
    canonical = json.dumps({k: v for k, v in check.items() if k != "description"}, sort_keys=True)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def compute_lock(contract: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "contract": contract["contract"],
        "version": contract["version"],
        "features": {
            name: {c["id"]: check_fingerprint(c) for c in feature["checks"]}
            for name, feature in sorted(contract["features"].items())
        },
    }


def validate_structure(contract: Mapping[str, Any]) -> list[str]:
    """Shape rules every contract revision must follow."""
    problems: list[str] = []
    try:
        parse_version(contract.get("version", ""))
    except SecurityContractError as exc:
        problems.append(str(exc))
    features = contract.get("features")
    if not isinstance(features, dict) or not features:
        return problems + ["contract.features must be a non-empty object"]
    for name, feature in features.items():
        where = f"features.{name}"
        if not _IDENT.match(name):
            problems.append(f"{where}: feature names are lower_snake_case")
        for key in ("description", "since", "checks"):
            if key not in feature:
                problems.append(f"{where}: missing {key}")
        if "since" in feature:
            try:
                parse_version(feature["since"])
            except SecurityContractError as exc:
                problems.append(f"{where}.since: {exc}")
        checks = feature.get("checks") or []
        if not checks:
            problems.append(f"{where}: needs at least one check")
        if not any(c.get("type") == "test_exists" for c in checks):
            problems.append(f"{where}: needs at least one guarding test (test_exists)")
        seen: set[str] = set()
        for check in checks:
            cid = check.get("id", "")
            if not _IDENT.match(str(cid)):
                problems.append(f"{where}: check id {cid!r} must be lower_snake_case")
            if cid in seen:
                problems.append(f"{where}: duplicate check id {cid}")
            seen.add(cid)
            if check.get("type") not in CHECK_TYPES:
                problems.append(f"{where}.{cid}: unknown check type {check.get('type')!r}")
    for i, change in enumerate(contract.get("changes") or []):
        for key in ("feature", "check", "kind", "contract_version", "reason", "approved_by", "approval_ref"):
            if not str(change.get(key) or "").strip():
                problems.append(f"changes[{i}]: missing {key}")
        if change.get("kind") not in ("removed", "modified"):
            problems.append(f"changes[{i}]: kind must be removed or modified")
    return problems


def compare_with_base(contract: Mapping[str, Any], base_lock: Mapping[str, Any]) -> list[str]:
    """Every base check must survive unchanged unless an approved major change says otherwise."""
    problems: list[str] = []
    current = compute_lock(contract)
    cur_v = parse_version(contract["version"])
    base_v = parse_version(base_lock["version"])
    approved = {
        (c["feature"], c["check"]): c
        for c in contract.get("changes") or []
        if parse_version(c["contract_version"]) == cur_v
    }
    weakened = False
    for feature, checks in base_lock["features"].items():
        for cid, fingerprint in checks.items():
            now = current["features"].get(feature, {}).get(cid)
            if now == fingerprint:
                continue
            kind = "removed" if now is None else "modified"
            weakened = True
            change = approved.get((feature, cid))
            if change is None or change.get("kind") != kind:
                problems.append(
                    f"{feature}.{cid} was {kind} without an approved 'changes' entry "
                    f"for contract version {contract['version']}"
                )
    if weakened and cur_v[0] <= base_v[0]:
        problems.append(
            f"removing or changing contract checks needs a major version bump "
            f"(base {base_lock['version']}, current {contract['version']})"
        )
    added = any(
        cid not in base_lock["features"].get(feature, {})
        for feature, checks in current["features"].items()
        for cid in checks
    )
    if added and cur_v <= base_v:
        problems.append(
            f"new contract checks need at least a minor version bump "
            f"(base {base_lock['version']}, current {contract['version']})"
        )
    if cur_v < base_v:
        problems.append(f"contract version went backwards ({base_lock['version']} -> {contract['version']})")
    return problems


def _lit(value: object) -> str:
    return "'" + str(value).replace("'", "''") + "'"


def _split_name(name: str) -> tuple[str, str]:
    schema, _, obj = name.partition(".")
    if not obj:
        raise SecurityContractError(f"object name {name!r} must be schema-qualified")
    return schema.strip('"'), obj.strip('"')


def _db_sql(check: Mapping[str, Any]) -> str:
    kind = check["type"]
    if kind == "sql_object":
        schema, obj = _split_name(check["name"])
        if check.get("kind", "function") in ("function", "procedure"):
            return (
                "SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                f"WHERE n.nspname = {_lit(schema)} AND p.proname = {_lit(obj)})"
            )
        return (
            "SELECT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            f"WHERE n.nspname = {_lit(schema)} AND c.relname = {_lit(obj)})"
        )
    if kind == "sql_column":
        schema, table = _split_name(check["table"])
        return (
            "SELECT EXISTS (SELECT 1 FROM information_schema.columns "
            f"WHERE table_schema = {_lit(schema)} AND table_name = {_lit(table)} "
            f"AND column_name = {_lit(check['column'])})"
        )
    if kind == "ledger":
        name = check["ledger"]
        return (
            "SELECT EXISTS (SELECT 1 FROM portal.ledger_registry r "
            f"WHERE r.ledger_name = {_lit(name)} AND (SELECT count(DISTINCT t.tgname) FROM pg_trigger t "
            "WHERE t.tgrelid = r.table_regclass AND t.tgname IN "
            "('trg_ledger_guard', 'trg_ledger_before_insert', 'trg_ledger_no_truncate')) = 3)"
        )
    if kind == "no_execute":
        schemas = ", ".join(_lit(s) for s in check["schemas"])
        return (
            "SELECT NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
            f"WHERE n.nspname IN ({schemas}) AND p.proname LIKE {_lit(check['name_like'])} "
            f"AND has_function_privilege({_lit(check['role'])}, p.oid, 'EXECUTE'))"
        )
    if kind == "no_public_execute":
        return (
            "SELECT NOT EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a "
            f"WHERE p.oid = {_lit(check['function'])}::regprocedure AND a.grantee = 0 "
            "AND a.privilege_type = 'EXECUTE')"
        )
    if kind == "prosrc_contains":
        schema, obj = _split_name(check["function"])
        return (
            "SELECT COALESCE(bool_and(p.prosrc ~ "
            f"{_lit(check['pattern'])}), false) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
            f"WHERE n.nspname = {_lit(schema)} AND p.proname = {_lit(obj)}"
        )
    if kind == "sql_true":
        return str(check["sql"])
    raise SecurityContractError(f"not a database check: {kind}")


def _source_ok(check: Mapping[str, Any], repo_root: Path) -> str | None:
    path = repo_root / check["path"]
    if not path.is_file():
        return f"missing file {check['path']}"
    if check["type"] == "file_exists":
        return None
    text = path.read_text(encoding="utf-8", errors="replace")
    if check["type"] == "test_exists":
        name = re.escape(check["name"])
        if path.suffix in (".ts", ".tsx", ".js", ".mjs"):
            pattern = rf"""\b(it|test)\(\s*["'`]{name}["'`]"""
        else:
            pattern = rf"^\s*(async\s+)?def\s+{name}\s*\("
        if not re.search(pattern, text, re.M):
            return f"guarding test {check['name']} not found in {check['path']}"
        return None
    if not re.search(check["pattern"], text, re.M):
        return f"{check['path']} no longer matches {check['pattern']!r}"
    return None


def run_checks(
    run_sql: SqlRunner | None,
    *,
    repo_root: Path | None = None,
    features: Iterable[str] | None = None,
    contract: Mapping[str, Any] | None = None,
) -> list[CheckFailure]:
    """Run database checks (when ``run_sql`` is given) and source checks (when ``repo_root`` is)."""
    contract = contract or load_contract()
    wanted = set(features) if features is not None else set(contract["features"])
    unknown = wanted - set(contract["features"])
    failures = [CheckFailure(name, "-", "feature not in the security contract") for name in sorted(unknown)]
    for name in sorted(wanted - unknown):
        for check in contract["features"][name]["checks"]:
            if check["type"] in DB_CHECK_TYPES:
                if run_sql is None:
                    continue
                try:
                    out = run_sql(_db_sql(check)).strip()
                except Exception as exc:  # noqa: BLE001 - surfaced as a contract failure
                    failures.append(CheckFailure(name, check["id"], f"query failed: {exc}"))
                    continue
                if out != "t":
                    failures.append(CheckFailure(name, check["id"], check.get("description") or check["type"]))
            elif repo_root is not None:
                problem = _source_ok(check, repo_root)
                if problem:
                    failures.append(CheckFailure(name, check["id"], problem))
    return failures


def assert_security_contract(
    run_sql: SqlRunner,
    *,
    min_version: str,
    required_features: Sequence[str] = (),
) -> str:
    """Assert the deployed database carries at least ``min_version`` and the listed features.

    ``run_sql`` executes one SQL statement and returns its single value as text
    (``psql -At`` style; booleans as ``t``/``f``). Returns the deployed version.
    """
    deployed = run_sql("SELECT portal.fn_security_contract_version()").strip()
    if parse_version(deployed) < parse_version(min_version):
        raise SecurityContractError(f"security contract {deployed} is older than required {min_version}")
    feats = ", ".join(_lit(f) for f in required_features) or "NULL"
    run_sql(f"SELECT portal.fn_security_contract_assert({_lit(min_version)}, ARRAY[{feats}]::text[])")
    failures = run_checks(run_sql, features=required_features or None)
    if failures:
        raise SecurityContractError("security contract not satisfied:\n" + "\n".join(map(str, failures)))
    return deployed


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="GoliathApp security contract lock tool")
    parser.add_argument("--write-lock", action="store_true", help="rewrite contract.lock.json from contract.json")
    parser.add_argument("--base-lock", type=Path, help="lock from the base branch to compare against")
    args = parser.parse_args(argv)
    contract = load_contract()
    problems = validate_structure(contract)
    base = load_lock(args.base_lock) if args.base_lock else (load_lock() if LOCK_PATH.is_file() else None)
    if base is not None:
        problems += compare_with_base(contract, base)
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 1
    lock = compute_lock(contract)
    if args.write_lock:
        LOCK_PATH.write_text(json.dumps(lock, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {LOCK_PATH}")
    elif not LOCK_PATH.is_file() or load_lock() != lock:
        print("contract.lock.json is stale; run goliath-security-contract --write-lock", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
