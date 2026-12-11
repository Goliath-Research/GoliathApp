"""The GoliathApp security contract: CI fails when an enterprise control is removed or weakened.

``goliath_app/security/contract/contract.json`` lists every control (MFA, step-up,
sensitivity, audited reads, ledgers, break-glass, incidents, error codes, closed
schemas, IP binding, single-use enrollment, restore drill, CSP, verify-full TLS,
credential references, retention, anchors, role grants, UTC timestamps, ...).
This module proves the deployed schema and the repository still satisfy it, and
that any removal or change is an explicit, versioned, approved contract change.
"""

from __future__ import annotations

import copy
import json
import os
import re
import subprocess
from pathlib import Path

import pytest

from goliath_app.security import contract as sc
from workflow_engine.tests.test_portal_record_editors import _pg_env, _psql

REPO_ROOT = Path(__file__).resolve().parents[2]
SQL_FILE = REPO_ROOT / "workflow_engine" / "sql_pg" / "platform_security_contract.sql"
LOCK_REL = "goliath_app/security/contract/contract.lock.json"
APPLY_SH = REPO_ROOT / "workflow_engine" / "sql_pg" / "apply_schema.sh"
# A database of its own: other suites loosen grants on the shared test database for
# their fixtures, and the contract must be proven on an untouched deployment.
CONTRACT_TEST_DB = "goliathapp_security_contract_test"


@pytest.fixture(scope="module")
def contract_db_env() -> dict[str, str]:
    from shutil import which

    if not which("psql"):
        pytest.skip("psql not installed")
    admin_env = dict(_pg_env(), PGDATABASE="postgres")
    try:
        _psql("SELECT 1", admin_env)
    except RuntimeError:
        pytest.skip("PostgreSQL not reachable")
    _psql(f'DROP DATABASE IF EXISTS "{CONTRACT_TEST_DB}" WITH (FORCE)', admin_env)
    _psql(f'CREATE DATABASE "{CONTRACT_TEST_DB}"', admin_env)
    env = dict(admin_env, PGDATABASE=CONTRACT_TEST_DB)
    subprocess.run(["bash", str(APPLY_SH)], env=env, check=True, capture_output=True)
    return env


def test_contract_structure_is_valid() -> None:
    assert sc.validate_structure(sc.load_contract()) == []


def test_lock_matches_contract() -> None:
    """Adding checks needs --write-lock (and a version bump); the lock is never stale."""
    assert sc.load_lock() == sc.compute_lock(sc.load_contract()), (
        "contract.lock.json is stale: run `goliath-security-contract --write-lock`"
    )


def _base_lock() -> dict | None:
    ref = os.environ.get("GOLIATH_CONTRACT_BASE_REF", "").strip()
    if not ref:
        return None
    proc = subprocess.run(
        ["git", "show", f"{ref}:{LOCK_REL}"],
        cwd=REPO_ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        if "exists on disk, but not in" in proc.stderr or "does not exist" in proc.stderr:
            return None  # base predates the contract
        pytest.fail(f"cannot read base contract lock at {ref}: {proc.stderr.strip()}")
    return json.loads(proc.stdout)


def test_no_check_removed_or_weakened_against_base_branch() -> None:
    """Against the PR base (CI) or the committed lock: removals need an approved major change."""
    base = _base_lock() or sc.load_lock()
    assert sc.compare_with_base(sc.load_contract(), base) == []


def test_weakening_detection_rules() -> None:
    contract = sc.load_contract()
    base = sc.compute_lock(contract)
    feature = "access_ledger"
    check_id = contract["features"][feature]["checks"][0]["id"]

    removed = copy.deepcopy(contract)
    removed["features"][feature]["checks"].pop(0)
    assert any("removed without an approved" in p for p in sc.compare_with_base(removed, base))

    modified = copy.deepcopy(contract)
    modified["features"][feature]["checks"][0]["ledger"] = "portal.something_else"
    assert any("modified without an approved" in p for p in sc.compare_with_base(modified, base))

    dropped_feature = copy.deepcopy(contract)
    del dropped_feature["features"][feature]
    assert sc.compare_with_base(dropped_feature, base)

    major, _minor, _patch = sc.parse_version(contract["version"])
    approved = copy.deepcopy(removed)
    approved["version"] = f"{major + 1}.0.0"
    approved["changes"] = [
        {
            "feature": feature,
            "check": check_id,
            "kind": "removed",
            "contract_version": approved["version"],
            "reason": "replaced by an external anchor",
            "approved_by": "security owner",
            "approval_ref": "PR-0000",
        }
    ]
    assert sc.validate_structure(approved) == []
    assert sc.compare_with_base(approved, base) == []
    same_major = copy.deepcopy(approved)
    same_major["version"] = contract["version"]
    same_major["changes"][0]["contract_version"] = contract["version"]
    assert any("major version bump" in p for p in sc.compare_with_base(same_major, base))

    extended = copy.deepcopy(contract)
    extended["features"][feature]["checks"].append(
        {"id": "extra_probe", "type": "sql_true", "sql": "SELECT true", "description": "extension"}
    )
    assert any("minor version bump" in p for p in sc.compare_with_base(extended, base))
    extended["version"] = f"{major}.{_minor + 1}.0"
    assert sc.compare_with_base(extended, base) == []


def test_every_feature_has_a_guarding_test_and_unique_ids() -> None:
    contract = sc.load_contract()
    for name, feature in contract["features"].items():
        assert any(c["type"] == "test_exists" for c in feature["checks"]), name
    bad = copy.deepcopy(contract)
    bad["features"]["access_ledger"]["checks"].append(dict(bad["features"]["access_ledger"]["checks"][0]))
    assert any("duplicate check id" in p for p in sc.validate_structure(bad))


def test_sql_publishes_the_same_version_and_features() -> None:
    text = SQL_FILE.read_text(encoding="utf-8")
    contract = sc.load_contract()
    version = re.search(r"SELECT '([0-9]+\.[0-9]+\.[0-9]+)'::text", text)
    assert version and version.group(1) == contract["version"]
    published = dict(re.findall(r"\('([a-z_]+)', '([0-9.]+)'\)", text))
    assert published == {k: v["since"] for k, v in contract["features"].items()}


def test_repository_source_checks_pass() -> None:
    failures = sc.run_checks(None, repo_root=REPO_ROOT)
    assert failures == [], "\n".join(map(str, failures))


def _runner(env: dict[str, str]):
    return lambda sql: _psql(sql, env)


def test_deployed_database_satisfies_the_contract(contract_db_env: dict[str, str]) -> None:
    failures = sc.run_checks(_runner(contract_db_env), repo_root=REPO_ROOT)
    assert failures == [], "\n".join(map(str, failures))


def test_child_application_can_assert_without_pinning(contract_db_env: dict[str, str]) -> None:
    run = _runner(contract_db_env)
    contract = sc.load_contract()
    major, minor, _ = sc.parse_version(contract["version"])
    deployed = sc.assert_security_contract(
        run, min_version=f"{major}.0.0", required_features=["audit_reads", "access_ledger", "role_grants"]
    )
    assert deployed == contract["version"]
    with pytest.raises(Exception, match="SECURITY_CONTRACT_UNSATISFIED|older than required"):
        sc.assert_security_contract(run, min_version=f"{major}.{minor + 1}.0")
    with pytest.raises(Exception, match="SECURITY_CONTRACT_UNSATISFIED"):
        run(f"SELECT portal.fn_security_contract_assert('{major}.0.0', ARRAY['no_such_feature'])")
    with pytest.raises(Exception, match="SECURITY_CONTRACT_UNSATISFIED"):
        run(f"SELECT portal.fn_security_contract_assert('{major + 1}.0.0', NULL)")
    assert run(f"SELECT portal.fn_security_contract_assert('{major}.0.0', ARRAY['utc_timestamps'])") == contract["version"]


def test_contract_checks_fail_when_a_control_is_missing(contract_db_env: dict[str, str]) -> None:
    """A dropped control is caught: simulate by pointing a check at an object that does not exist."""
    contract = copy.deepcopy(sc.load_contract())
    contract["features"]["access_ledger"]["checks"][0]["ledger"] = "portal.not_a_ledger"
    failures = sc.run_checks(_runner(contract_db_env), contract=contract, features=["access_ledger"])
    assert [f.check_id for f in failures] == [contract["features"]["access_ledger"]["checks"][0]["id"]]
